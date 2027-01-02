import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, saveFile } from '@/lib/api/client';
import type { Case, Mesh, MeshVersion, Operation, Plan, PlanStage, ReportRequest, Segmentation, Series, StageObject, Trajectory, Vec3 } from '@/lib/api/types';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { translation } from '@/lib/vec';
import { clearLive, setLive } from '../engine/live';
import { session, type MeshStore } from '../session';
import { player, showPosition } from '../timeline/player';
import { frameAt, recordVideo } from '../timeline/recorder';
import { scenePanes, slicePanes } from '../views/panes';
import { ScenePane, type SceneSource } from '../views/scene-pane';
import { SlicePane } from '../views/slice-pane';
import { stillCanvas } from '../views/still';
import { fiber, openBench, resetBench, serveSurface, serveTract, showAs, streamlines, type BenchSetup } from './analysis.fixtures';
import { useCase } from './case';
import { followCase } from './corrections';
import { exportPicture, exportReport, exportVideo, panesSize } from './exports';
import { addMesh, changeData, changeStage, currentStage, isDrawnWith, planData, usePlan } from './plan';
import { insertStage } from './plan-data';
import { toggleIsolate } from './objects';
import { setTractView, useTracts } from './tracts';
import { resetView, setView, view, type SliceKind } from './view';

/*
 * What an exported picture shows and what it says about itself. The surfaces, the plan and the panes are the real
 * ones; only the graphics card and the page are missing, so that a canvas here just keeps what is written on it.
 */
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});
vi.mock('@/lib/api/client', async (original) => ({ ...(await original<typeof import('@/lib/api/client')>()), saveFile: vi.fn() }));
vi.mock('./sync', async (original) => ({ ...(await original<typeof import('./sync')>()), ensureStored: async () => 'plan1' }));
vi.mock('../timeline/recorder', async (original) => ({ ...(await original<typeof import('../timeline/recorder')>()), recordVideo: vi.fn() }));
vi.mock('../views/still', () => ({ drawStill: () => undefined, releaseStills: () => undefined, stillCanvas: vi.fn() }));

const IMAGES = 'Reconstruction from medical images. Research and education only.';
const SIMULATED = 'Simulated surgical plan. Research and education only.';

/** A canvas whose picture consists of the lines that were written on it */
function paper(width = 1200, height = 800): HTMLCanvasElement {
  const lines: string[] = [];
  const canvas = { width, height, getContext: () => ctx, toBlob: (done: (blob: Blob) => void) => done(new Blob([lines.join('\n')])) };
  const known: Record<string, unknown> = { canvas, measureText: (text: string) => ({ width: text.length * 6 }), fillText: (text: string) => void lines.push(text) };
  const ctx = new Proxy(known, { get: (target, key: string) => (key in target ? target[key] : () => undefined), set: (target, key: string, value) => ((target[key] = value), true) });
  return canvas as unknown as HTMLCanvasElement;
}
/** The lines on the picture that was handed out last */
const written = async (): Promise<string[]> => (await vi.mocked(saveFile).mock.calls.at(-1)![0].blob.text()).split('\n');

/** Puts a pane on the page: the real one, without a page around it. Every pane has the size of its box. */
function put<T extends ScenePane | SlicePane>(type: { prototype: T }, panes: Set<T>, fields: object, width = 600): T {
  const pane = Object.assign(Object.create(type.prototype as object) as object, {
    width, height: 400, element: { getBoundingClientRect: () => ({ left: 0, top: 0, width, height: 400, right: width, bottom: 400 }) }, snapshot: () => paper(), picture: () => paper(), invalidate: () => undefined, ...fields,
  }) as unknown as T;
  Object.defineProperty(pane, 'pixelRatio', { value: 1 });
  panes.add(pane);
  return pane;
}
const scene = (stage: PlanStage | null = null, fields: object = {}, width?: number) => put<ScenePane>(ScenePane, scenePanes, { source: stage && ({ label: stage.name, stage } satisfies SceneSource), ...fields }, width);
const slice = (kind: SliceKind = 'axial', fields: object = {}) => put<SlicePane>(SlicePane, slicePanes, { kind, compare: false, ...fields });

const ALL = { skull: icosphere(60, 6), tumor: icosphere(15, 4, [30, 0, 20]) };
/** Both structures were reconstructed from the images. */
const open = (setup: BenchSetup = {}): Promise<MeshStore> => openBench(ALL, { ...setup, meshes: { skull: { origin: 'imaging' }, tumor: { origin: 'imaging' } } });
/** Adds a step after the active one and goes back to the active one. */
function addStep(name: string, change: (stage: PlanStage) => PlanStage): PlanStage {
  const { active_stage_id: active } = planData();
  changeData('Add step', (data) => insertStage(data, active!, name, 'custom'));
  changeStage('Change', change);
  const added = currentStage();
  changeData('Go back', (data) => ({ ...data, active_stage_id: active }));
  return added;
}
const without = (id: string) => (stage: PlanStage): PlanStage => ({ ...stage, objects: stage.objects.filter((o) => o.mesh_id !== id) });
/** The case gets or loses structures, and the open plan follows in every step: what the workstation does when a job has ended. */
function caseHas(change: (meshes: Mesh[]) => Mesh[]): void {
  const before = useCase.getState().meshes;
  useCase.setState({ meshes: change(before) });
  followCase(useCase.getState().meshes, before);
}
/** A structure like the skull that has just been reconstructed */
const arrives = (id: string): void => caseHas((meshes) => [...meshes, { ...meshes[0], id, name: id, structure: id, current_version: { ...meshes[0].current_version, id: `${id}-v1` }, original_version: { ...meshes[0].original_version, id: `${id}-v1` }, left_behind_ids: [], reconstruction_ids: [`${id}-v1`] }]);
/** Holds back the next surface that the server is asked for. Returns the function that waits for the request, does something in between, and lets the surface go. */
function heldBack(): (meanwhile: () => void) => Promise<void> {
  const { geometry } = api.meshes;
  const answer = vi.mocked(geometry).getMockImplementation()!;
  let release: (() => void) | null = null;
  vi.mocked(geometry).mockImplementation(async (id, ...rest) => {
    vi.mocked(geometry).mockImplementation(answer);
    await new Promise<void>((resolve) => (release = resolve));
    return answer(id, ...rest);
  });
  return async (meanwhile) => {
    await vi.waitFor(() => expect(release).not.toBeNull());
    meanwhile();
    release!();
  };
}
const corridor = (points: Vec3[]): Trajectory =>
  ({ id: 'path', name: 'Path', purpose: 'surgical', points, color: '#f2c14e', visible: true, preferred: false, corridor: { shape: 'cylinder', entry_radius_mm: 6, target_radius_mm: 6 }, implant: null, notes: '', created_at: '' });
