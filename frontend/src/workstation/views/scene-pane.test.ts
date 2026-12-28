import type * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CameraState, ClipPlane, PlanStage, Series, StageObject, Trajectory, Vec3 } from '@/lib/api/types';
import type { GeometryClient } from '@/lib/geometry/client';
import { decodeMesh, encodeMesh } from '@/lib/geometry/codec';
import { IDENTITY } from '@/lib/vec';
import { frameSphere, STANDARD_VIEWS, type Sphere, type StandardView, type ViewProjection } from '../engine/camera';
import { live } from '../engine/live';
import { prepareMesh } from '../engine/mesh-prep';
import type { SceneItem } from '../engine/scene-renderer';
import { sphereMesh } from '../engine/shapes';
import { gridCorners, gridOf } from '../engine/volume';
import { MeshStore } from '../session';
import { resetCase, useCase } from '../state/case';
import { currentStage, planData, resetPlan, usePlan } from '../state/plan';
import { resetView, setView, view } from '../state/view';
import { HOLD_SECONDS, MOVE_SECONDS, showPosition } from '../timeline/player';
import { frameAt, type VideoSpec } from '../timeline/recorder';
import { trajectoryParts } from './marks';
import { scenePanes } from './panes';
import { depthSphere, requestSurface, ScenePane, type SceneSource } from './scene-pane';

/** The stores of an open workstation; each test puts in what it needs. */
const stores = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../session', async (original) => ({ ...(await original<typeof import('../session')>()), session: () => stores.current, hasSession: () => true }));

/** A pane without a page around it: the constructor needs a document and a graphics card, the methods under test do not. */
interface TestPane {
  items(): SceneItem[];
  extras(): { solids: THREE.Object3D[]; glass: THREE.Object3D[] };
  projection(width?: number, height?: number, items?: SceneItem[]): ViewProjection;
}
const pane = (source: SceneSource | null = null): TestPane => Object.assign(Object.create(ScenePane.prototype) as object, { width: 900, height: 600, source }) as unknown as TestPane;
const VIEWS = Object.keys(STANDARD_VIEWS) as StandardView[];

beforeEach(() => {
  resetCase();
  resetPlan();
  resetView();
  stores.current = {};
});

