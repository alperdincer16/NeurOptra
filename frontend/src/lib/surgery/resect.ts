/** Removing a lesion from within, leaving a rim. */
import { NearestPoint, TriangleTree } from '@/lib/geometry/bvh';
import { GeometryError } from '@/lib/geometry/contract';
import { fromManifold, withManifold } from '@/lib/geometry/manifold';
import { boundsOf, type MeshData } from '@/lib/geometry/mesh';
import { SurfaceSides } from '@/lib/geometry/sides';

/**
 * Hollows a closed structure so that a rim of the given thickness remains. The inner surface is
 * where the exact distance to the outer one equals the rim, sampled at `gridMm`.
 */
export async function debulk(mesh: MeshData, rimMm: number, gridMm?: number): Promise<{ mesh: MeshData; removedMm3: number; core: MeshData }> {
  const { min, max } = boundsOf(mesh);
  const size = Math.cbrt(Math.max(1, (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2])));
  const step = Math.max(0.4, gridMm ?? size / 45);
  // The walls of parts that reach into others are not the outside of the structure
  const tree = new TriangleTree(await withManifold(({ solid }) => fromManifold(solid(mesh))));
  const sides = new SurfaceSides(tree);
  const near = new NearestPoint();
  let hint = -1;
  const depth = ([x, y, z]: [number, number, number]): number => {
    tree.nearest(x, y, z, near, Infinity, hint);
    hint = near.triangle;
    const d = Math.sqrt(near.squaredDistance);
    return sides.isBehind(near, x, y, z) ? d : -d;
  };
  return withManifold(({ wasm, solid, keep, volumeIn }) => {
    const target = solid(mesh);
    const core = keep(wasm.Manifold.levelSet(depth, { min, max }, step, rimMm));
    if (core.isEmpty()) throw new GeometryError('empty_result', `The structure is nowhere thicker than ${(rimMm * 2).toFixed(0)} mm, so no core can be removed. Choose a thinner rim.`);
    const rest = keep(target.subtract(core));
    return { mesh: fromManifold(rest), removedMm3: volumeIn(target, mesh) - volumeIn(rest, mesh), core: fromManifold(core) };
  });
}
