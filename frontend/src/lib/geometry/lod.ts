/** Coarse index buffers for drawing while the camera moves. */
import { MeshoptSimplifier } from 'meshoptimizer';
import type { MeshData } from './mesh';

/**
 * Index buffer into the same vertices with about `targetTriangles` triangles. The shape error is
 * bounded only by the target; use it for drawing, never for measuring.
 */
export async function lodIndices(mesh: MeshData, targetTriangles: number): Promise<Uint32Array> {
  const { positions, indices } = mesh;
  const target = 3 * Math.max(1, Math.floor(targetTriangles));
  if (indices.length <= target) return indices.slice();
  await MeshoptSimplifier.ready;
  // The error limit is relative to the extent of the mesh; 1 lets the triangle count decide alone
  const [careful] = MeshoptSimplifier.simplify(indices, positions, 3, target, 1);
  if (careful.length <= 1.5 * target) return careful;
  // Meshes made of many small pieces cannot be reduced piece by piece: merge across gaps
  const [sloppy] = MeshoptSimplifier.simplifySloppy(indices, positions, 3, null, target, 1);
  return sloppy.length > 0 ? sloppy : careful;
}
