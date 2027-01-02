import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, saveFile } from '@/lib/api/client';
import type { Case, Mesh, Plan } from '@/lib/api/types';
import { preloadSurfaces } from '../timeline/player';
import { recordVideo } from '../timeline/recorder';
import { stillCanvas } from '../views/still';
import { useCase } from './case';
import { exportable, exportModels, exportPicture, exportReport, exportVideo } from './exports';
import { noteFinalIds, withFinalIds } from './ids';
import { changeData, changeStage, currentStage, localVersions, openPlan, planData, usePlan } from './plan';
import { createStage } from './plan-data';
import { ensureStored } from './sync';

// Nothing is drawn, stored or downloaded here: the tests look at what is asked of the server.
const canvas = vi.hoisted(() => ({ width: 1920, height: 1080, getContext: () => ({}), toBlob: (done: (blob: Blob) => void) => done(new Blob(['picture'])) }));
vi.mock('@/lib/api/client', async (original) => ({ ...(await original<typeof import('@/lib/api/client')>()), saveFile: vi.fn() }));
vi.mock('./sync', async (original) => ({ ...(await original<typeof import('./sync')>()), ensureStored: vi.fn() }));
vi.mock('../timeline/player', async (original) => ({ ...(await original<typeof import('../timeline/player')>()), preloadSurfaces: vi.fn(async () => []) }));
vi.mock('../timeline/recorder', async (original) => ({ ...(await original<typeof import('../timeline/recorder')>()), drawCaption: vi.fn(), recordVideo: vi.fn(async () => ({ blob: new Blob(['video']), extension: 'mp4' })) }));
vi.mock('../views/still', async (original) => ({ ...(await original<typeof import('../views/still')>()), releaseStills: vi.fn(), stillCanvas: vi.fn(() => canvas) }));

const mesh = (id: string, current: string, more: Partial<Mesh> = {}): Mesh =>
  ({ id, name: id[0].toUpperCase() + id.slice(1), structure: id, plan_id: null, origin: 'imaging', color: '#ffffff', opacity: 1, parent_mesh_id: null, current_version: { id: current }, original_version: { id: `${id}-v1` }, left_behind_ids: [], reconstruction_ids: [`${id}-v1`, current], ...more }) as unknown as Mesh;
/** The tumor was corrected after its first reconstruction; the skull is as first reconstructed. */
const MESHES = [mesh('skull', 'skull-v1'), mesh('tumor', 'tumor-v2')];
const sent = () => vi.mocked(api.exports.models).mock.calls.at(-1)![1];
const logged = () => vi.mocked(api.exports.log).mock.calls.at(-1)!;

beforeEach(() => {
  vi.clearAllMocks();
  localVersions.clear();
  vi.spyOn(api.exports, 'models').mockResolvedValue({ blob: new Blob(['model']), filename: 'models.zip' });
  vi.spyOn(api.exports, 'log').mockResolvedValue(undefined);
  vi.mocked(ensureStored).mockResolvedValue('plan1');
  useCase.setState({ case: { id: 'case1', case_identifier: 'NP-0042' } as Case, readOnly: false, meshes: MESHES });
  openPlan(null, MESHES);
  // A later step in which the tumor is partly resected.
  changeData('Add step', (data) => {
    const step = createStage('Resection', 'resection', data.stages[0]);
    return { ...data, stages: [...data.stages, step], active_stage_id: step.id };
  });
  changeStage('Resect', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'tumor-resected' } : o)) }));
});

