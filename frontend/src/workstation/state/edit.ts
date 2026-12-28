/** Selection of vertices, edges and faces, and writing edited surfaces back into the plan. */
import * as THREE from 'three';
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { Matrix4Elements, PlanStage, StageObject } from '@/lib/api/types';
import type { Selection, SelectionMode } from '@/lib/geometry/contract';
import { transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { selection as select } from '@/lib/geometry/selection';
import { CallStopped, stopCalls } from '@/lib/geometry/rpc';
import { topologyOf } from '@/lib/geometry/topology';
import { isIdentity } from '@/lib/vec';
import { live } from '../engine/live';
import { flatMaterial } from '../engine/scene-renderer';
import { hasSession, session } from '../session';
import { redrawScenes } from '../views/panes';
import { findMesh, useCase } from './case';
import { canCorrect, commit, commitCorrection } from './operations';
import { currentStage, onFinalIds, planData, stageObjectOf, usePlan } from './plan';
import { finalId, remapIds, withFinalIds } from './ids';
import { options } from './tool-options';
import { useView, view } from './view';

interface EditState { meshId: string | null; versionId: string | null; selection: Selection | null }
export const useEdit = create<EditState>(() => ({ meshId: null, versionId: null, selection: null }));
onFinalIds((map) => useEdit.setState((s) => ({ meshId: remapIds(s.meshId, map), versionId: remapIds(s.versionId, map) })));

/** Where a tool read the surface it changes: the step, and what that step showed of the structure. */
export interface EditStart { stageId: string; versionId: string; transform: Matrix4Elements }

/** The selected structure if it may be edited; otherwise says why not. */
export function editable(quiet = false): { object: StageObject; data: MeshData; start: EditStart } | null {
  const { selectedMesh } = view();
  const say = (text: string, description?: string) => {
    if (!quiet) toast.info(text, { description });
    return null;
  };
  if (useCase.getState().readOnly) return say('You can view this case but not change it.');
  const object = selectedMesh ? stageObjectOf(selectedMesh) : undefined;
  if (!object) return say('Select a structure first', 'Click it in 3D or in the list on the left.');
  if (object.locked) return say(`“${findMesh(object.mesh_id)?.name}” is locked`, 'Unlock it in the list on the left to change it.');
  const { meshes } = session();
  const data = meshes.exact(object.version_id);
  if (!data) {
    if (quiet) return null;
    // Only what is drawn gets loaded by itself: a hidden structure is fetched for the tool here.
    const failed = meshes.error(object.version_id);
    meshes.load({ id: object.version_id, triangle_count: 0 }, 0).catch(() => undefined);
    return failed ? say('The surface could not be loaded', `${failed} Try again.`) : say('The surface is still loading.', 'Try again in a moment.');
  }
  return { object, data, start: { stageId: currentStage().id, versionId: object.version_id, transform: object.transform } };
}

export function setSelection(object: Pick<StageObject, 'mesh_id' | 'version_id'> | null, selection: Selection | null): void {
  const some = object && selection?.elements.length ? selection : null;
  useEdit.setState({ meshId: some ? object!.mesh_id : null, versionId: some ? object!.version_id : null, selection: some });
  refreshSelection();
}
/** Selection on the version that is shown now; null when it belongs to an older shape. */
export function currentSelection(): { object: StageObject; data: MeshData; selection: Selection } | null {
  const { meshId, versionId, selection } = useEdit.getState();
  const object = meshId ? stageObjectOf(meshId) : undefined;
  const data = object && object.version_id === versionId ? session().meshes.exact(object.version_id) : null;
  return object && data && selection ? { object, data, selection } : null;
}
export const selectedFaces = (): Uint32Array | undefined => {
  const now = currentSelection();
  return now ? select.toFaces(topologyOf(now.data), now.selection) : undefined;
};
export const selectedVertices = (): Uint32Array | undefined => {
  const now = currentSelection();
  return now ? select.toVertices(topologyOf(now.data), now.selection) : undefined;
};

/** Expand, contract, invert, connected, or a change of the element type. */
export function changeSelection(how: 'expand' | 'contract' | 'invert' | 'connected' | 'all' | SelectionMode): void {
  if (how === 'all') {
    const target = editable();
    if (!target) return;
    const { mode } = options().select;
    const topology = topologyOf(target.data);
    const count = mode === 'vertex' ? target.data.positions.length / 3 : mode === 'edge' ? topology.edges.length / 2 : target.data.indices.length / 3;
    return setSelection(target.object, { mode: mode === 'object' ? 'face' : mode, elements: Uint32Array.from({ length: count }, (_, i) => i) });
  }
  const now = currentSelection();
  if (!now) return;
  const topology = topologyOf(now.data);
  const next = how === 'vertex' || how === 'edge' || how === 'face' ? select.convert(topology, now.selection, how) : select[how](topology, now.selection);
  setSelection(now.object, next);
}

// ----------------------------------------------------------------- display

const ACCENT = '#f0b44c';
/** Highlights elements of a surface: triangles filled, edges as lines, vertices as points. */
export function elementsObject(data: MeshData, matrix: number[], selection: Selection, color = ACCENT): THREE.Object3D {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
  let object: THREE.Object3D;
  if (selection.mode === 'face') {
    const index = new Uint32Array(selection.elements.length * 3);
    selection.elements.forEach((f, i) => {
      index[i * 3] = data.indices[f * 3];
      index[i * 3 + 1] = data.indices[f * 3 + 1];
      index[i * 3 + 2] = data.indices[f * 3 + 2];
    });
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    object = new THREE.Mesh(geometry, flatMaterial(color, { opacity: 0.55, offset: -2 }));
  } else if (selection.mode === 'edge') {
    const { edges } = topologyOf(data);
    const index = new Uint32Array(selection.elements.length * 2);
    selection.elements.forEach((e, i) => {
      index[i * 2] = edges[e * 2];
      index[i * 2 + 1] = edges[e * 2 + 1];
    });
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    object = new THREE.LineSegments(geometry, flatMaterial(color, { offset: -2 }));
  } else {
    geometry.setIndex(new THREE.BufferAttribute(selection.elements.slice(), 1));
    object = new THREE.Points(geometry, flatMaterial(color, { size: 5, offset: -2 }));
  }
  object.matrixAutoUpdate = false;
  object.matrix.fromArray(matrix);
  object.frustumCulled = false;
  return object;
}
export function refreshSelection(): void {
  live.selection = null;
  const now = hasSession() && view().mode === 'edit' ? currentSelection() : null;
  if (now) live.selection = elementsObject(now.data, now.object.transform, now.selection);
  redrawScenes();
}
/** Keeps the highlight in step with undo, step changes and the mode. */
export function watchSelection(): () => void {
  const stops = [
    usePlan.subscribe((s, b) => s.document !== b.document && useEdit.getState().selection && refreshSelection()),
    useView.subscribe((s, b) => {
      if (s.selectedMesh !== b.selectedMesh && useEdit.getState().meshId && s.selectedMesh !== useEdit.getState().meshId) setSelection(null, null);
      else if (s.mode !== b.mode) refreshSelection();
    }),
  ];
  return () => {
    stops.forEach((f) => f());
    live.selection = null;
    useEdit.setState({ meshId: null, versionId: null, selection: null });
  };
}

// ----------------------------------------------------------------- writing

const CHANGED = 'The structure was changed while the tool was running. Try again.';
/**
 * The structure in the step an edit was started in, as long as that step still shows what the
 * tool read. Otherwise the result belongs to a shape that is gone, and must not be written.
 */
export function startedOn(id: string, start: EditStart): { stage: PlanStage; object: StageObject } {
  const { stageId, versionId, transform } = withFinalIds(start);
  const stage = planData().stages.find((s) => s.id === stageId);
  if (!stage) throw new Error('The step this belongs to has been deleted.');
  const object = stage.objects.find((o) => o.mesh_id === finalId(id));
  if (!object || object.version_id !== versionId || object.transform.some((v, i) => v !== transform[i])) throw new Error(CHANGED);
  return { stage, object };
}

/**
 * The surface where the step shows it. Tools work on that, so that the lengths they take and
 * report are millimeters in the world, also for a structure that was scaled by hand.
 */
export const inWorld = (data: MeshData, transform: Matrix4Elements): MeshData => (isIdentity(transform) ? data : transformMesh(data, transform));

const OFFER_STOP_AFTER_MS = 5000;
const OFFER_STOP_FOR_MS = 15_000;
/**
 * Runs a calculation of the geometry engine that the user waits for. When it takes long, the user
 * can stop it: the engine is restarted and nothing is changed.
 */
export async function stoppable(what: string, task: () => Promise<void>): Promise<void> {
  let running = true;
  let timer: ReturnType<typeof setTimeout>;
  const stop = (): void => {
    // The offer can still be on the screen when the calculation is over.
    if (!running) return void toast.info(`${what} has already ended`);
    // Only the engine can be stopped, not the loading before it works and not the storing after it.
    if (!stopCalls(session().geometry)) toast.info('This cannot be stopped right now', { description: 'A surface is being loaded or the result is being stored.' });
  };
  const offer = (): void => {
    toast.info(`${what} is taking a while`, { description: 'You can wait or stop it. Stopping changes nothing.', action: { label: 'Stop', run: stop }, durationMs: OFFER_STOP_FOR_MS });
    timer = setTimeout(offer, OFFER_STOP_FOR_MS);
  };
  timer = setTimeout(offer, OFFER_STOP_AFTER_MS);
  try {
    await task();
  } catch (error) {
    if (!(error instanceof CallStopped)) throw error;
    toast.info(`${what} was stopped`, { description: 'Nothing was changed.' });
  } finally {
    running = false;
    clearTimeout(timer);
  }
}

interface EditOptions {
  type?: string;
  keepSelection?: boolean;
  /** Moves anatomy instead of correcting how it was reconstructed */
  simulated?: boolean;
  /** Where the tool read the surface. Without it: the step as it is shown at this moment */
  start?: EditStart;
  /** Takes the given surface to the world, when it is not in the coordinates the object had at the start */
  placed?: Matrix4Elements;
}
/**
 * Stores an edited surface in the step the edit was started in: as an edit of the reconstruction
 * while the structure is still untouched by surgery, as a simulated change after that. Refuses
 * when that step no longer shows what the tool read. Returns what the step shows afterwards,
 * which is where the next edit starts.
 */
export async function commitEdit(id: string, mesh: MeshData, label: string, { type = 'edit', keepSelection = false, simulated = false, start, placed }: EditOptions = {}): Promise<EditStart> {
  const meshId = withFinalIds(id);
  const shown = stageObjectOf(meshId);
  if (!start && !shown) throw new Error('The structure is no longer in this step.');
  const { stage, object } = startedOn(meshId, start ?? { stageId: currentStage().id, versionId: shown!.version_id, transform: shown!.transform });
  const before = keepSelection ? useEdit.getState().selection : null;
  const matrix = placed ?? object.transform;
  const world = isIdentity(matrix) ? mesh : transformMesh(mesh, matrix);
  if (!simulated && canCorrect(object)) await commitCorrection(meshId, world, label);
  else await commit(type, { label, params: { mesh_id: meshId }, changes: [{ meshId, mesh: world }] }, stage.id);
  const after = planData().stages.find((s) => s.id === stage.id)?.objects.find((o) => o.mesh_id === meshId);
  if (!after) throw new Error('The step this belongs to has been deleted.');
  if (after.version_id === object.version_id) throw new Error(CHANGED);
  const now = stageObjectOf(meshId);
  // The selection belongs to what is shown: it follows only when that is the new surface.
  if (now?.version_id === after.version_id) setSelection(before ? now : null, before);
  else if (currentStage().id !== stage.id) toast.info(`The change was made in “${stage.name}”`, { description: 'That is the step the tool was started in.' });
  return { stageId: stage.id, versionId: after.version_id, transform: after.transform };
}
