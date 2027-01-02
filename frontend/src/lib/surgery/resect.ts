/** Removing a lesion from within, leaving a rim. */
import { NearestPoint, TriangleTree } from '@/lib/geometry/bvh';
import { GeometryError } from '@/lib/geometry/contract';
import { insideOf } from '@/lib/geometry/cut-out';
import { windingNumber } from '@/lib/geometry/intersections';
import { fromManifold, volumeOf, withManifold } from '@/lib/geometry/manifold';
import { boundsOf, type MeshData, type Vec3 } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { SurfaceSides } from '@/lib/geometry/sides';
import { partsOf } from '@/lib/geometry/walls';
import { along, centroid, cross, lerp, norm, scale, sub } from '@/lib/vec';

/** The walls of two parts that were cut from each other lie closer together than this. */
const TOUCH_MM = 0.05;
/** So do those of two parts that were built from masks side by side: 0.2 mm where the voxels have 1 mm. No image shows a gap this narrow. */
const GAP_MM = 0.5;
/**
 * The outer border of a structure together with parts that were taken out of it before. Each part
 * shares a wall with what is left; those walls are no border. Parts that overlap have walls within
 * each other, and `complete` tells of them without gaps. A part that lies somewhere else by now,
 * because the structure was moved since, is left out. `apart` names it, and also one that
 * still touches the structure but reaches into it, which nothing does that was taken out there.
 */
function borderOf(mesh: MeshData, taken: MeshData[], complete: TriangleTree[]): { border: MeshData; apart: number[]; /** Which of them the border is made of, the structure first */ parts: number[] } {
  const near = new NearestPoint();
  const solids = [mesh, ...taken].map((solid) => {
    const tree = new TriangleTree(solid);
    return { solid, tree, sides: new SurfaceSides(tree) };
  });
  type Solid = (typeof solids)[number];
  /** The faces of a solid: how large each is, and the points right before it and behind it */
  const faces = ({ solid: { positions: p, indices: t } }: Solid) => Array.from({ length: t.length / 3 }, (_, f) => {
    const [a, b, c] = [0, 1, 2].map((k): Vec3 => { const i = t[f * 3 + k] * 3; return [p[i], p[i + 1], p[i + 2]]; });
    const normal = cross(sub(b, a), sub(c, a));
    const size = norm(normal);
    const at = (mm: number) => (size > 1e-9 ? along(centroid([a, b, c]), scale(normal, 1 / size), mm) : null);
    return { f, size, before: at(TOUCH_MM), behind: at(-TOUCH_MM) };
  });
  const lies = (within: Solid, [x, y, z]: Vec3, closeTo = Infinity): boolean =>
    within.tree.nearest(x, y, z, near, closeTo).triangle >= 0 && within.sides.isBehind(near, x, y, z);
  const apart: number[] = [];
  // Most of a large part has no neighbor where little of the structure is left, and the other way around.
  const left = faces(solids[0]).reduce((sum, { size }) => sum + size, 0);
  const touching = solids.filter((one, i) => {
    if (!i) return true;
    let [shared, within, all] = [0, 0, 0];
    for (const { size, before, behind } of faces(one)) {
      all += size;
      if (before && solids.some((other) => other !== one && lies(other, before, TOUCH_MM * 2))) shared += size;
      if (behind && lies(solids[0], behind)) within += size;
    }
    const smaller = Math.min(all, left);
    if (shared <= smaller * 0.1 || within > smaller * 0.01) apart.push(i - 1);
    return shared > smaller * 0.1;
  });
  const isCovered = (at: Vec3): boolean => touching.some((other) => lies(other, at) || (other !== solids[0] && windingNumber(complete[solids.indexOf(other)], ...at) > 0));
  const border = mergeMeshes(touching.map((one) => ({
    positions: one.solid.positions,
    indices: Uint32Array.from(faces(one).flatMap(({ f, before }) => (before && !isCovered(before) ? [...one.solid.indices.subarray(f * 3, f * 3 + 3)] : []))),
  })));
  return { border, apart, parts: touching.map((one) => solids.indexOf(one)) };
}