const I4 = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
/** A series of 1 mm voxels around the origin */
const T1 = { id: 't1', description: 'T1', sequence: 'T1', frames: 1, dims: [201, 201, 201], spacing: [1, 1, 1], affine: [[1, 0, 0, -100], [0, 1, 0, -100], [0, 0, 1, -100], [0, 0, 0, 1]], to_world: I4 } as unknown as Series;

/** For a test that opens the case several times */
function resetBenchPanes(): void {
  scenePanes.clear();
  slicePanes.clear();
  useTracts.setState(useTracts.getInitialState());
}
const allPanes = (finer?: number) => exportPicture({ what: 'panes', width: 0, height: 0, finer, background: '#000000', marks: true });
const picture = () => exportPicture({ what: '3d', width: 1200, height: 800, background: '#000000', marks: true });
const VIDEO = { width: 1280, height: 720, seconds: 8, speed: 1, marks: true, background: '#000000' };
const video = (kind: 'turn' | 'plan', signal = new AbortController().signal) => exportVideo({ kind, ...VIDEO }, () => undefined, signal);
let sent: ReportRequest | null = null;
const report = (slices = false, onProgress: (done: number) => void = () => undefined) => exportReport({ format: 'pdf', stageIds: planData().stages.map((s) => s.id), slices, sections: [], notes: '' }, onProgress);
/** What is written on the pictures of the report that was asked for last, and what stands below them */
const reported = () => sent!.images.map((image) => ({ ...image, line: Buffer.from(image.png, 'base64').toString() }));
const linesOnSteps = () => reported().filter((image) => image.stage_id).map((image) => image.line);
const slicesOf = () => reported().filter((image) => !image.stage_id).map((image) => [image.caption, image.line]);
const names = (objects: { mesh_id: string; visible: boolean }[]) => objects.filter((o) => o.visible).map((o) => o.mesh_id);

beforeEach(() => {
  resetBench();
  resetView();
  scenePanes.clear();
  slicePanes.clear();
  vi.mocked(saveFile).mockClear();
  vi.mocked(stillCanvas).mockReset().mockImplementation(() => paper());
  vi.mocked(recordVideo).mockReset().mockResolvedValue({ blob: new Blob(['video']), extension: 'mp4' });
  vi.spyOn(api.exports, 'log').mockResolvedValue(undefined);
  sent = null;
  vi.spyOn(api.plans, 'report').mockImplementation(async (_id, request) => {
    sent = request;
    return { blob: new Blob(['report']), filename: 'report.pdf' };
  });
  vi.stubGlobal('document', { createElement: () => paper() });
  vi.stubGlobal('requestAnimationFrame', (draw: () => void) => setTimeout(draw, 0));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  // The report sends a picture in base64: here the lines that are on it.
  vi.stubGlobal('FileReader', class {
    result = '';
    onload = () => undefined;
    readAsDataURL(blob: Blob) { void blob.text().then((text) => { this.result = `data:image/png;base64,${Buffer.from(text).toString('base64')}`; this.onload(); }); }
  });
  usePlan.setState((s) => ({ meta: { ...s.meta, id: 'plan1' } }));
  useCase.setState({ case: { id: 'case', case_identifier: 'DEMO-1' } as Case, series: [], plans: [] });
});
afterEach(() => {
  clearLive();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the size of a picture of all panes', () => {
  /** What the audit trail learned about the last picture */
  const logged = () => vi.mocked(api.exports.log).mock.calls.at(-1)![2]!;
  const at = (left: number) => ({ element: { getBoundingClientRect: () => ({ left, top: 0, width: 600, height: 400, right: left + 600, bottom: 400 }) } });

  it('is that of the screen, or as many times as fine as was asked for', async () => {
    await open();
    const [snapshot, picture] = [vi.fn(() => paper()), vi.fn(() => paper())];
    slice('axial', { ...at(0), snapshot, picture });
    scene(null, { ...at(610), snapshot, picture });
    expect(panesSize()).toEqual({ width: 1210, height: 400 });
    await allPanes();
    expect(logged()).toMatchObject({ content: 'panes', width: 1210, height: 430 });
    expect([snapshot.mock.calls.length, picture.mock.calls.length]).toEqual([2, 0]);
    await allPanes(3);
    // The line at the bottom grows with the picture.
    expect(logged()).toMatchObject({ content: 'panes', width: 3630, height: 1290 });
    // Every pane is drawn once more. Enlarging what is on the screen would show nothing that was not there before.
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(picture.mock.calls).toEqual([[3], [3]]);
  });

  it('is not known without a pane', () => expect(panesSize()).toBeNull());
});

