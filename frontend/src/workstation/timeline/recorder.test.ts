import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CameraState, Implant, Mesh, Operation, PlanStage, Series, StageObject, Trajectory } from '@/lib/api/types';
import { dist, IDENTITY, translation } from '@/lib/vec';
import { resetCase, useCase } from '../state/case';
import { noteFinalIds } from '../state/ids';
import { localVersions, resetPlan, usePlan } from '../state/plan';
import { adoptMeshes } from '../state/plan-data';
import { resetView, setView } from '../state/view';
import { HOLD_SECONDS, MOVE_SECONDS } from './player';
import { captionFor, drawCaption, ease, frameAt, recordVideo, shownOf, turntable, videoSeconds, type VideoSpec } from './recorder';

// The picture needs a graphics card and the encoder a browser. What is written over the frames does not.
const frames = vi.hoisted(() => ({ written: [] as string[], encoded: [] as string[][] }));
vi.mock('../views/still', () => ({ drawStill: () => undefined, releaseStills: () => undefined }));
vi.mock('mediabunny', () => ({
  BufferTarget: class { buffer = new ArrayBuffer(8); },
  CanvasSource: class { async add() { frames.encoded.push(frames.written.splice(0)); } },
  Output: class { state = 'started'; addVideoTrack() {} async start() {} async finalize() { this.state = 'finalized'; } async cancel() {} },
  getFirstEncodableVideoCodec: async () => 'avc',
  Mp4OutputFormat: class {}, WebMOutputFormat: class {}, Quality: class {},
}));

const camera = (x: number): CameraState => ({ position: [x, -300, 40], target: [0, 0, 20], up: [0, 0, 1], fov: 30, orthographic: false, orthoHeight: 200 });
const object = (mesh_id: string, version_id: string, opacity = 1): StageObject => ({ mesh_id, version_id, visible: true, opacity, color: '#ffffff', wireframe: false, locked: false, transform: IDENTITY, flap: null }) as unknown as StageObject;
const stage = (name: string, objects: StageObject[], view: CameraState | null): PlanStage => ({ id: name, name, objects, camera: view, trajectories: [], measurements: [], annotations: [], clips: [], operations: [] }) as unknown as PlanStage;
const STAGES = [stage('Anatomy', [object('skull', 'a')], camera(0)), stage('Craniotomy', [object('skull', 'b')], null), stage('Resection', [object('skull', 'b')], camera(100))];
const spec = (more: Partial<VideoSpec>): VideoSpec => ({ kind: 'plan', stages: STAGES, camera: camera(0), width: 1280, height: 720, seconds: 8, speed: 1, marks: true, background: '#000000', ...more });

describe('videos', () => {
  it('turns the camera around the patient at the same distance and height, once', () => {
    const start = camera(50);
    for (const angle of [0.7, 2, Math.PI]) {
      const turned = turntable(start, angle);
      expect(dist(turned.position, turned.target)).toBeCloseTo(dist(start.position, start.target), 6);
      expect(turned.position[2]).toBeCloseTo(40, 6);
      expect(turned.up).toEqual([0, 0, 1]);
    }
    const last = frameAt(spec({ kind: 'turn', stages: [STAGES[0]], camera: start }), 8).camera!;
    last.position.forEach((v, i) => expect(v).toBeCloseTo(start.position[i], 6));
  });

  it('holds on every step and moves in between', () => {
    const plan = spec({});
    const cycle = HOLD_SECONDS + MOVE_SECONDS;
    expect(videoSeconds(plan)).toBeCloseTo(2 * cycle + 2, 6);
    expect(videoSeconds(spec({ speed: 2 }))).toBeCloseTo(cycle + 1, 6);
    // Resting on a step: its own objects, with labels
    const rest = frameAt(plan, HOLD_SECONDS / 2);
    expect(rest).toMatchObject({ stage: STAGES[0], title: '1  Anatomy', marks: true });
    expect(rest.objects).toBeUndefined();
    // On the way both shapes are there and labels are not
    const between = frameAt(plan, HOLD_SECONDS + MOVE_SECONDS * 0.4);
    expect(between.objects!.map((o) => o.version_id)).toEqual(['a', 'b']);
    expect(between.marks).toBe(false);
    expect(between.title).toBe('1  Anatomy');
    expect(frameAt(plan, HOLD_SECONDS + MOVE_SECONDS * 0.9).title).toBe('2  Craniotomy');
    // The last frame rests on the last step, also a little past the end
    for (const at of [videoSeconds(plan) - 0.01, videoSeconds(plan) + 1]) expect(frameAt(plan, at)).toMatchObject({ stage: STAGES[2], title: '3  Resection' });
  });

  it('keeps the first view for steps without one and has no jumps', () => {
    const plan = spec({});
    expect(frameAt(plan, HOLD_SECONDS + MOVE_SECONDS + 0.1).camera).toEqual(STAGES[0].camera);
    let before = frameAt(plan, 0).camera!;
    let longest = 0;
    for (let i = 1; i <= videoSeconds(plan) * 30; i++) {
      const now = frameAt(plan, i / 30).camera!;
      longest = Math.max(longest, dist(now.position, before.position));
      before = now;
    }
    // 100 mm in 1.6 s with easing: at most one and a half times the mean speed
    expect(longest).toBeLessThan((100 / (MOVE_SECONDS * 30)) * 1.6);
    expect(ease(0)).toBe(0);
    expect(ease(1)).toBe(1);
  });
});

