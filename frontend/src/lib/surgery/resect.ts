/** Removing a lesion from within, leaving a rim. */
import { NearestPoint, TriangleTree } from '@/lib/geometry/bvh';
import { GeometryError } from '@/lib/geometry/contract';
import { fromManifold, withManifold } from '@/lib/geometry/manifold';
import { boundsOf, type MeshData, type Vec3 } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { SurfaceSides } from '@/lib/geometry/sides';
import { along, centroid, cross, norm, scale, sub } from '@/lib/vec';

/** The walls of two parts that were cut from each other lie closer together than this. */
const TOUCH_MM = 0.05;
/**
 * The outer border of a structure together with parts that were taken out of it before. Each part
 * shares a wall with what is left; those walls are no border. A part that lies somewhere else by
 * now, because the structure was moved since, is left out.
 */
function borderOf(mesh: MeshData, taken: MeshData[]): MeshData {
  const near = new NearestPoint();
  const solids = [mesh, ...taken].map((solid) => {
    const tree = new TriangleTree(solid);
    return { solid, tree, sides: new SurfaceSides(tree) };
  });
  type Solid = (typeof solids)[number];
  /** The faces of a solid: how large each is, and the point right before it */
  const faces = ({ solid: { positions: p, indices: t } }: Solid) => Array.from({ length: t.length / 3 }, (_, f) => {
    const [a, b, c] = [0, 1, 2].map((k): Vec3 => { const i = t[f * 3 + k] * 3; return [p[i], p[i + 1], p[i + 2]]; });
    const normal = cross(sub(b, a), sub(c, a));
    const size = norm(normal);
    return { f, size, before: size > 1e-9 ? along(centroid([a, b, c]), scale(normal, 1 / size), TOUCH_MM) : null };
  });
  const lies = (within: Solid, [x, y, z]: Vec3, closeTo = Infinity): boolean =>
    within.tree.nearest(x, y, z, near, closeTo).triangle >= 0 && within.sides.isBehind(near, x, y, z);
  const touching = solids.filter((one, i) => {
    if (!i) return true;
    let [shared, all] = [0, 0];
    for (const { size, before } of faces(one)) {
      all += size;
      if (before && solids.some((other) => other !== one && lies(other, before, TOUCH_MM * 2))) shared += size;
    }
    return shared > all * 0.1;
  });
  return mergeMeshes(touching.map((one) => ({
    positions: one.solid.positions,
    indices: Uint32Array.from(faces(one).flatMap(({ f, before }) => (before && !touching.some((other) => lies(other, before)) ? [...one.solid.indices.subarray(f * 3, f * 3 + 3)] : []))),
  })));
}

/**
 * Hollows a closed structure so that a rim of the given thickness remains. The inner surface is
 * where the exact distance to the outer one equals the rim, sampled at `gridMm`. What was `taken`
 * out before belongs to the structure for that: its walls are not the outer surface.
 */
export async function debulk(mesh: MeshData, rimMm: number, taken: MeshData[] = [], gridMm?: number): Promise<{ mesh: MeshData; removedMm3: number; core: MeshData }> {
  // The walls of parts that reach into others are not the outside of the structure
  const whole = await withManifold(({ solid }) => fromManifold(solid(mesh)));
  const border = taken.length ? borderOf(whole, taken) : whole;
  const { min, max } = boundsOf(border);
  const size = Math.cbrt(Math.max(1, (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2])));
  const step = Math.max(0.4, gridMm ?? size / 45);
  const tree = new TriangleTree(border);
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
    const removedMm3 = volumeIn(target, mesh) - volumeIn(rest, mesh);
    if (removedMm3 < 1) throw new GeometryError('empty_result', `What is left lies in a rim of ${rimMm} mm, so nothing was removed. Choose a thinner rim.`);
    return { mesh: fromManifold(rest), removedMm3, core: fromManifold(taken.length ? keep(target.intersect(core)) : core) };
  });
}