describe('the entry in the audit trail for a picture of all panes', () => {
  const logged = () => vi.mocked(api.exports.log).mock.calls.at(-1)![2]!;

  it('names the step that the pane for comparison shows', async () => {
    await open();
    usePlan.setState((s) => ({ meta: { ...s.meta, id: 'plan1' } }));
    const later = addStep('Resected', without('tumor'));
    scene();
    scene(later);
    await allPanes();
    expect(logged()).toMatchObject({ plan_id: 'plan1', stage_id: currentStage().id, step: 1, compared_plan_id: 'plan1', compared_stage_id: later.id, compared_step: 2 });
  });

  it('names no step for comparison when there is none on the picture', async () => {
    await open();
    scene();
    await allPanes();
    expect(Object.keys(logged()).filter((key) => key.startsWith('compared'))).toEqual([]);
  });
});

describe('the line on a picture of all panes', () => {
  it('names a simulation when only the step beside the active one shows it', async () => {
    await open();
    const cavity = await addMesh({ name: 'Cavity', structure: 'cavity', group: 'Results', color: '#ffffff', opacity: 1, parentMeshId: null, label: 'Resection' }, icosphere(10, 3));
    const anatomy = currentStage();
    const resection = addStep('Resection', (stage) => ({ ...stage, objects: [...stage.objects, cavity] }));
    scene(resection);
    scene();
    await allPanes();
    expect(await written()).toEqual([SIMULATED]);
    scenePanes.clear();
    scene(anatomy);
    scene();
    await allPanes();
    expect(await written()).toEqual([IMAGES]);
  });

  it('knows from another plan what was taken out of its steps', async () => {
    await open();
    const { stages } = planData();
    const resected = { ...without('tumor')(stages[0]), id: 'resected', name: 'Resected' };
    const get = vi.spyOn(api.plans, 'get').mockResolvedValue({ id: 'plan2', data: { ...planData(), stages: [...stages, resected] } } as Plan);
    vi.spyOn(api.meshes, 'list').mockResolvedValue(useCase.getState().meshes);
    setView({ compareStage: { planId: 'plan2', stageId: 'resected' } });
    scene(resected);
    scene();
    // Both panes show nothing but intact reconstructions.
    await allPanes();
    expect(await written()).toEqual([SIMULATED]);
    scenePanes.clear();
    scene(stages[0]);
    scene();
    await allPanes();
    expect(await written()).toEqual([IMAGES]);
    expect(get.mock.calls.map(([id]) => id)).toEqual(['plan2', 'plan2']);
    // Without the plan nobody knows whether something is missing in that step.
    get.mockRejectedValue(new Error('The server cannot be reached.'));
    await allPanes();
    expect(await written()).toEqual([SIMULATED]);
  });

  it('knows what a step of another plan did to a structure that was deleted from the case since', async () => {
    await open();
    const [anatomy] = planData().stages;
    const [skull, tumor] = anatomy.objects;
    const cavity: StageObject = { ...tumor, mesh_id: 'cavity', version_id: 'cavity-v1' };
    const removal = { id: 'removal', type: 'resection', label: 'Remove', at: '', params: {}, metrics: [], changes: [{ mesh_id: 'tumor', before_version_id: 'tumor-v1', after_version_id: null }, { mesh_id: 'cavity', before_version_id: null, after_version_id: 'cavity-v1' }] } satisfies Operation;
    // The plan is as it was stored: nobody has opened it since the tumor was deleted. Only the server lists what it has made.
    const step = (id: string, objects: StageObject[], operations: Operation[] = []): PlanStage => ({ ...anatomy, id, name: id, objects, operations });
    const other = [step('Opened', [skull]), step('Anatomy', [skull, tumor]), step('Removal', [skull, cavity], [removal]), step('Closure', [skull, { ...cavity, visible: false }])];
    const own = { ...useCase.getState().meshes[0], id: 'cavity', plan_id: 'plan2', origin: 'simulation' } as Mesh;
    vi.spyOn(api.plans, 'get').mockResolvedValue({ id: 'plan2', data: { ...planData(), stages: other } } as Plan);
    vi.spyOn(api.meshes, 'list').mockImplementation(async () => [...useCase.getState().meshes, own]);
    serveSurface('cavity-v1', ALL.tumor);
    setView({ compareStage: { planId: 'plan2', stageId: '' } });
    scene();
    const beside = async (stage: PlanStage) => {
      const pane = scene(stage);
      await allPanes();
      scenePanes.delete(pane);
      return (await written())[0];
    };
    expect(await beside(other[3])).toBe(SIMULATED);
    // Without the cavity, which the plan has made, nothing is missing.
    expect(await beside(other[1])).toBe(IMAGES);
    caseHas((meshes) => meshes.filter((mesh) => mesh.id !== 'tumor'));
    expect(await beside(other[3])).toBe(SIMULATED);
    expect(await beside(other[2])).toBe(SIMULATED);
    expect(await beside({ ...other[1], objects: [skull, { ...tumor, visible: false }] })).toBe(IMAGES);
  });

  it('calls an earlier correction in another plan a reconstruction, as a report of that plan does', async () => {
    await open();
    const [anatomy] = planData().stages;
    const version = (number: number, kind: MeshVersion['kind']) => ({ ...useCase.getState().meshes[1].current_version, id: `tumor-c${number}`, number, kind }) as MeshVersion;
    const versions = [version(3, 'edited'), version(2, 'edited'), version(1, 'original')];
    caseHas((meshes) => meshes.map((mesh) => (mesh.id === 'tumor' ? { ...mesh, current_version: versions[0], original_version: versions[2], reconstruction_ids: versions.map(({ id }) => id) } : mesh)));
    for (const { id } of versions) serveSurface(id, ALL.tumor);
    const older = { ...anatomy, id: 'older', objects: anatomy.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'tumor-c2' } : o)) };
    vi.spyOn(api.plans, 'get').mockResolvedValue({ id: 'plan2', data: { ...planData(), stages: [older] } } as Plan);
    vi.spyOn(api.meshes, 'list').mockResolvedValue(useCase.getState().meshes);
    vi.spyOn(api.meshes, 'versions').mockResolvedValue(versions);
    setView({ compareStage: { planId: 'plan2', stageId: 'older' } });
    scene(older);
    scene();
    await allPanes();
    expect(await written()).toEqual([IMAGES]);
  });

  it('counts both steps while the timeline is between them', async () => {
    await open();
    addStep('Moved', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, transform: translation([0, 0, 5]) } : o)) }));
    scene();
    for (const [position, line] of [[0, IMAGES], [0.2, SIMULATED], [1, SIMULATED]] as const) {
      showPosition(position);
      await allPanes();
      expect(await written(), `at ${position}`).toEqual([line]);
    }
    player.cancel();
    await allPanes();
    expect(await written()).toEqual([IMAGES]);
  });

  it('counts only panes that are on the page', async () => {
    await open();
    const resection = addStep('Resected', without('tumor'));
    scene();
    scene(resection, {}, 0);
    await allPanes();
    expect(await written()).toEqual([IMAGES]);
  });

  it('names a simulation when a slice shows the outline of a changed surface, or of a planned corridor', async () => {
    await open();
    useCase.setState({ series: [T1] });
    setView({ seriesId: 't1', selectedMesh: 'tumor', cursor: [0, 0, 20] });
    slice();
    await allPanes();
    expect(await written()).toEqual([IMAGES]);
    showAs('tumor', { transform: translation([0, 0, 5]) });
    await allPanes();
    expect(await written()).toEqual([SIMULATED]);
    // Neither a slice beside the tumor nor one without outlines shows it, nor one that is moved away from it.
    for (const change of [{ cursor: [0, 0, 60] as Vec3 }, { contours: 'off' as const }, { selectedMesh: 'skull' }, { slices: { ...view().slices, axial: { center: [-70, 0, 0] as Vec3, mmPerPixel: 0.1 } } }]) {
      const before = view();
      setView(change);
      await allPanes();
      expect(await written(), JSON.stringify(change)).toEqual([IMAGES]);
      setView(before);
    }
    showAs('tumor', { transform: translation([0, 0, 0]) });
    changeStage('Plan', (stage) => ({ ...stage, trajectories: [corridor([[0, 0, 80], [0, 0, 10]])] }));
    await allPanes();
    expect(await written()).toEqual([SIMULATED]);
    setView({ cursor: [0, 0, -40] });
    await allPanes();
    expect(await written()).toEqual([IMAGES]);
  });

  it('finds a planned corridor also where both ends of its outline are outside the pane', async () => {
    await open();
    useCase.setState({ series: [T1] });
    changeStage('Plan', (stage) => ({ ...stage, trajectories: [corridor([[0, 0, 80], [0, 0, -40]])] }));
    // Along the corridor, zoomed into its middle: 24 mm by 16 mm of a corridor of 120 mm
    setView({ seriesId: 't1', cursor: [0, 0, 20], slices: { ...view().slices, coronal: { center: [0, 0, 20], mmPerPixel: 0.04 } } });
    slice('coronal');
    await allPanes();
    expect(await written()).toEqual([SIMULATED]);
    // Beside it there is only the image.
    setView({ slices: { ...view().slices, coronal: { center: [30, 0, 20], mmPerPixel: 0.04 } } });
    await allPanes();
    expect(await written()).toEqual([IMAGES]);
  });

  it('does not call slices of the patient imported models when there is no surface yet', async () => {
    await openBench({});
    useCase.setState({ series: [T1] });
    setView({ seriesId: 't1' });
    slice('axial');
    slice('coronal');
    await allPanes();
    expect(await written()).toEqual([IMAGES]);
  });

  it('names a simulation while a tool shows what is not done yet', async () => {
    await open();
    scene();
    setLive('tumor', { matrix: translation([0, 0, 8]) });
    await allPanes();
    expect(await written()).toEqual([SIMULATED]);
  });
});