describe('models as reconstructed', () => {
  it('are the reconstructions the plan works with, corrections included', async () => {
    expect(currentStage().objects.find((o) => o.mesh_id === 'tumor')!.version_id).toBe('tumor-resected');
    await exportModels({ source: 'original', meshIds: ['skull', 'tumor'], format: 'stl', space: 'RAS', combined: false });
    expect(sent().items).toEqual([{ mesh_version_id: 'skull-v1', name: 'Skull', color: '#ffffff' }, { mesh_version_id: 'tumor-v2', name: 'Tumor', color: '#ffffff' }]);
    expect(ensureStored).not.toHaveBeenCalled();
  });

  it('say for every structure whether its shape is the first reconstruction, an edited one or simulated', () => {
    expect(exportable('original', currentStage()).map((i) => [i.name, i.kind])).toEqual([['Skull', 'original'], ['Tumor', 'edited']]);
    expect(exportable('step', currentStage()).map((i) => [i.name, i.kind])).toEqual([['Skull', 'original'], ['Tumor', 'simulated']]);
    expect(exportable('step', planData().stages[0]).map((i) => [i.name, i.kind])).toEqual([['Skull', 'original'], ['Tumor', 'edited']]);
  });

  it('are offered in a step that no longer has them as well', async () => {
    changeStage('Take out', (stage) => ({ ...stage, objects: stage.objects.filter((o) => o.mesh_id !== 'tumor') }));
    expect(exportable('step', currentStage()).map((i) => i.name)).toEqual(['Skull']);
    expect(exportable('original', currentStage()).map((i) => [i.name, i.kind])).toEqual([['Skull', 'original'], ['Tumor', 'edited']]);
    await exportModels({ source: 'original', meshIds: ['tumor'], format: 'stl', space: 'RAS', combined: false });
    expect(sent().items).toEqual([{ mesh_version_id: 'tumor-v2', name: 'Tumor', color: '#ffffff' }]);
  });

  it('store a correction of this session first and then send what was stored', async () => {
    localVersions.set('local-fix', { mesh_id: 'tumor', kind: 'edited', label: 'Smooth', parent: 'tumor-v2' });
    usePlan.setState((s) => ({ document: { ...s.document, corrected: { tumor: 'local-fix' } } }));
    vi.mocked(ensureStored).mockImplementation(async () => {
      localVersions.delete('local-fix');
      usePlan.setState((s) => ({ document: { ...s.document, corrected: { tumor: 'tumor-v3' } } }));
      return 'plan1';
    });
    await exportModels({ source: 'original', meshIds: ['tumor'], format: 'stl', space: 'RAS', combined: false });
    expect(ensureStored).toHaveBeenCalledTimes(1);
    expect(sent().items).toEqual([{ mesh_version_id: 'tumor-v3', name: 'Tumor', color: '#ffffff' }]);
  });

  it('leave the step as it is shown when that is asked for', async () => {
    await exportModels({ source: 'step', meshIds: ['tumor'], format: 'glb', space: 'RAS', combined: true });
    expect(ensureStored).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual({ items: [{ mesh_version_id: 'tumor-resected', name: 'Tumor', color: '#ffffff' }], format: 'glb', space: 'RAS', combined: true });
    expect(saveFile).toHaveBeenCalledTimes(1);
  });

  it('have the opacity of the step only when the step is what is asked for', async () => {
    changeStage('Opacity', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, opacity: 0.4 } : o)) }));
    await exportModels({ source: 'step', meshIds: ['skull', 'tumor'], format: 'glb', space: 'RAS', combined: true });
    expect(sent().items.map((item) => item.opacity)).toEqual([0.4, undefined]);
    await exportModels({ source: 'original', meshIds: ['skull'], format: 'glb', space: 'RAS', combined: true });
    expect(sent().items.map((item) => item.opacity)).toEqual([undefined]);
  });
});

describe('the place of a piece that a step has made', () => {
  const places = (piece: Partial<Mesh>, skull: Partial<Mesh> = {}) => {
    const cut_from = { series_id: 'ct', to_world: [] };
    const meshes = [mesh('skull', 'skull-v1', { segmentation_id: 'mask', ...skull }), mesh('piece', 'piece-v1', { origin: 'simulation', parent_mesh_id: 'skull', original_version: { id: 'piece-v1', quality: { cut_from } } as unknown as Mesh['original_version'], ...piece })];
    useCase.setState({ meshes, series: [{ id: 'ct', warnings: [] }] as never, segmentations: [{ id: 'mask', series_id: 'ct' }] as never });
    openPlan(null, meshes);
    return exportable('step', currentStage()).map((item) => item.place);
  };
  const left = { outdated: true, left_behind: true };

  it('is where it was cut, also when its structure was built again at another place', () => {
    expect(places({})).toEqual(['known', 'known']);
    expect(places(left)).toEqual(['known', 'changed']);
    expect(places({}, left)).toEqual(['changed', 'known']);
    expect(places({}, { outdated: true })).toEqual(['changed', 'changed']); // the mask of both
  });

  it('is that of its structure when that had been built in several places before, for nothing tells in which of them it was cut', () => {
    const piece = { original_version: { id: 'piece-v1', quality: { cut_from: { series_id: 'ct', places: [[], []] } } } as unknown as Mesh['original_version'] };
    expect(places(piece)).toEqual(['known', 'known']);
    // The images lie in the first of these places again, and the piece may have been cut in the second
    expect(places(piece, left)).toEqual(['changed', 'changed']);
    expect(places({ ...piece, ...left }, left)).toEqual(['changed', 'changed']);
    // The plan began with the first surface, and the case has the second
    changeStage('Began', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, version_id: 'skull-v0' } : o)) }));
    useCase.setState((s) => ({ meshes: s.meshes.map((m) => ({ ...m, outdated: false, left_behind: false })) }));
    expect(exportable('step', currentStage()).map((item) => item.place)).toEqual(['earlier', 'earlier']);
  });
});