// The words and the rule are those of the reports: backend/neuroptra/reports/content.py, _shown.
const IMAGES = 'Reconstruction from medical images';
const SIMULATED = 'Simulated surgical plan';

/** The structures of the case: two from the images, one that was estimated, and one from a file */
const structure = (id: string, more: Partial<Mesh> = {}): Mesh =>
  ({ id, name: id, structure: id, origin: 'imaging', source_method: 'automated', plan_id: null, current_version: { id: `${id}-1` }, original_version: { id: `${id}-1` }, left_behind_ids: [], reconstruction_ids: [`${id}-1`], ...more }) as unknown as Mesh;
const show = (...ids: string[]): StageObject[] => ids.map((id) => object(id, `${id}-1`));
const hide = (...ids: string[]): StageObject[] => show(...ids).map((o) => ({ ...o, visible: false }));
const path = (more: Partial<Trajectory> = {}): Trajectory =>
  ({ id: 'path', name: 'Path', purpose: 'surgical', points: [[0, 0, 60], [0, 0, 0]], color: '#f2c14e', visible: true, preferred: false, corridor: { shape: 'none', entry_radius_mm: 8, target_radius_mm: 5 }, implant: null, notes: '', created_at: '', ...more });
const along = (shape: 'cylinder' | 'cone'): Partial<Trajectory> => ({ corridor: { shape, entry_radius_mm: 8, target_radius_mm: 5 } });
const SCREW = { kind: 'screw', diameter_mm: 6.5, length_mm: 45, head_diameter_mm: 13, head_length_mm: 8 } as Implant;
const LEAD = { kind: 'electrode', diameter_mm: 1.27, contacts: 4, contact_length_mm: 1.5, contact_spacing_mm: 0.5, tip_length_mm: 1.5 } as Implant;
/** An operation that left this version of a structure, or nothing of it */
const operation = (mesh_id: string, after_version_id: string | null): Operation =>
  ({ id: 'operation', type: 'resection', label: 'Resect', at: '', params: {}, metrics: [], changes: [{ mesh_id, before_version_id: `${mesh_id}-1`, after_version_id }] });
/** Opens a plan of these steps. */
function plan(...steps: Partial<PlanStage>[]): PlanStage[] {
  const stages = steps.map((step, i) => ({ ...stage(`Step ${i + 1}`, [], null), ...step }));
  usePlan.setState((s) => ({ document: { ...s.document, data: { ...s.document.data, stages, active_stage_id: stages[0].id } } }));
  return stages;
}
/** The case gets or loses structures while a picture is being made, e.g. when a job ends. The open plan follows in every step. */
function caseHas(meshes: Mesh[]): void {
  useCase.setState({ meshes });
  usePlan.setState((s) => ({ document: { ...s.document, data: adoptMeshes(s.document.data, meshes) } }));
}
/** What the picture of each step of a plan says */
const say = (...steps: Partial<PlanStage>[]): string[] => plan(...steps).map((step) => captionFor([shownOf(step)]));

beforeEach(() => {
  resetCase();
  resetPlan();
  localVersions.clear();
  resetView();
  useCase.setState({ meshes: [structure('tumor'), structure('skull'), structure('tract', { source_method: 'estimated' }), structure('plate', { origin: 'imported', source_method: null })] });
});