describe('structures that are shown alone', () => {
  it('are alone in the picture and in the video of the turning model, but not in the video of the plan', async () => {
    await open();
    addStep('Resected', without('tumor'));
    const drawn = async () => {
      await picture();
      await video('turn');
      const still = vi.mocked(stillCanvas).mock.calls.at(-1)![0];
      const spec = vi.mocked(recordVideo).mock.calls.at(-1)![0];
      const frames = [0, 2, 8].map((seconds) => frameAt(spec, seconds)).map((frame) => names(frame.objects ?? frame.stage.objects));
      return [names(still.objects ?? still.stage.objects), ...frames];
    };
    expect(await drawn()).toEqual(Array(4).fill(['skull', 'tumor']));
    toggleIsolate('tumor');
    expect(await drawn()).toEqual(Array(4).fill(['tumor']));
    expect(await written()).toEqual(['video']);
    await video('plan');
    const spec = vi.mocked(recordVideo).mock.calls.at(-1)![0];
    expect(spec.stages).toEqual(planData().stages);
    expect(names(frameAt(spec, 0).stage.objects)).toEqual(['skull', 'tumor']);
  });

  it('do not turn into the result of an operation because the others are left out', async () => {
    await open();
    toggleIsolate('tumor');
    await picture();
    expect(await written()).toEqual([IMAGES]);
    // The other way round: that the tumor was resected still counts when only the skull is shown.
    changeStage('Remove', without('tumor'));
    addStep('Before', (stage) => ({ ...stage, objects: [...stage.objects, { ...stage.objects[0], mesh_id: 'tumor', version_id: 'tumor-v1' }] }));
    setView({ isolated: ['skull'] });
    await picture();
    expect(await written()).toEqual([SIMULATED]);
  });
});