describe('structures that leave the case while the plan is stored', () => {
  const models = (...meshIds: string[]) => exportModels({ source: 'step', meshIds, format: 'stl', space: 'RAS', combined: false });
  /** What the plan is when it was stored: these structures have left it, and a new one has got its final id. */
  const storedWithout = (...gone: string[]) => vi.mocked(ensureStored).mockImplementation(async () => {
    noteFinalIds(new Map([['local-flap', 'flap']]));
    useCase.setState((s) => ({ meshes: s.meshes.filter((m) => !gone.includes(m.id)).map((m) => (m.id === 'local-flap' ? { ...m, id: 'flap' } : m)) }));
    usePlan.setState(({ document }) => ({ document: { ...document, data: withFinalIds({ ...document.data, stages: document.data.stages.map((stage) => ({ ...stage, objects: stage.objects.filter((o) => !gone.includes(o.mesh_id)) })) }) } }));
    return 'plan1';
  });
  beforeEach(() => {
    const flap = mesh('local-flap', 'flap-v1', { name: 'Flap', plan_id: 'plan1', origin: 'simulation' });
    useCase.setState({ meshes: [...MESHES, flap] });
    changeStage('Cut', (stage) => ({ ...stage, objects: [...stage.objects, { ...stage.objects[0], mesh_id: 'local-flap', version_id: 'flap-v1' }] }));
  });

  it('do not put another one in the place of those that were chosen', async () => {
    storedWithout('skull');
    await models('tumor', 'local-flap');
    expect(sent().items.map((item) => [item.name, item.mesh_version_id])).toEqual([['Tumor', 'tumor-resected'], ['Flap', 'flap-v1']]);
  });

  it('stop the export when they were chosen themselves', async () => {
    storedWithout('skull');
    await expect(models('skull', 'tumor')).rejects.toThrow('The structures have changed while the plan was being stored. Look at the list and choose again.');
    expect([vi.mocked(api.exports.models).mock.calls, vi.mocked(saveFile).mock.calls]).toEqual([[], []]);
  });
});

describe('the models of a step, for somebody who may only look at the case', () => {
  const models = (...meshIds: string[]) => exportModels({ source: 'step', meshIds, format: 'glb', space: 'RAS', combined: true });
  beforeEach(() => {
    // The plan was stored before the case got the tumor. What this person has done to the skull is only here.
    const data = structuredClone(planData());
    for (const stage of data.stages) stage.objects = stage.objects.filter((o) => o.mesh_id !== 'tumor');
    vi.spyOn(api.plans, 'get').mockResolvedValue({ id: 'plan1', name: 'Plan 1', revision: usePlan.getState().meta.revision, data } as Plan);
    changeStage('Opacity', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, opacity: 0.4 })) }));
    useCase.setState({ readOnly: true });
  });
  afterEach(() => useCase.setState({ readOnly: false }));

  it('are those on the screen, as this person has them there, with what the stored plan does not have yet', async () => {
    await models('skull', 'tumor');
    expect(sent().items).toEqual([{ mesh_version_id: 'skull-v1', name: 'Skull', color: '#ffffff', opacity: 0.4 }, { mesh_version_id: 'tumor-resected', name: 'Tumor', color: '#ffffff', opacity: 0.4 }]);
    expect(api.plans.get).not.toHaveBeenCalled();
  });

  it('are not needed for the structures as they were reconstructed', async () => {
    await exportModels({ source: 'original', meshIds: ['tumor'], format: 'stl', space: 'RAS', combined: false });
    expect(sent().items).toEqual([{ mesh_version_id: 'tumor-v2', name: 'Tumor', color: '#ffffff' }]);
    expect(api.plans.get).not.toHaveBeenCalled();
  });
});