describe('depth range of the 3D view', () => {
  // Only a small tumor is shown; the head around it is hidden.
  const tumor: Sphere = { center: [45, 0, 0], radius: 15 };
  const items = [{ id: 'tumor', mesh: { sphere: tumor }, matrix: IDENTITY }] as unknown as SceneItem[];
  /** 240 × 240 × 160 mm around the middle of the head. */
  const image = {
    id: 'T1', dims: [240, 240, 160], spacing: [1, 1, 1], frames: 1,
    affine: [[1, 0, 0, -119.5], [0, 1, 0, -119.5], [0, 0, 1, -79.5], [0, 0, 0, 1]],
    to_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
  } as unknown as Series;
  const corners = gridCorners(gridOf(image));
  /** Looks at the whole head from one of the six sides. */
  const lookFrom = (name: StandardView, orthographic = false) =>
    setView({ camera: frameSphere({ center: [0, 0, 0], radius: 190 }, STANDARD_VIEWS[name].from, STANDARD_VIEWS[name].up, { aspect: 1.5, orthographic }) });
  const drawn = (projection: ViewProjection, p: Vec3) => {
    const { depth, visible } = projection.project(p);
    return visible && depth > 0 && depth < 1;
  };
  beforeEach(() => {
    useCase.setState({ series: [image] });
    setView({ seriesId: 'T1' });
  });

  it('holds the whole image when it is rendered as a volume', () => {
    setView({ volume: { ...view().volume, enabled: true } });
    for (const orthographic of [false, true]) {
      for (const name of VIEWS) {
        lookFrom(name, orthographic);
        const projection = pane().projection(900, 600, items);
        expect(corners.filter((corner) => !drawn(projection, corner)), `${name}${orthographic ? ', orthographic' : ''}`).toEqual([]);
      }
    }
  });

  it('holds the whole image when a slice is shown in 3D', () => {
    setView({ planesIn3d: { ...view().planesIn3d, coronal: true } });
    for (const name of VIEWS) {
      lookFrom(name);
      const projection = pane().projection(900, 600, items);
      expect(corners.filter((corner) => !drawn(projection, corner)), name).toEqual([]);
    }
  });

  it('holds trajectories from end to end, with their corridor and their lead', () => {
    const base = { name: '', color: '#f2c14e', visible: true, preferred: false, notes: '', created_at: '' };
    // 90 mm from the scalp to the tumor, and an electrode whose lead leaves through the entry point.
    const biopsy: Trajectory = { ...base, id: 'biopsy', purpose: 'surgical', points: [[45, 0, 90], [45, 0, 0]], corridor: { shape: 'cone', entry_radius_mm: 9, target_radius_mm: 3 }, implant: null };
    const electrode: Trajectory = {
      ...base, id: 'electrode', purpose: 'electrode', points: [[130, 20, 10], [45, 0, 0]], corridor: { shape: 'none', entry_radius_mm: 0, target_radius_mm: 0 },
      implant: { kind: 'electrode', diameter_mm: 1.3, contacts: 4, contact_length_mm: 1.5, contact_spacing_mm: 0.5, tip_length_mm: 1.5 },
    };
    const hidden: Trajectory = { ...base, id: 'hidden', purpose: 'surgical', visible: false, points: [[45, 0, -400], [45, 0, 0]], corridor: { shape: 'none', entry_radius_mm: 0, target_radius_mm: 0 }, implant: null };
    const state = usePlan.getState();
    const [stage] = state.document.data.stages;
    usePlan.setState({ document: { ...state.document, data: { ...state.document.data, stages: [{ ...stage, trajectories: [biopsy, electrode, hidden] }] } } });
    const vertices: Vec3[] = [];
    for (const trajectory of [biopsy, electrode]) {
      const parts = trajectoryParts(trajectory);
      for (const part of [...parts.solids, ...parts.glass]) {
        const position = (part as THREE.Mesh).geometry.getAttribute('position');
        for (let i = 0; i < position.count; i++) vertices.push([position.getX(i), position.getY(i), position.getZ(i)]);
      }
    }
    expect(vertices.length).toBeGreaterThan(100);
    for (const name of VIEWS) {
      lookFrom(name);
      const projection = pane().projection(900, 600, items);
      expect(vertices.filter((vertex) => !drawn(projection, vertex)).length, name).toBe(0);
      // What is hidden does not widen the range: seen along it, its far end stays outside.
      if (name === 'superior' || name === 'inferior') expect(drawn(projection, [45, 0, -400])).toBe(false);
    }
  });

  it('stays close around the surfaces when nothing else is drawn', () => {
    lookFrom('anterior');
    const { near, far } = pane().projection(900, 600, items).three;
    // 60 mm around the tumor for tools and marks, as before.
    expect(far - near).toBeCloseTo(2 * 60 * 1.05, 6);
    expect(depthSphere(tumor, [])).toEqual({ center: tumor.center, radius: 60 });
    expect(depthSphere({ center: [0, 0, 0], radius: 100 }, []).radius).toBeCloseTo(135, 9);
  });

  it('grows just as far as the farthest thing reaches, and ignores what has no size', () => {
    const inside: Sphere = { center: [50, 0, 0], radius: 20 };
    const far: Sphere = { center: [45, 0, 200], radius: 10 };
    expect(depthSphere(tumor, [inside])).toEqual({ center: tumor.center, radius: 60 });
    expect(depthSphere(tumor, [inside, far])).toEqual({ center: tumor.center, radius: 210 });
    expect(depthSphere(tumor, [{ center: [0, 0, 0], radius: Infinity }, { center: [NaN, 0, 0], radius: 1 }])).toEqual({ center: tumor.center, radius: 60 });
  });
});