describe('a surface that is not there', () => {
  const nothing = () => {
    expect(saveFile).not.toHaveBeenCalled();
    expect(api.exports.log).not.toHaveBeenCalled();
    expect(sent).toBeNull();
  };

  it('stops every export by name, and is asked for again by the next one', async () => {
    await open({ gone: ['tumor'] });
    scene();
    for (const make of [picture, allPanes, () => video('turn'), () => video('plan'), () => report()]) await expect(make()).rejects.toThrow('Tumor would be missing. The surface is not available.');
    nothing();
    // The server is back.
    serveSurface('tumor-v1', ALL.tumor);
    for (const make of [picture, allPanes, () => video('turn'), () => video('plan'), () => report()]) await make();
    expect(saveFile).toHaveBeenCalledTimes(5);
  });

  it('stops a report also when only another step shows it', async () => {
    await open({ gone: ['tumor'], hidden: ['tumor'] });
    addStep('Tumor', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, visible: true })) }));
    await expect(report()).rejects.toThrow('Tumor would be missing.');
    await expect(video('plan')).rejects.toThrow('Tumor would be missing.');
    nothing();
    // The active step does not show it.
    await picture();
    expect(saveFile).toHaveBeenCalledTimes(1);
  });

  it('is waited for while others arrive, and for 20 seconds after that', async () => {
    await open({ notLoaded: ['skull', 'tumor'] });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const answers: Record<string, () => void> = {};
    const answer = vi.mocked(api.meshes.geometry).getMockImplementation()!;
    vi.mocked(api.meshes.geometry).mockImplementation(async (id, ...rest) => {
      await new Promise<void>((resolve) => (answers[id] = resolve));
      return answer(id, ...rest);
    });
    let error: Error | null = null;
    const made = picture().catch((reason: Error) => (error = reason));
    await vi.advanceTimersByTimeAsync(18_000);
    answers['skull-v1']();
    await vi.advanceTimersByTimeAsync(18_000);
    expect(error).toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    await made;
    expect(error).toEqual(new Error('Tumor would be missing. Its surface is still loading. Try again in a moment.'));
    nothing();
    // It arrives after all: the next attempt has it at once.
    answers['tumor-v1']();
    await vi.advanceTimersByTimeAsync(200);
    await picture();
    expect(saveFile).toHaveBeenCalledTimes(1);
  });

  it('is not reported when the person has stopped the video', async () => {
    await open({ notLoaded: ['tumor'] });
    vi.mocked(api.meshes.geometry).mockImplementation(() => new Promise(() => undefined));
    const stop = new AbortController();
    const made = video('plan', stop.signal);
    stop.abort();
    await expect(made).rejects.toMatchObject({ name: 'AbortError' });
    nothing();
  });

  it('is on a picture of all panes as soon as it has arrived', async () => {
    const store = await open({ notLoaded: ['tumor'] });
    // A pane draws with the next frame, like the real one. Its picture is what it has drawn last.
    let drawn: string[] = [];
    let taken: string[] = [];
    scene(null, {
      invalidate: () => requestAnimationFrame(() => (drawn = ['skull', 'tumor'].filter((id) => store.exact(`${id}-v1`)))),
      snapshot: () => ((taken = drawn), paper()),
    });
    await allPanes();
    expect(taken).toEqual(['skull', 'tumor']);
  });

  it('names several structures, and not all of many', async () => {
    const many = Object.fromEntries(['skull', 'tumor', 'ventricles', 'arteries', 'veins'].map((id) => [id, ALL.tumor]));
    await openBench(many, { gone: ['skull', 'tumor'] });
    await expect(picture()).rejects.toThrow('Skull and Tumor would be missing.');
    await openBench(many, { gone: Object.keys(many) });
    await expect(picture()).rejects.toThrow('Skull, Tumor, Ventricles and 2 more would be missing.');
  });
});

describe('a structure that arrives while a picture is being made', () => {
  it('does not turn a reconstruction into a plan', async () => {
    for (const [what, make] of Object.entries({ '3D view': picture, 'all panes': allPanes })) {
      await open({ notLoaded: ['tumor'] });
      scenePanes.clear();
      scene();
      serveSurface('brain-v1', ALL.tumor);
      const answer = heldBack();
      const made = make();
      await answer(() => arrives('brain'));
      await made;
      expect(planData().stages[0].objects.map((o) => o.mesh_id), what).toEqual(['skull', 'tumor', 'brain']);
      expect(await written(), what).toEqual([IMAGES]);
    }
  });

  it('is waited for as well where the panes show it', async () => {
    for (const [what, make] of Object.entries({ 'all panes': allPanes, 'the slices of a report': () => report(true) })) {
      const meshes = await open({ notLoaded: ['tumor'] });
      slicePanes.clear();
      slice();
      setView({ contours: 'all' });
      serveSurface('brain-v1', ALL.tumor);
      const answer = heldBack();
      const made = make();
      await answer(() => arrives('brain'));
      await made;
      expect(meshes.exact('brain-v1'), what).toBeTruthy();
    }
  });

  it('does not turn a video of reconstructions into one of a plan', async () => {
    for (const kind of ['turn', 'plan'] as const) {
      await open({ notLoaded: ['tumor'] });
      addStep('Second', (stage) => stage);
      const answer = heldBack();
      const made = video(kind);
      await answer(() => arrives('brain'));
      await made;
      const spec = vi.mocked(recordVideo).mock.calls.at(-1)![0];
      const lines = [0, 1.5, 2, 4, 8].map((seconds) => frameAt(spec, seconds).caption);
      expect([...new Set(lines)].map((line) => `${line}. Research and education only.`), kind).toEqual([IMAGES]);
    }
  });

  it('does not turn the later pictures of a report into those of a plan', async () => {
    await open();
    addStep('Second', (stage) => stage);
    addStep('Third', (stage) => stage);
    let pictures = 0;
    await report(false, () => ++pictures === 1 && arrives('brain'));
    expect(planData().stages.every((stage) => stage.objects.some((o) => o.mesh_id === 'brain'))).toBe(true);
    expect(linesOnSteps()).toEqual([IMAGES, IMAGES, IMAGES]);
  });
});