describe('what a picture says about itself', () => {
  it('calls a step with a planned screw, electrode or corridor a plan, although its anatomy is untouched', () => {
    const planned = [path({ purpose: 'screw', implant: SCREW }), path({ purpose: 'electrode', implant: LEAD }), path(along('cylinder')), path(along('cone'))];
    expect(say(...planned.map((item) => ({ objects: show('skull'), trajectories: [item] })))).toEqual([SIMULATED, SIMULATED, SIMULATED, SIMULATED]);
    // A line from entry to target is a mark, like a measurement, and what is hidden is not in the picture.
    const lines = [path(), path({ ...along('cone'), visible: false }), path({ implant: SCREW, visible: false })];
    expect(say(...lines.map((item) => ({ objects: show('skull'), trajectories: [item] })))).toEqual([IMAGES, IMAGES, IMAGES]);
  });

  it('calls a step a plan when a structure was taken out in it or before it', () => {
    // A complete resection leaves an intact skull, and nothing else in the picture would say what happened.
    expect(say({ objects: show('tumor', 'skull') }, { objects: show('skull'), operations: [operation('tumor', null)] }, { objects: show('skull') })).toEqual([IMAGES, SIMULATED, SIMULATED]);
    // Hidden is not taken out.
    expect(say({ objects: show('tumor', 'skull') }, { objects: [...hide('tumor'), ...show('skull')] })).toEqual([IMAGES, IMAGES]);
  });

  it('calls a step a plan when one of its operations changed a structure, also when what is left is hidden', () => {
    const rest = object('tumor', 'tumor-rest');
    expect(say(
      { objects: show('tumor', 'skull') },
      { objects: [{ ...rest, visible: false }, ...show('skull')], operations: [operation('tumor', 'tumor-rest')] },
      { objects: [rest, ...show('skull')] },
    )).toEqual([IMAGES, SIMULATED, SIMULATED]);
  });

  it('calls a step a plan when a visible structure was moved, or made by a step', () => {
    const [skull] = show('skull');
    const moved = { ...skull, transform: translation([0, 0, 5]) };
    useCase.setState((s) => ({ meshes: [...s.meshes, structure('cavity', { origin: 'simulation', source_method: null, plan_id: 'plan' })] }));
    expect(say({ objects: [moved] }, { objects: [skull, object('cavity', 'cavity-1')] }, { objects: [...show('tumor'), { ...moved, visible: false }] })).toEqual([SIMULATED, SIMULATED, IMAGES]);
  });

  it('notices also that a structure was moved whose correction is not stored yet', () => {
    localVersions.set('local-1', { mesh_id: 'skull', kind: 'edited', label: 'Smooth', parent: 'skull-1' });
    const corrected = object('skull', 'local-1');
    expect(say({ objects: [corrected] }, { objects: [{ ...corrected, transform: translation([0, 0, 5]) }] })).toEqual([IMAGES, SIMULATED]);
  });

  it('still knows a correction that is stored while the video is made', () => {
    localVersions.set('unstored', { mesh_id: 'skull', kind: 'edited', label: 'Smooth', parent: 'skull-1' });
    // The video keeps the steps as they were when it began.
    const [step] = plan({ objects: [object('skull', 'unstored')] });
    expect(captionFor([shownOf(step)])).toBe(IMAGES);
    noteFinalIds(new Map([['unstored', 'skull-2']]));
    localVersions.delete('unstored');
    const stored = structure('skull', { current_version: { id: 'skull-2' } as Mesh['current_version'], left_behind_ids: [], reconstruction_ids: ['skull-1', 'skull-2'] });
    useCase.setState((s) => ({ meshes: s.meshes.map((mesh) => (mesh.id === 'skull' ? stored : mesh)) }));
    expect(captionFor([shownOf(step)])).toBe(IMAGES);
  });

  it('names what is estimated and what was imported among the visible structures', () => {
    expect(say(
      { objects: [...show('skull'), ...hide('tract', 'plate')] },
      { objects: [...show('skull', 'tract'), ...hide('plate')] },
      { objects: [...show('skull', 'plate'), ...hide('tract')] },
      { objects: show('skull', 'tract', 'plate') },
      { objects: [...show('plate'), ...hide('skull', 'tract')] },
    )).toEqual([IMAGES, `${IMAGES}, partly estimated`, `${IMAGES}, with imported models`, `${IMAGES}, partly estimated, with imported models`, 'Imported models']);
  });

  it('does not take a structure that was deleted from the case for one that a step took out, but keeps in mind what a step did to it', () => {
    // The tumor was resected in the second step. Later the model was deleted, and with it its place in every step.
    useCase.setState((s) => ({ meshes: s.meshes.filter((mesh) => mesh.id !== 'tumor') }));
    expect(say({ objects: show('skull') }, { objects: show('skull'), operations: [operation('tumor', null)] }, { objects: show('skull') })).toEqual([IMAGES, SIMULATED, SIMULATED]);
  });

  it('counts a structure that a step lacks and the case no longer has as taken out of the images, unless the plan had made it', () => {
    // A stored plan keeps what is deleted from the case.
    const made: Operation = { ...operation('cavity', 'cavity-1'), changes: [{ mesh_id: 'cavity', before_version_id: null, after_version_id: 'cavity-1' }] };
    const steps = [{ objects: show('skull', 'met') }, { objects: show('skull') }, { objects: [...show('skull', 'met'), object('cavity', 'cavity-1')], operations: [made] }];
    useCase.setState((s) => ({ meshes: [...s.meshes, structure('met')] }));
    expect(say(...steps)).toEqual([IMAGES, SIMULATED, SIMULATED]);
    useCase.setState((s) => ({ meshes: s.meshes.filter((mesh) => mesh.id !== 'met') }));
    // Where it can still be seen, nothing tells any more whether it was a plain reconstruction, an estimate or a model from a file.
    expect(say(...steps)).toEqual([SIMULATED, SIMULATED, SIMULATED]);
    const hidden = steps.map((step) => ({ ...step, objects: step.objects.map((o) => ({ ...o, visible: o.mesh_id === 'skull' })) }));
    expect(say(...hidden)).toEqual([IMAGES, SIMULATED, IMAGES]);
  });

  it('goes by the surfaces alone, also while images are shown in 3D: a report prints its words without knowing of them', () => {
    useCase.setState({ series: [{ id: 't1' } as Series] });
    for (const change of [{}, { seriesId: 't1', volume: { enabled: true, transfer: 'auto' as const, density: 1 } }, { seriesId: 't1', planesIn3d: { axial: true, coronal: false, sagittal: false } }]) {
      resetView();
      setView(change);
      // Nothing but the images, only a surface from a file, and both kinds
      expect(say({ objects: hide('skull', 'plate') }, { objects: [...hide('skull'), ...show('plate')] }, { objects: show('skull', 'plate') })).toEqual([IMAGES, 'Imported models', `${IMAGES}, with imported models`]);
    }
  });

  it('is a plan as soon as one of two steps in the picture is', () => {
    const [anatomy, resection, estimate] = plan(
      { objects: [...show('skull'), ...hide('tract')] },
      { objects: [object('skull', 'skull-opened'), ...hide('tract')] },
      { objects: [...hide('skull'), ...show('tract')] },
    );
    expect(captionFor([shownOf(anatomy), shownOf(resection)])).toBe(SIMULATED);
    expect(captionFor([shownOf(resection), shownOf(anatomy)])).toBe(SIMULATED);
    expect(captionFor([shownOf(anatomy), shownOf(anatomy)])).toBe(IMAGES);
    expect(captionFor([shownOf(anatomy), shownOf(estimate)])).toBe(`${IMAGES}, partly estimated`);
  });
});