describe('the audit entry of a picture or a video', () => {
  const size = { width: 1280, height: 720 };
  const video = { ...size, seconds: 10, speed: 1, marks: true, background: '#000000' };
  const never = new AbortController().signal;

  it('says what a picture shows and which step of which plan it was made from', async () => {
    usePlan.setState((s) => ({ meta: { ...s.meta, id: 'plan1' } }));
    await exportPicture({ what: '3d', width: 1920, height: 1080, background: '#000000', marks: true });
    expect(logged()).toEqual(['case1', 'screenshot', { content: '3d', width: 1920, height: 1080, plan_id: 'plan1', stage_id: currentStage().id, step: 2 }]);
    expect(saveFile).toHaveBeenCalledTimes(1);
  });

  it('tells a turn of one step from a video of the whole plan', async () => {
    usePlan.setState((s) => ({ meta: { ...s.meta, id: 'plan1' } }));
    await exportVideo({ kind: 'turn', ...video }, () => undefined, never);
    expect(logged()).toEqual(['case1', 'video', { content: 'turn', ...size, plan_id: 'plan1', stage_id: currentStage().id, step: 2 }]);
    await exportVideo({ kind: 'plan', ...video }, () => undefined, never);
    expect(logged()).toEqual(['case1', 'video', { content: 'plan', ...size, plan_id: 'plan1', steps: 2 }]);
  });

  it('names no plan while the plan is not stored, and never a free text', async () => {
    await exportVideo({ kind: 'turn', ...video }, () => undefined, never);
    expect(logged()[2]).toEqual({ content: 'turn', ...size, stage_id: currentStage().id, step: 2 });
    for (const [, , detail] of vi.mocked(api.exports.log).mock.calls) expect(JSON.stringify(detail)).not.toContain('Resection');
  });
});

describe('a case that is closed while its file is being made', () => {
  /** Another case is open when the file is ready. */
  const next = <R,>(result: R): R => {
    useCase.setState({ case: { id: 'case2', case_identifier: 'NP-0099' } as Case });
    return result;
  };
  const CLOSED = 'The case was closed in the meantime.';
  const nothing = () => expect([vi.mocked(api.exports.log).mock.calls, vi.mocked(saveFile).mock.calls]).toEqual([[], []]);

  it('gets no picture in the name of the next one', async () => {
    vi.spyOn(canvas, 'toBlob').mockImplementationOnce((done) => done(next(new Blob(['picture']))));
    await expect(exportPicture({ what: '3d', width: 1920, height: 1080, background: '#000000', marks: true })).rejects.toThrow(CLOSED);
    nothing();
  });

  it('gets no video in the name of the next one', async () => {
    vi.mocked(recordVideo).mockImplementationOnce(async () => next({ blob: new Blob(['video']), extension: 'mp4' }));
    const spec = { kind: 'plan' as const, width: 1280, height: 720, seconds: 10, speed: 1, marks: true, background: '#000000' };
    await expect(exportVideo(spec, () => undefined, new AbortController().signal)).rejects.toThrow(CLOSED);
    nothing();
  });

  it('gets no report with pictures of the next one', async () => {
    const report = vi.spyOn(api.plans, 'report');
    vi.mocked(preloadSurfaces).mockImplementationOnce(async () => next([]));
    await expect(exportReport({ format: 'pdf', stageIds: planData().stages.map((stage) => stage.id), slices: false, sections: [], notes: '' }, () => undefined)).rejects.toThrow(CLOSED);
    expect([vi.mocked(stillCanvas), report].map((made) => made.mock.calls.length)).toEqual([0, 0]);
    nothing();
  });
});