describe('the pictures of a report', () => {
  it('say which version of the plan they show, also when it is saved while they are made', async () => {
    await open();
    usePlan.setState((s) => ({ meta: { ...s.meta, revision: 7 } }));
    await report(false, () => usePlan.setState((s) => ({ meta: { ...s.meta, revision: 8 } })));
    expect(sent!.revision).toBe(7);
  });

  it('carry the same line as an exported picture, each for its own step', async () => {
    await open();
    addStep('Resected', without('tumor'));
    addStep('Corridor', (stage) => ({ ...stage, trajectories: [corridor([[0, 0, 80], [0, 0, 10]])] }));
    await report();
    expect(reported().map((image) => [image.caption, image.line])).toEqual([['Initial anatomy', IMAGES], ['Corridor', SIMULATED], ['Resected', SIMULATED]]);
  });

  it('say what the report prints below them, which does not know that images were shown in 3D', async () => {
    await openBench(ALL, { meshes: { skull: { origin: 'imaging' }, tumor: { origin: 'imported' } } });
    useCase.setState({ series: [T1] });
    showAs('skull', { visible: false });
    addStep('Both', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, visible: true })) }));
    for (const planesIn3d of [{ axial: false, coronal: false, sagittal: false }, { axial: true, coronal: false, sagittal: false }]) {
      setView({ seriesId: 't1', planesIn3d });
      await report();
      expect(linesOnSteps()).toEqual(['Imported models. Research and education only.', 'Reconstruction from medical images, with imported models. Research and education only.']);
    }
  });

  it('say below a slice when it shows the outline of something simulated', async () => {
    await open();
    useCase.setState({ series: [T1] });
    setView({ seriesId: 't1', selectedMesh: 'tumor', cursor: [30, 0, 20] });
    slice('axial');
    slice('coronal');
    const captions = async () => (await report(true), sent!.images.filter((image) => !image.stage_id).map((image) => image.caption));
    expect(await captions()).toEqual(['Axial slice through the crosshair', 'Coronal slice through the crosshair']);
    // Moved up by 12 mm, the tumor ends above the axial slice. The coronal one still runs through it.
    showAs('tumor', { transform: translation([0, 0, 16]) });
    expect(await captions()).toEqual(['Axial slice through the crosshair', 'Coronal slice through the crosshair, with the outline of a simulated surface']);
    setView({ contours: 'all' });
    showAs('skull', { transform: translation([0, 0, 1]) });
    changeStage('Plan', (stage) => ({ ...stage, trajectories: [corridor([[30, 0, 80], [30, 0, 60]])] }));
    expect(await captions()).toEqual(['Axial slice through the crosshair, with the outline of a simulated surface', 'Coronal slice through the crosshair, with outlines of simulated surfaces and the outline of a planned implant or corridor']);
  });

  it('are drawn finer than a small pane shows the slice', async () => {
    await open();
    useCase.setState({ series: [T1] });
    setView({ seriesId: 't1', selectedMesh: 'tumor', cursor: [30, 0, 20] });
    const picture = vi.fn(() => paper());
    slice('axial', { picture });
    slice('coronal', { picture, width: 2000 });
    slice('sagittal', { picture, width: 300 });
    await report(true);
    expect(picture.mock.calls).toEqual([[2.5], [1], [5]]);
  });

  it('carry the line on such a slice, too: without the words below it, it would pass for the image of the patient', async () => {
    await open();
    useCase.setState({ series: [T1] });
    setView({ seriesId: 't1', selectedMesh: 'tumor', cursor: [30, 0, 20] });
    slice('axial');
    slice('coronal');
    showAs('tumor', { transform: translation([0, 0, 16]) });
    await report(true);
    expect(slicesOf()).toEqual([['Axial slice through the crosshair', ''], ['Coronal slice through the crosshair, with the outline of a simulated surface', SIMULATED]]);
  });

  it('name the outlines of estimated and imported structures on a slice', async () => {
    const plate = icosphere(10, 4, [30, 0, 20]);
    await openBench({ ...ALL, plate, clip: plate }, { meshes: { skull: { origin: 'imaging', source_method: 'estimated' }, tumor: { origin: 'imaging' }, plate: { origin: 'imported' }, clip: { origin: 'imported' } } });
    useCase.setState({ series: [T1] });
    setView({ seriesId: 't1', contours: 'all', cursor: [30, 0, 20] });
    slice('axial');
    await report(true);
    expect(slicesOf()).toEqual([['Axial slice through the crosshair, with the outline of an estimated structure and outlines of imported models', 'Reconstruction from medical images, partly estimated, with imported models. Research and education only.']]);
    showAs('plate', { visible: false });
    showAs('skull', { visible: false });
    await report(true);
    expect(slicesOf()).toEqual([['Axial slice through the crosshair, with the outline of an imported model', 'Reconstruction from medical images, with imported models. Research and education only.']]);
    showAs('tumor', { visible: false });
    await report(true);
    expect(slicesOf()).toEqual([['Axial slice through the crosshair, with the outline of an imported model', 'Imported models. Research and education only.']]);
  });
});