/** A canvas that remembers what was written on it, with letters half as wide as they are high */
function paper(width: number, height: number) {
  const lines: { text: string; left: number; right: number }[] = [];
  const target: Record<string, unknown> = { font: '' };
  const canvas = { width, height, getContext: () => ctx };
  let unit = 1;
  const widthOf = (text: string) => text.length * 0.5 * Number(/(\d+(?:\.\d+)?)px/.exec(String(target.font))![1]);
  Object.assign(target, {
    canvas,
    save: () => undefined,
    restore: () => { unit = 1; },
    scale: (by: number) => { unit = by; },
    measureText: (text: string) => ({ width: widthOf(text) }),
    fillText: (text: string, x: number) => {
      const left = target.textAlign === 'right' ? x - widthOf(text) : x;
      lines.push({ text, left: left * unit, right: (left + widthOf(text)) * unit });
      frames.written.push(text);
    },
  });
  const ctx = new Proxy(target, { get: (t, key: string) => (key in t ? t[key] : () => undefined), set: (t, key: string, value) => ((t[key] = value), true) }) as unknown as CanvasRenderingContext2D;
  return { canvas, ctx, lines };
}

describe('the line on a picture', () => {
  it('stands whole on every picture, also on a narrow one', () => {
    const long = `${IMAGES}, partly estimated, with imported models`;
    for (const [width, height] of [[1920, 1080], [1200, 530], [780, 1400], [420, 700]]) {
      const { ctx, lines } = paper(width, height);
      drawCaption(ctx, width, height, '', long);
      expect(lines.map((line) => line.text)).toEqual([`${long}. Research and education only.`]);
      expect(lines[0].left, `${width} × ${height}`).toBeGreaterThan(0);
      expect(lines[0].right).toBeLessThan(width);
    }
  });
});