/**
 * The surface without the walls that parts have where they touch, as the core and the rim of a tumor do: the structure
 * goes on behind them. The same goes for walls of a cleft that is as narrow. A triangle that is covered only in part stays.
 */
function outside(mesh: MeshData): MeshData {
  if (partsOf(mesh).count < 2) return mesh;
  const { positions: p, indices: t } = mesh;
  const tree = new TriangleTree(mesh);
  const faces: number[] = [];
  for (let f = 0; f < t.length; f += 3) {
    const corners = [0, 1, 2].map((k): Vec3 => { const i = t[f + k] * 3; return [p[i], p[i + 1], p[i + 2]]; });
    const normal = cross(sub(corners[1], corners[0]), sub(corners[2], corners[0]));
    const middle = centroid(corners);
    const isInside = (at: Vec3): boolean => windingNumber(tree, ...along(at, scale(normal, 1 / Math.max(norm(normal), 1e-9)), GAP_MM)) > 0;
    if (!isInside(middle) || !corners.every((corner) => isInside(lerp(middle, corner, 0.9)))) faces.push(t[f], t[f + 1], t[f + 2]);
  }
  return faces.length === t.length ? mesh : { positions: p, indices: Uint32Array.from(faces) };
}

/**
 * Hollows a closed structure so that a rim of the given thickness remains. The inner surface is
 * where the exact distance to the outer one equals the rim, sampled at `gridMm`. What was `taken`
 * out before belongs to the structure for that: its walls are not the outer surface. `apart` names
 * what of it does not fit the structure any more.
 */
export async function debulk(mesh: MeshData, rimMm: number, taken: MeshData[] = [], gridMm?: number): Promise<{ mesh: MeshData; removedMm3: number; core: MeshData; apart: number[] }> {
  const complete = [await withManifold(({ space }) => fromManifold(space(mesh))), ...taken];
  // The walls of parts that reach into others are not the outside of the structure
  const walls = complete.map(outside);
  const trees = complete.map((part) => new TriangleTree(part));
  const { border, apart, parts } = taken.length ? borderOf(walls[0], walls.slice(1), trees) : { border: walls[0], apart: [], parts: [0] };
  const { min, max } = boundsOf(border);
  const size = Math.cbrt(Math.max(1, (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2])));
  const step = Math.max(0.4, gridMm ?? size / 45);
  const tree = new TriangleTree(border);
  const sides = new SurfaceSides(tree);
  const near = new NearestPoint();
  const beside = new NearestPoint();
  // A border without some of its walls is open there, and its nearest point does not tell the side. The whole surfaces do, and between two walls that were left out the structure goes on.
  const solids = parts.some((i) => walls[i] !== complete[i]) ? parts.map((i) => trees[i]) : null;
  const isInside = (x: number, y: number, z: number): boolean =>
    solids ? solids.some((solid) => windingNumber(solid, x, y, z) > 0 || solid.nearest(x, y, z, beside, GAP_MM / 2).triangle >= 0) : sides.isBehind(near, x, y, z);
  let hint = -1;
  const depth = ([x, y, z]: [number, number, number]): number => {
    tree.nearest(x, y, z, near, Infinity, hint);
    hint = near.triangle;
    const d = Math.sqrt(near.squaredDistance);
    return isInside(x, y, z) ? d : -d;
  };
  return withManifold((scope) => {
    const { wasm, body, apply, meshOf, keep } = scope;
    const target = body(mesh);
    const core = keep(wasm.Manifold.levelSet(depth, { min, max }, step, rimMm));
    if (core.isEmpty()) throw new GeometryError('empty_result', `The structure is nowhere thicker than ${(rimMm * 2).toFixed(0)} mm, so no core can be removed. Choose a thinner rim.`);
    const [gone, rest] = apply([target], (solid) => solid.split(core));
    const removed = insideOf(scope, gone.inside, target.inside, core);
    const removedMm3 = volumeOf(removed);
    if (removedMm3 < 1) throw new GeometryError('empty_result', `What is left lies in a rim of ${rimMm} mm, so nothing was removed. Choose a thinner rim.`);
    return { mesh: meshOf(rest), removedMm3, core: fromManifold(taken.length || removed !== gone.inside ? removed : core), apart };
  });
}