describe('the report of somebody who may only look at the case', () => {
  /** What the server has of the plan that is open here */
  const store = (change: (stage: PlanStage) => PlanStage) => {
    const { meta, document } = usePlan.getState();
    return vi.spyOn(api.plans, 'get').mockResolvedValue({ id: 'plan1', name: 'Plan 1', revision: meta.revision, data: { ...document.data, stages: document.data.stages.map(change) } } as Plan);
  };
  const drawnSteps = () => vi.mocked(stillCanvas).mock.calls.map(([{ stage }]) => names(stage.objects));
  /** An axial slice. Returns what the plan has at the moment it is drawn. */
  const watchedSlice = (width?: number): string[][] => {
    const seen: string[][] = [];
    const draw = () => (seen.push(names(currentStage().objects)), paper());
    slice('axial', { picture: draw, snapshot: () => paper(), ...(width ? { width } : {}) });
    return seen;
  };
  beforeEach(async () => {
    await open();
    useCase.setState({ series: [T1], readOnly: true });
    usePlan.setState({ status: 'saved' });
    setView({ seriesId: 't1', contours: 'all', cursor: [30, 0, 20] });
  });
  afterEach(() => useCase.setState({ readOnly: false }));

  it.each([['', undefined], [', drawn as fine as on the screen', 2000]])('shows what the stored plan has, like the tables in it, and says what is missing there%s', async (_, width) => {
    store(without('tumor'));
    const slices = watchedSlice(width);
    expect(await report(true)).toEqual({ title: '“Tumor” is not in the report', description: 'The case got it after this plan was stored. The plan takes it in when somebody who may edit opens the plan and changes something.' });
    expect([drawnSteps(), slices]).toEqual([[['skull']], [['skull']]]);
    // What is on the screen stays there.
    expect(names(currentStage().objects)).toEqual(['skull', 'tumor']);
  });

  it('leaves the mask of such a structure out of the slices, and does not wait for it', async () => {
    store(without('tumor'));
    useCase.setState((s) => ({
      meshes: s.meshes.map((mesh) => ({ ...mesh, segmentation_id: `mask of the ${mesh.id}` })),
      segmentations: ['skull', 'tumor'].map((id) => ({ id: `mask of the ${id}`, name: id, series_id: 't1', voxel_count: 5 }) as Segmentation),
    }));
    const load = async (): Promise<void> => {
      throw new Error('It was not found.');
    };
    Object.assign(session().masks, { isLoaded: (mask: Segmentation) => mask.name !== 'tumor', error: () => 'It was not found.', load });
    const seen: boolean[][] = [];
    slice('axial', { picture: () => (seen.push(['skull', 'tumor'].map((id) => isDrawnWith(`mask of the ${id}`))), paper()), snapshot: () => paper() });
    expect((await report(true))?.title).toBe('“Tumor” is not in the report');
    expect(seen).toEqual([[true, false]]);
    // On the screen it stays, and a report with it would have waited.
    expect(isDrawnWith('mask of the tumor')).toBe(true);
    useCase.setState({ readOnly: false });
    await expect(report(true)).rejects.toThrow('The mask “tumor” would be missing. It was not found.');
  });

  it('shows nothing that this person has changed here, and says so', async () => {
    store((stage) => stage);
    showAs('skull', { visible: false });
    showAs('tumor', { transform: translation([0, 0, 16]) });
    const slices = watchedSlice();
    expect(await report(true)).toEqual({ title: 'The report shows the plan as it is stored', description: 'What you changed here is not stored, and so it is not in the report.' });
    expect([drawnSteps(), slices]).toEqual([[['skull', 'tumor']], [['skull', 'tumor']]]);
    expect([linesOnSteps(), slicesOf()]).toEqual([[IMAGES], [['Axial slice through the crosshair', '']]]);
  });

  it('shows the step that is open here, whichever was open when the plan was stored', async () => {
    const later = addStep('Resected', without('tumor'));
    usePlan.setState({ status: 'saved' });
    store((stage) => stage);
    changeData('Go to step', (data) => ({ ...data, active_stage_id: later.id }), { undoable: false });
    usePlan.setState({ status: 'saved' });
    const slices = watchedSlice();
    expect(await report(true)).toBeNull();
    expect(slices).toEqual([['skull']]);
  });

  it('leaves out what was deleted from the case since, and says so', async () => {
    store((stage) => stage);
    caseHas((meshes) => meshes.filter((mesh) => mesh.id !== 'tumor'));
    usePlan.setState({ status: 'saved' });
    expect(await report()).toEqual({ title: 'The report shows the plan as it is stored', description: 'Structures that were deleted from the case since are not on the pictures.' });
    expect(drawnSteps()).toEqual([['skull']]);
  });

  it('is not made of two versions of the plan', async () => {
    store((stage) => stage).mockResolvedValue({ id: 'plan1', name: 'Plan 1', revision: usePlan.getState().meta.revision + 1, data: planData() } as Plan);
    await expect(report()).rejects.toThrow('A newer version of this plan was stored in the meantime. Try again.');
    expect(sent).toBeNull();
  });

  it('is the same as a presentation', async () => {
    store(without('tumor'));
    const presentation = vi.spyOn(api.plans, 'presentation').mockResolvedValue({ blob: new Blob(['slides']), filename: 'plan.pptx' });
    const remark = await exportReport({ format: 'pptx', stageIds: planData().stages.map((stage) => stage.id), slices: false, sections: [], notes: '' }, () => undefined);
    expect(remark?.title).toBe('“Tumor” is not in the presentation');
    expect([drawnSteps(), presentation.mock.calls.length]).toEqual([[['skull']], 1]);
  });

  it('asks for nothing more when the person may edit: the plan was just stored as it is shown', async () => {
    const get = store(without('tumor'));
    useCase.setState({ readOnly: false });
    expect(await report(true)).toBeNull();
    expect([drawnSteps(), get.mock.calls.length]).toEqual([[['skull', 'tumor']], 0]);
  });
});

