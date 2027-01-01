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
import { commitEdit, inWorld } from './edit';
import { busy, commit } from './operations';
import { currentStage, onFinalIds, stageObjectOf } from './plan';
import { remapIds } from './ids';
import { stands, startedOn, type EditStart } from './target';
import { options, setOptions } from './tool-options';

/** Both parts are in the coordinates the structure had in the step it was cut in; their volumes are those in the world. */
export interface PendingCut { meshId: string; start: EditStart; a: MeshData; b: MeshData; volumes: [number | null, number | null] }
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

/** Shows what a cut leads to. `start`: where the structure was read that the parts were made from. */
export async function previewCut(meshId: string, parts: { a: MeshData; b: MeshData }, start: EditStart): Promise<void> {
  if (!parts.a.indices.length || !parts.b.indices.length) return void toast.info('The cut does not divide the structure.');
  const { background } = session();
  // What overlapping parts of the surface share counts once in the volume.
  const [ma, mb] = (await Promise.all([parts.a, parts.b].map((part) => background.measure(inWorld(part, start.transform)))))
    .map(({ volumeMm3, overlapMm3, areaMm2 }) => ({ volumeMm3: volumeMm3 === null ? null : volumeMm3 - overlapMm3, areaMm2 }));
  // The parts are shown in place of the structure, and applied to it: that has to be what was cut.
  startedOn(meshId, start);
  if (currentStage().id !== start.stageId) throw new Error('Another step was chosen while the cut was prepared. Try again.');
  useCut.setState({ pending: { meshId, start, ...parts, volumes: [ma.volumeMm3, mb.volumeMm3] }, shape: null });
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
  const { transform } = pending.start;
  setGhost('solids', 'cut-keep', ghost(kept, transform, object.color, 1));
  setGhost(result === 'remove' ? 'glass' : 'solids', 'cut-other', ghost(other, transform, result === 'remove' ? '#e05252' : '#56c4db', result === 'remove' ? 0.35 : 1));
  setGhost(result === 'remove' ? 'solids' : 'glass', 'cut-other', null);
}
export function cancelCut(): void {
  if (!useCut.getState().pending && !useCut.getState().shape) return;
  useCut.setState({ pending: null, shape: null });
  clearLive();
}

/** Applies the cut in the step it was previewed in, as long as that step still shows what was cut. */
export async function applyCut(): Promise<void> {
  const { pending } = useCut.getState();
  const mesh = pending && findMesh(pending.meshId);
  if (!pending || !mesh) return;
  const { meshId, start } = pending;
  const { result, keep } = options().cut;
  const kept = keep === 'a' ? pending.a : pending.b;
  const other = keep === 'a' ? pending.b : pending.a;
  await busy('Cutting', async () => {
    try {
      const { object } = startedOn(meshId, start);
      if (result === 'remove') await commitEdit(meshId, kept, `Cut ${mesh.name}`, { type: 'cut', start });
      else {
        await commit('separate', {
          label: `Divide ${mesh.name}`, params: { mesh_id: meshId }, changes: [{ meshId, mesh: inWorld(kept, start.transform) }],
          created: [{ name: `${mesh.name} (part)`, structure: mesh.structure, group: mesh.group, color: object.color, opacity: object.opacity, parentMeshId: mesh.id, partOf: mesh.id, label: 'Divided', mesh: inWorld(other, start.transform) }],
        }, start.stageId, [object]);
      }
      cancelCut();
    } catch (error) {
      // Without the structure as it was cut there is nothing left to preview. After any other failure it can be tried again.
      if (!stands(meshId, start)) cancelCut();
      throw error;
    }
  });
}
