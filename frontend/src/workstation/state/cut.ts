/** A cut that is previewed before it is applied: both parts are computed, the user decides what stays. */
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { Matrix4Elements } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { solidMaterial } from '../engine/scene-renderer';
import { shadedGeometry } from '../engine/shapes';
import { clearLive, setGhost, setLive } from '../engine/live';
import * as THREE from 'three';
import { session } from '../session';
import { findMesh } from './case';
import { commitEdit } from './edit';
import { busy, commit } from './operations';
import { onFinalIds, stageObjectOf } from './plan';
import { remapIds } from './plan-data';
import { options, setOptions } from './tool-options';
import { transformMesh } from '@/lib/geometry/mesh';

export interface PendingCut { meshId: string; versionId: string; a: MeshData; b: MeshData; volumes: [number | null, number | null] }
interface CutState {
  pending: PendingCut | null;
  /** Unit shape placed in the world, for cuts with a box, sphere or cylinder */
  shape: { meshId: string; matrix: Matrix4Elements } | null;
}
export const useCut = create<CutState>(() => ({ pending: null, shape: null }));
onFinalIds((map) => useCut.setState((s) => remapIds({ pending: s.pending, shape: s.shape }, map)));

const ghost = (mesh: MeshData, matrix: number[], color: string, opacity: number): THREE.Object3D => {
  const object = new THREE.Mesh(shadedGeometry(mesh), solidMaterial(color, { opacity, material: 'matte' }));
  object.matrixAutoUpdate = false;
  object.matrix.fromArray(matrix);
  object.frustumCulled = false;
  return object;
};

export async function previewCut(meshId: string, parts: { a: MeshData; b: MeshData }): Promise<void> {
  const object = stageObjectOf(meshId);
  if (!object) return;
  if (!parts.a.indices.length || !parts.b.indices.length) return void toast.info('The cut does not divide the structure.');
  const { background } = session();
  const [ma, mb] = await Promise.all([background.measure(parts.a), background.measure(parts.b)]);
  useCut.setState({ pending: { meshId, versionId: object.version_id, ...parts, volumes: [ma.volumeMm3, mb.volumeMm3] }, shape: null });
  // The larger part stays unless the user swaps them; a drawn shape always marks what is cut out.
  const larger = (ma.volumeMm3 ?? ma.areaMm2) >= (mb.volumeMm3 ?? mb.areaMm2) ? 'a' : 'b';
  setOptions('cut', { keep: options().cut.method === 'plane' ? larger : 'a' });
  showCut();
}
/** The part that stays in its own color, the part that goes in red. */
export function showCut(): void {
  const { pending } = useCut.getState();
  const object = pending && stageObjectOf(pending.meshId);
  if (!pending || !object) return;
  const { result, keep } = options().cut;
  const kept = keep === 'a' ? pending.a : pending.b;
  const other = keep === 'a' ? pending.b : pending.a;
  setLive(pending.meshId, { opacity: 0 });
  setGhost('solids', 'cut-keep', ghost(kept, object.transform, object.color, 1));
  setGhost(result === 'remove' ? 'glass' : 'solids', 'cut-other', ghost(other, object.transform, result === 'remove' ? '#e05252' : '#56c4db', result === 'remove' ? 0.35 : 1));
  setGhost(result === 'remove' ? 'solids' : 'glass', 'cut-other', null);
}
export function cancelCut(): void {
  if (!useCut.getState().pending && !useCut.getState().shape) return;
  useCut.setState({ pending: null, shape: null });
  clearLive();
}

export async function applyCut(): Promise<void> {
  const { pending } = useCut.getState();
  const object = pending && stageObjectOf(pending.meshId);
  const mesh = pending && findMesh(pending.meshId);
  if (!pending || !object || !mesh) return;
  if (object.version_id !== pending.versionId) return cancelCut();
  const { result, keep } = options().cut;
  const kept = keep === 'a' ? pending.a : pending.b;
  const other = keep === 'a' ? pending.b : pending.a;
  await busy('Cutting', async () => {
    if (result === 'remove') await commitEdit(pending.meshId, kept, `Cut ${mesh.name}`, { type: 'cut' });
    else {
      const world = (m: MeshData) => transformMesh(m, object.transform);
      await commit('separate', {
        label: `Divide ${mesh.name}`, params: { mesh_id: pending.meshId }, changes: [{ meshId: pending.meshId, mesh: world(kept) }],
        created: [{ name: `${mesh.name} (part)`, structure: mesh.structure, group: mesh.group, color: object.color, opacity: object.opacity, parentMeshId: mesh.id, label: 'Divided', mesh: world(other) }],
      });
    }
    useCut.setState({ pending: null, shape: null });
    clearLive();
  });
}
