import type * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Series, StageObject, Trajectory, Vec3 } from '@/lib/api/types';
import type { GeometryClient } from '@/lib/geometry/client';
import { decodeMesh, encodeMesh } from '@/lib/geometry/codec';
import { IDENTITY } from '@/lib/vec';
import { frameSphere, STANDARD_VIEWS, type Sphere, type StandardView, type ViewProjection } from '../engine/camera';
import { prepareMesh } from '../engine/mesh-prep';
import type { SceneItem } from '../engine/scene-renderer';
import { sphereMesh } from '../engine/shapes';
import { gridCorners, gridOf } from '../engine/volume';
import { MeshStore } from '../session';
import { resetCase, useCase } from '../state/case';
import { resetPlan, usePlan } from '../state/plan';
import { resetView, setView, view } from '../state/view';
import { trajectoryParts } from './marks';
import { scenePanes } from './panes';
import { depthSphere, requestSurface, ScenePane } from './scene-pane';

/** The stores of an open workstation; each test puts in what it needs. */
const stores = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../session', async (original) => ({ ...(await original<typeof import('../session')>()), session: () => stores.current, hasSession: () => true }));

/** A pane without a page around it: the constructor needs a document and a graphics card, the methods under test do not. */
interface TestPane {
  items(): SceneItem[];
  projection(width?: number, height?: number, items?: SceneItem[]): ViewProjection;
}
const pane = (): TestPane => Object.assign(Object.create(ScenePane.prototype) as object, { width: 900, height: 600, source: null }) as unknown as TestPane;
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
