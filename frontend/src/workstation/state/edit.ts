/** Selection of vertices, edges and faces, and writing edited surfaces back into the plan. */
import * as THREE from 'three';
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { Matrix4Elements, Mesh, StageObject } from '@/lib/api/types';
import type { Selection, SelectionMode } from '@/lib/geometry/contract';
import { transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { selection as select } from '@/lib/geometry/selection';
import { topologyOf } from '@/lib/geometry/topology';
import { isIdentity } from '@/lib/vec';
import { live } from '../engine/live';
import { flatMaterial } from '../engine/scene-renderer';
import { hasSession, session } from '../session';
import { redrawScenes } from '../views/panes';
import { findMesh, useCase } from './case';
import { canCorrect, commit, commitCorrection } from './operations';
import { currentStage, onFinalIds, stageObjectOf, usePlan } from './plan';
import { finalId, remapIds } from './ids';
import { whyNotCorrect } from './protected';
import { objectIn, sayWhere, startedOn, stillShown, type EditStart, type Shown } from './target';
import { options } from './tool-options';
import { useView, view } from './view';

interface EditState { meshId: string | null; versionId: string | null; selection: Selection | null }
export const useEdit = create<EditState>(() => ({ meshId: null, versionId: null, selection: null }));
onFinalIds((map) => useEdit.setState((s) => ({ meshId: remapIds(s.meshId, map), versionId: remapIds(s.versionId, map) })));

export function sayLocked(...objects: StageObject[]): void {
  const names = objects.map((object) => `“${findMesh(object.mesh_id)?.name}”`).join(', ');
  toast.info(`${names} ${objects.length > 1 ? 'are' : 'is'} locked`, { description: objects.length > 1 ? 'Unlock them in the list on the left to change them.' : 'Unlock it in the list on the left to change it.' });
}
/** Whether the reconstruction of a structure must not be corrected, or replaced by this version. Says why. */
export function mustNotCorrect(mesh: Mesh, versionId?: string): boolean {
  const object = stageObjectOf(mesh.id);
  const why = whyNotCorrect(mesh, versionId);
  if (why && object?.locked) sayLocked(object);
  else if (why) toast.info(`“${mesh.name}” cannot be corrected`, { description: why });
  return why !== null;
}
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
  if (object.locked) return quiet ? null : (sayLocked(object), null);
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
/**
 * The same for a tool that edits the surface. As long as no step has changed the structure that corrects its
 * reconstruction, which more than this step has a say in.
 */
export function correctable(quiet = false): ReturnType<typeof editable> {
  const target = editable(quiet);
  const mesh = target && canCorrect(target.object) ? findMesh(target.object.mesh_id) : undefined;
  return mesh && (quiet ? whyNotCorrect(mesh) !== null : mustNotCorrect(mesh)) ? null : target;
}

export function setSelection(object: Pick<StageObject, 'mesh_id' | 'version_id'> | null, selection: Selection | null): void {
  const some = object && selection?.elements.length ? selection : null;
  // Saving may have given the structure or its version the final id since the tool took hold of it.
  useEdit.setState({ meshId: some ? finalId(object!.mesh_id) : null, versionId: some ? finalId(object!.version_id) : null, selection: some });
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

/**
 * The surface where the step shows it. Tools work on that, so that the lengths they take and
 * report are millimeters in the world, also for a structure that was scaled by hand.
 */
export const inWorld = (data: MeshData, transform: Matrix4Elements): MeshData => (isIdentity(transform) ? data : transformMesh(data, transform));

/**
 * After an edit was stored: what is marked on the surface it was made from belongs to the new one,
 * or to nothing when the elements are others now (`keep` false). What the user marked meanwhile on
 * another structure stays, and so does everything when the step that is shown does not show the edit.
 */
export function followSelection(read: Shown, versionId: string, keep: boolean): void {
  const marked = useEdit.getState();
  const now = stageObjectOf(read.mesh_id);
  if (!marked.selection || !now || now.version_id !== finalId(versionId)) return;
  if (marked.meshId === now.mesh_id && marked.versionId === finalId(read.version_id)) setSelection(keep ? now : null, marked.selection);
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
  /** Other structures the surface was made from, as the tool read them in the step */
  read?: readonly Shown[];
  /** Ids of those that are in it now */
  joins?: readonly string[];
  /** They share space, which the surface has only once */
  overlapping?: boolean;
}
/**
 * Stores an edited surface in the step the edit was started in: as an edit of the reconstruction
 * while the structure is still untouched by surgery, as a simulated change after that. Refuses
 * when that step no longer shows what the tool read. Returns what was written, which is where
 * the next edit starts.
 */
export async function commitEdit(id: string, mesh: MeshData, label: string, { type = 'edit', keepSelection = false, simulated = false, start, placed, read = [], joins, overlapping }: EditOptions = {}): Promise<EditStart> {
  const shown = stageObjectOf(id);
  if (!start && !shown) throw new Error('The structure is no longer in this step.');
  const from = start ?? { stageId: currentStage().id, versionId: shown!.version_id, transform: shown!.transform };
  const { stage, object } = startedOn(id, from);
  const { mesh_id: meshId } = object;
  const matrix = placed ?? object.transform;
  const world = isIdentity(matrix) ? mesh : transformMesh(mesh, matrix);
  const corrected = !simulated && canCorrect(object) ? await commitCorrection(meshId, world, label, () => stillShown(startedOn(id, from).stage, read)) : null;
  let after: EditStart;
  if (corrected) {
    after = { ...from, versionId: corrected };
    // A correction holds in every step with the reconstruction, so possibly in the one that is shown as well.
    if (stageObjectOf(meshId)?.version_id !== finalId(corrected)) sayWhere(stage, stage.id);
  } else {
    const written = (await commit(type, { label, params: { mesh_id: meshId }, changes: [{ meshId, mesh: world, joins, overlapping }] }, stage.id, [object, ...read]))!;
    const { version_id: versionId, transform } = objectIn(written, meshId)!;
    after = { stageId: written.id, versionId, transform };
  }
  followSelection(object, after.versionId, keepSelection);
  return after;
}