describe('what is seen besides surfaces', () => {
  const TRACT = streamlines([fiber(0, 20)]);
  const stores = () => session() as unknown as { images: Record<string, unknown>; masks: Record<string, unknown> };
  const nothing = () => expect(saveFile).not.toHaveBeenCalled();
  const everything = { '3D view': picture, 'all panes': allPanes, 'turning model': () => video('turn'), plan: () => video('plan'), report };

  it('is waited for: a fiber tract that has not arrived', async () => {
    for (const make of Object.values(everything)) {
      await open({ tracts: { pyramidal: { lines: TRACT, loaded: false } } });
      scene();
      await make();
      expect(useTracts.getState().loaded.pyramidal).toBeDefined();
      expect(saveFile).toHaveBeenCalledTimes(1);
      vi.mocked(saveFile).mockClear();
      resetBenchPanes();
    }
  });

  it('stops the export when it does not come, and is named', async () => {
    for (const make of Object.values(everything)) {
      await open({ tracts: { pyramidal: { lines: TRACT, gone: true } } });
      scene();
      await expect(make()).rejects.toThrow('Pyramidal would be missing. The tract is not available.');
      nothing();
      resetBenchPanes();
    }
    serveTract('pyramidal', TRACT);
    await picture();
    expect(saveFile).toHaveBeenCalledTimes(1);
  });

  it('is not needed where it is not shown', async () => {
    await open({ tracts: { pyramidal: { lines: TRACT, gone: true } } });
    setTractView('pyramidal', { visible: false });
    await picture();
    setTractView('pyramidal', { visible: true });
    toggleIsolate('tumor');
    await picture();
    await video('turn');
    expect(saveFile).toHaveBeenCalledTimes(3);
    // A video of the plan and a report show the steps as they are, not the structure that is looked at alone.
    await expect(video('plan')).rejects.toThrow('Pyramidal would be missing.');
    await expect(report()).rejects.toThrow('Pyramidal would be missing.');
  });

  it('can be the image itself: in 3D only where the view shows it, on slices always', async () => {
    await open();
    useCase.setState({ series: [T1, { ...T1, id: 'flair', sequence: 'FLAIR' }] });
    const asked: string[] = [];
    stores().images.load = async (series: Series) => {
      asked.push(series.id);
      throw new Error('The connection was lost.');
    };
    setView({ seriesId: 't1', planesIn3d: { axial: false, coronal: false, sagittal: false }, volume: { ...view().volume, enabled: false }, fusion: { ...view().fusion, seriesId: 'flair' } });
    scene();
    await picture();
    await allPanes();
    expect(asked).toEqual([]);
    setView({ volume: { ...view().volume, enabled: true } });
    for (const make of Object.values(everything)) await expect(make()).rejects.toThrow('The image “T1” would be missing. The connection was lost.');
    setView({ volume: { ...view().volume, enabled: false } });
    slice('axial');
    await expect(allPanes()).rejects.toThrow('The image “T1” and the image “FLAIR” would be missing. The connection was lost.');
    await expect(report(true)).rejects.toThrow('The image “T1” and the image “FLAIR” would be missing.');
  });

  it('can be a mask on a slice', async () => {
    await open();
    const mask = (id: string, voxel_count: number) => ({ id, name: id, series_id: 't1', voxel_count }) as Segmentation;
    useCase.setState({ series: [T1], segmentations: [mask('Edema', 900), mask('Empty', 0), mask('Loaded', 700)] });
    setView({ seriesId: 't1' });
    stores().masks.arriving = (id: string) => id !== 'Loaded';
    const load = vi.fn(async (_mask: Segmentation) => {
      throw new Error('The connection was lost.');
    });
    stores().masks.load = load;
    slice('axial');
    await expect(allPanes()).rejects.toThrow('The mask “Edema” would be missing. The connection was lost.');
    expect(load.mock.calls.map(([asked]) => asked.id)).toEqual(['Edema']);
    setView({ hiddenMasks: { Edema: true } });
    await allPanes();
    expect(saveFile).toHaveBeenCalledTimes(1);
  });

  it('is waited for as long as it still comes nearer, and then named', async () => {
    await open();
    useCase.setState({ series: [T1] });
    setView({ seriesId: 't1', volume: { ...view().volume, enabled: true } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let progress: () => void = () => undefined;
    Object.assign(stores().images, { load: () => new Promise(() => undefined), subscribe: (listener: () => void) => ((progress = listener), () => undefined) });
    let error: Error | null = null;
    const made = picture().catch((reason: Error) => (error = reason));
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      progress();
    }
    expect(error).toBeNull();
    await vi.advanceTimersByTimeAsync(21_000);
    await made;
    expect(error).toEqual(new Error('The image “T1” would be missing. It is still loading. Try again in a moment.'));
    nothing();
  });
});
