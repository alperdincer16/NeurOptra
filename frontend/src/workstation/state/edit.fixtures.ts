/**
 * A workstation without a browser, for the tests of the editing tools: a case, its plan and
 * surfaces in memory, with the functions of the worker run in the calling thread.
 */
import type { CameraState, Matrix4Elements, Mesh, PlanStage, Vec3 } from '@/lib/api/types';
import type { GeometryClient } from '@/lib/geometry/client';
import { createGeometryEngine } from '@/lib/geometry/engine';
import type { MeshData } from '@/lib/geometry/mesh';
import { surgeryOps } from '@/lib/surgery/worker-ops';
import * as sessionModule from '../session';
import type { ScenePointer } from '../tools/types';
import type { PanePointer } from '../views/pane';
import { ScenePane } from '../views/scene-pane';
import { useCase } from './case';
import { changeData, changeStage, openPlan, planData } from './plan';
import { insertStage } from './plan-data';
import { setView } from './view';

type Bench = Pick<sessionModule.Session, 'geometry' | 'background' | 'meshes' | 'signal'>;
/**
 * The test replaces the session by this holder before anything else is loaded:
 *
 *     vi.mock('../session', async (original) => {
 *       const bench = { current: null as unknown };
 *       return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
 *     });
 */
const holder = (sessionModule as unknown as { bench: { current: Bench | null } }).bench;

export const structure = (id: string, more: Partial<Mesh> = {}): Mesh =>
  ({
    id, name: id[0].toUpperCase() + id.slice(1), structure: id, group: 'anatomy', plan_id: null, origin: 'imaging', color: '#ffffff', opacity: 1, parent_mesh_id: null,
    current_version: { id: `${id}-v1`, triangle_count: 0 }, original_version: { id: `${id}-v1` }, left_behind_ids: [], reconstruction_ids: [`${id}-v1`], version_count: 1, ...more,
  }) as unknown as Mesh;

/**
 * Opens a case that may be edited, with a plan of one step. Each structure shows its version
 * `<id>-v1`; a structure given without a surface has not been loaded.
 */
export async function openBench(parts: Record<string, MeshData | null>, meshes: Mesh[] = Object.keys(parts).map((id) => structure(id))): Promise<Bench> {
  const engine = { ...createGeometryEngine(), ...surgeryOps } as unknown as GeometryClient;
  const signal = new AbortController().signal;
  const bench: Bench = { geometry: { ...engine }, background: { ...engine }, meshes: new sessionModule.MeshStore(engine, signal), signal };
  holder.current = bench;
  useCase.setState({ meshes, readOnly: false });
  openPlan(null, meshes);
  for (const [id, data] of Object.entries(parts)) if (data) await bench.meshes.put(`${id}-v1`, data);
  setView({ selectedMesh: Object.keys(parts)[0] ?? null });
  return bench;
}

/** Adds a step after the last one and shows it. */
export function addStep(name: string): PlanStage {
  changeData('Add step', (data) => insertStage(data, data.stages.at(-1)!.id, name, 'custom'));
  const stage = planData().stages.at(-1)!;
  showStep(stage.id);
  return stage;
}
export const showStep = (stageId: string): void => changeData('Go to step', (data) => ({ ...data, active_stage_id: stageId }), { undoable: false });
/** Shows another surface or position of a structure in a step, as a simulated operation or a hand movement would. */
export const place = (stageId: string, meshId: string, change: { version_id?: string; transform?: Matrix4Elements }): void =>
  changeStage('Place', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === meshId ? { ...o, ...change } : o)) }), { stageId });
export const shownIn = (stageId: string, meshId: string) => planData().stages.find((s) => s.id === stageId)!.objects.find((o) => o.mesh_id === meshId);

/**
 * The 3D pane as the tools get it, without a page around it: what it shows, its projection and
 * what it finds under the pointer are those of the workstation, for a camera that looks from
 * `position` at `target`. The pointers are made for the tool that is chosen in the view.
 */
export function scenePane(position: Vec3, target: Vec3, width = 800, height = 600, more: Partial<CameraState> = {}) {
  setView({ camera: { position, target, up: [0, 1, 0], fov: 28, orthographic: false, orthoHeight: 200, ...more } });
  // The constructor needs a document and a graphics card, the methods used here do not.
  const pane = Object.assign(Object.create(ScenePane.prototype) as object, { width, height, source: null }) as unknown as ScenePane;
  const pixel = (x: number, y: number, keys: Partial<PanePointer> = {}): ScenePointer =>
    pane['pointerFor']({ x, y, button: 0, buttons: 1, shift: false, alt: false, ctrl: false, clicks: 1, touch: false, ...keys });
  const project = (world: Vec3): { x: number; y: number } => pane.projection().project(world);
  return {
    pane, project,
    /** The pointer at a place of the screen, with what the pane finds there for the tool. */
    pixel,
    /** The pointer over a point of the world. */
    at(world: Vec3, keys: Partial<PanePointer> = {}): ScenePointer {
      const { x, y } = project(world);
      return pixel(x, y, keys);
    },
  };
}
