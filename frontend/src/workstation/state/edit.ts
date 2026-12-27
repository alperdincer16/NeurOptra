/** Selection of vertices, edges and faces, and writing edited surfaces back into the plan. */
import * as THREE from 'three';
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { StageObject } from '@/lib/api/types';
import type { Selection, SelectionMode } from '@/lib/geometry/contract';
import { transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { selection as select } from '@/lib/geometry/selection';
import { topologyOf } from '@/lib/geometry/topology';
import { live } from '../engine/live';
import { flatMaterial } from '../engine/scene-renderer';
import { hasSession, session } from '../session';
import { redrawScenes } from '../views/panes';
import { findMesh, useCase } from './case';
import { canCorrect, commit, commitCorrection } from './operations';
import { onFinalIds, stageObjectOf, usePlan, withFinalIds } from './plan';
import { remapIds } from './plan-data';
import { options } from './tool-options';
import { useView, view } from './view';

interface EditState { meshId: string | null; versionId: string | null; selection: Selection | null }
export const useEdit = create<EditState>(() => ({ meshId: null, versionId: null, selection: null }));
onFinalIds((map) => useEdit.setState((s) => ({ meshId: remapIds(s.meshId, map), versionId: remapIds(s.versionId, map) })));

/** The selected structure if it may be edited; otherwise says why not. */
export function editable(quiet = false): { object: StageObject; data: MeshData } | null {
  const { selectedMesh } = view();
  const say = (text: string, description?: string) => {
    if (!quiet) toast.info(text, { description });
    return null;
  };
  if (useCase.getState().readOnly) return say('You can view this case but not change it.');
  const object = selectedMesh ? stageObjectOf(selectedMesh) : undefined;
  if (!object) return say('Select a structure first', 'Click it in 3D or in the list on the left.');
  if (object.locked) return say(`“${findMesh(object.mesh_id)?.name}” is locked`, 'Unlock it in the list on the left to change it.');
  const data = session().meshes.exact(object.version_id);
  if (!data) return say('The surface is still loading.');
  return { object, data };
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

interface EditOptions {
  type?: string;
  keepSelection?: boolean;
  /** Moves anatomy instead of correcting how it was reconstructed */
  simulated?: boolean;
}
/**
 * Stores an edited surface (in the object's own coordinates): as an edit of the reconstruction
 * while the structure is still untouched by surgery, as a simulated change after that.
 */
export async function commitEdit(id: string, mesh: MeshData, label: string, { type = 'edit', keepSelection = false, simulated = false }: EditOptions = {}): Promise<void> {
  const meshId = withFinalIds(id);
  const object = stageObjectOf(meshId);
  if (!object) return;
  const before = keepSelection ? useEdit.getState().selection : null;
  if (!simulated && canCorrect(object)) await commitCorrection(meshId, mesh, label);
  else await commit(type, { label, params: { mesh_id: meshId }, changes: [{ meshId, mesh: object.transform.every((v, i) => v === (i % 5 ? 0 : 1)) ? mesh : transformMesh(mesh, object.transform) }] });
  setSelection(before ? (stageObjectOf(meshId) ?? null) : null, before);
}