describe('surfaces that a step shows', () => {
  /** The worker's functions, called directly. */
  const background = {
    prepareMesh: async (mesh: Parameters<typeof prepareMesh>[0]) => prepareMesh(mesh),
    encode: async (mesh: Parameters<typeof encodeMesh>[0]) => encodeMesh(mesh),
    decode: async (bytes: ArrayBuffer) => decodeMesh(bytes),
  } as unknown as GeometryClient;
  const object = (id: string, version: string): StageObject => ({ mesh_id: id, version_id: version, visible: true, color: '#ff0000', opacity: 1, wireframe: false, locked: false, transform: IDENTITY, flap: null });
  const redraw = vi.fn();
  const onScreen = { invalidate: redraw } as unknown as ScenePane;
  let now = 0;
  beforeEach(() => {
    now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    redraw.mockClear();
    scenePanes.add(onScreen);
  });
  afterEach(() => {
    scenePanes.delete(onScreen);
    vi.restoreAllMocks();
  });
  const show = (objects: StageObject[]) => {
    const state = usePlan.getState();
    const [stage] = state.document.data.stages;
    usePlan.setState({ document: { ...state.document, data: { ...state.document.data, stages: [{ ...stage, objects }] } } });
  };

  it('come back when they were put aside to save memory and exist nowhere else', async () => {
    // Room for one surface: the result of an edit that was not stored yet is packed once another one is made.
    const store = new MeshStore(background, new AbortController().signal, 1);
    stores.current = { meshes: store };
    const edited = sphereMesh([1, 2, 3], 10);
    await store.put('local-a', edited);
    now = 60_000;
    await store.put('local-b', sphereMesh([0, 0, 0], 5));
    await vi.waitFor(() => expect(store.exact('local-a')).toBeNull(), { timeout: 10_000 });

    // The user goes back to the step that shows it.
    show([object('a', 'local-a'), object('b', 'local-b')]);
    const scene = pane();
    expect(scene.items().map((item) => item.id)).toEqual(['b']);
    await vi.waitFor(() => expect(scene.items().map((item) => item.id)).toEqual(['a', 'b']), { timeout: 10_000 });
    expect(store.exact('local-a')?.positions).toEqual(edited.positions);
    await vi.waitFor(() => expect(redraw).toHaveBeenCalled());
  });

  it('are not asked for over and over while the store still prepares them', async () => {
    let release = () => {};
    const slow = { ...background, prepareMesh: async (mesh: Parameters<typeof prepareMesh>[0]) => { await new Promise<void>((resolve) => { release = resolve; }); return prepareMesh(mesh); } } as unknown as GeometryClient;
    const store = new MeshStore(slow, new AbortController().signal);
    stores.current = { meshes: store };
    const putting = store.put('local-a', sphereMesh([0, 0, 0], 5));
    requestSurface({ mesh_id: 'a', version_id: 'local-a' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Nothing to draw yet: a redraw would only ask again. The store tells when the surface is ready.
    expect(redraw).not.toHaveBeenCalled();
    release();
    await putting;
    expect(store.peek('local-a')).not.toBeNull();
  });

  it('are drawn as soon as a stored version has arrived, and failed ones are left alone', async () => {
    const asked: string[] = [];
    const arrived = new Set<string>();
    stores.current = {
      meshes: {
        error: (id: string) => (id === 'broken' ? 'The surface could not be loaded.' : null),
        peek: (id: string) => (arrived.has(id) ? {} : null),
        load: (version: { id: string }) => { asked.push(version.id); arrived.add(version.id); return Promise.resolve(); },
      },
    };
    requestSurface({ mesh_id: 'a', version_id: 'stored' });
    requestSurface({ mesh_id: 'b', version_id: 'broken' });
    await vi.waitFor(() => expect(redraw).toHaveBeenCalledTimes(1));
    expect(asked).toEqual(['stored']);
  });
});

describe('while the steps play', () => {
  const camera: CameraState = { position: [0, -500, 0], target: [0, 0, 0], up: [0, 0, 1], fov: 28, orthographic: false, orthoHeight: 250 };
  const object = (id: string, version: string): StageObject => ({ mesh_id: id, version_id: version, visible: true, color: '#ff0000', opacity: 1, wireframe: false, locked: false, transform: IDENTITY, flap: null });
  const clip = (name: string, scope: string[] | null = null): ClipPlane => ({ id: name, name, normal: [0, 0, -1], constant: 40, enabled: true, scope });
  const path = (id: string): Trajectory => ({
    id, name: id, purpose: 'surgical', color: '#f2c14e', visible: true, preferred: false, notes: '', created_at: '', points: [[30, 0, 95], [30, 0, 20]],
    corridor: { shape: 'cylinder', entry_radius_mm: 8, target_radius_mm: 8 }, implant: null,
  });
  const step = (id: string, objects: StageObject[], more: Partial<PlanStage> = {}): PlanStage => ({ ...currentStage(), id, name: id, objects, camera, clips: [], trajectories: [], ...more });
  const open = (stages: PlanStage[], active: string) => {
    const state = usePlan.getState();
    usePlan.setState({ document: { ...state.document, data: { ...state.document.data, stages, active_stage_id: active } } });
  };
  /** Everything a pane draws of a step besides the shapes themselves */
  const shown = (scene: TestPane) => {
    const { solids, glass } = scene.extras();
    return { clips: scene.items().map((item) => `${item.id.replace(':before', '')}: ${item.clips.map((plane) => (plane as ClipPlane).name).join()}`), solids, glass };
  };
  /** The frame of the video of the plan at a position of the timeline */
  const inVideo = (position: number): TestPane => {
    const i = Math.min(planData().stages.length - 1, Math.floor(position));
    const spec: VideoSpec = { kind: 'plan', stages: planData().stages, camera, width: 1280, height: 720, seconds: 8, speed: 1, marks: true, background: '#000000' };
    const frame = frameAt(spec, i * (HOLD_SECONDS + MOVE_SECONDS) + HOLD_SECONDS + (position - i) * MOVE_SECONDS);
    return pane({ label: '', stage: frame.stage, camera: frame.camera, objects: frame.objects ?? frame.stage.objects });
  };

  beforeEach(() => {
    stores.current = { meshes: { peek: () => ({ gpu: { sphere: { center: [0, 0, 0], radius: 90 } }, preview: false }) } };
  });
  afterEach(() => {
    live.playback = null;
  });

  it('draws every step with its own clip planes and trajectories, whichever step is active', () => {
    const objects = [object('skull', 'skull-1'), object('brain', 'brain-1')];
    const approach = path('approach');
    const stages = [
      step('Anatomy', objects),
      step('Craniotomy', objects, { clips: [clip('Axial plane')] }),
      step('Exposure', objects, { clips: [clip('Axial plane'), clip('Coronal plane', ['skull'])], trajectories: [approach] }),
    ];
    const parts = trajectoryParts(approach);
    const expected = [
      { clips: ['skull: ', 'brain: '], solids: [], glass: [] },
      { clips: ['skull: Axial plane', 'brain: Axial plane'], solids: [], glass: [] },
      { clips: ['skull: Axial plane,Coronal plane', 'brain: Axial plane'], solids: parts.solids, glass: parts.glass },
    ];
    for (const active of stages) {
      open(stages, active.id);
      for (const position of [0, 0.4, 0.6, 1, 1.4, 1.6, 2]) {
        showPosition(position);
        expect(currentStage()).toBe(active); // playing does not change the plan
        const now = shown(pane());
        expect(now, `${position}, started on ${active.name}`).toEqual(expected[Math.round(position)]);
        // What is seen here is what the video shows.
        expect(now).toEqual(shown(inVideo(position)));
      }
      live.playback = null;
      expect(shown(pane())).toEqual(expected[stages.indexOf(active)]);
      // A pane beside it keeps showing the step chosen for it.
      showPosition(2);
      expect(shown(pane({ label: '', stage: stages[0] }))).toEqual(expected[0]);
      live.playback = null;
    }
  });

  it('treats the old shape of a structure like the structure, while the new one fades in', () => {
    // "Only Skull": a plane that opens the skull and leaves the brain whole
    const clips = [clip('Axial plane', ['skull'])];
    open([step('Anatomy', [object('skull', 'skull-1'), object('brain', 'brain-1')], { clips }), step('Craniotomy', [object('skull', 'skull-2'), object('brain', 'brain-1')], { clips })], 'Anatomy');
    for (const position of [0, 0.25, 0.75, 1]) {
      for (const scene of [() => (showPosition(position), pane()), () => inVideo(position)]) {
        const skulls = scene().items().filter((item) => item.id.startsWith('skull'));
        expect(skulls.length).toBeGreaterThan(0);
        for (const item of skulls) expect(item.clips, `${item.id} at ${position}`).toEqual(clips);
        expect(scene().items().find((item) => item.id === 'brain')!.clips).toEqual([]);
      }
    }
    // Only the skull is to be seen: its old shape included.
    setView({ isolated: ['skull'] });
    const ids = (position: number) => (showPosition(position), pane().items().map((item) => item.id));
    expect(ids(0)).toEqual(['skull:before']);
    expect(ids(0.4)).toEqual(['skull:before', 'skull']);
    expect(ids(1)).toEqual(['skull']);
    setView({ isolated: ['brain'] });
    expect(ids(0.4)).toEqual(['brain']);
  });
});