describe('the frames of a video', () => {
  beforeEach(() => {
    frames.written.length = frames.encoded.length = 0;
    vi.stubGlobal('window', { VideoEncoder: class {} });
    vi.stubGlobal('document', { createElement: () => paper(1280, 720).canvas });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('say what they show, also on the way from a reconstruction to a simulated step', async () => {
    const stages = plan({ name: 'Anatomy', objects: show('skull') }, { name: 'Craniotomy', objects: [object('skull', 'skull-opened')] });
    const video = spec({ stages, speed: 2 });
    await recordVideo(video, () => undefined, new AbortController().signal);
    expect(frames.encoded).toHaveLength(Math.round(videoSeconds(video) * 30));
    frames.encoded.forEach((written, i) => {
      const at = (i / 30) * video.speed;
      const words = at < HOLD_SECONDS ? IMAGES : SIMULATED;
      expect(written, `${at.toFixed(2)} s`).toEqual([at < HOLD_SECONDS + MOVE_SECONDS / 2 ? '1  Anatomy' : '2  Craniotomy', `${words}. Research and education only.`]);
    });
  });

  it('keep their line when the case gets or loses a structure while the video is made', async () => {
    const [meshes, line] = [useCase.getState().meshes, `${IMAGES}. Research and education only.`];
    for (const [what, later] of Object.entries({ gets: [...meshes, structure('brain')], loses: meshes.filter((mesh) => mesh.id !== 'tumor') })) {
      for (const kind of ['plan', 'turn'] as const) {
        caseHas(meshes);
        const stages = plan({ name: 'First', objects: show('skull', 'tumor') }, { name: 'Second', objects: show('skull', 'tumor') });
        let changed = false;
        await recordVideo(spec({ kind, stages, speed: 4, seconds: 1 }), (done) => {
          if (done > 0.3 && !changed) changed = (caseHas(later), true);
        }, new AbortController().signal);
        expect(changed).toBe(true);
        expect([...new Set(frames.encoded.splice(0).map((written) => written.at(-1)))], `${what}, ${kind}`).toEqual([line]);
      }
    }
  });

  it('have no planned path, screw or corridor at any moment when that was not asked for', () => {
    const planned = [path({ implant: SCREW, purpose: 'screw' }), path(along('cone'))];
    const stages = plan({ objects: show('skull'), trajectories: planned }, { objects: show('skull'), trajectories: planned });
    for (const video of [spec({ stages }), spec({ stages, kind: 'turn' })]) {
      for (let i = 0; i < videoSeconds(video) * 30; i++) {
        const without = frameAt({ ...video, marks: false }, i / 30);
        expect(without.stage.trajectories, `${video.kind}, frame ${i}`).toEqual([]);
        expect(without.caption).toBe(IMAGES);
        const all = frameAt(video, i / 30);
        expect(all.stage.trajectories).toBe(planned);
        expect(all.caption).toBe(SIMULATED);
      }
    }
  });

  it('show only the chosen structures while the model turns', () => {
    const [step] = plan({ objects: show('skull', 'tumor', 'tract') });
    const chosen = step.objects.filter((o) => o.mesh_id === 'tumor');
    const video = spec({ kind: 'turn', stages: [step], objects: chosen });
    for (const seconds of [0, 2.5, 8]) expect(frameAt(video, seconds)).toMatchObject({ objects: chosen, caption: IMAGES });
    // Not all of the step is in the picture, but what was done in it still counts.
    const [, after] = plan({ objects: show('skull', 'tumor') }, { objects: show('skull') });
    expect(frameAt(spec({ kind: 'turn', stages: [after], objects: after.objects }), 1).caption).toBe(SIMULATED);
  });
});
