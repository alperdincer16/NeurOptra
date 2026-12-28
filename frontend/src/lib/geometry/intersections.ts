/** Intersections between surfaces, and inside or outside of closed ones. */
import { visitBox, visitOverlaps, visitSegment, type TriangleTree } from './bvh';
import { ENTERS, LEAVES, MISSES, segmentCrossing, trianglesIntersect } from './predicates';
import { isDegenerate, resolutionOf } from './triangles';
import { mergeEqualVertices } from './weld';

/**
 * Counts the pairs of triangles that intersect although they have no corner in common. Corners
 * at the same position count as common, and degenerate triangles are left out. `report`
 * receives the triangle numbers of each pair.
 */
export function countSelfIntersections(tree: TriangleTree, report?: (a: number, b: number) => void): number {
  const { corners, order, mesh } = tree;
  const { indices, positions } = mesh;
  const { remap } = mergeEqualVertices(positions);
  const resolution = resolutionOf(positions);
  const boxes = new Float32Array(6 * tree.triangleCount);
  const point = new Uint32Array(3 * tree.triangleCount);
  for (let i = 0; i < tree.triangleCount; i++) {
    const c = 9 * i;
    if (isDegenerate(corners, c, corners, c + 3, corners, c + 6, resolution)) {
      boxes[6 * i] = NaN; // overlaps nothing
      continue;
    }
    for (let axis = 0; axis < 3; axis++) {
      const p = corners[c + axis];
      const q = corners[c + 3 + axis];
      const r = corners[c + 6 + axis];
      boxes[6 * i + axis] = p < q ? (p < r ? p : r) : q < r ? q : r;
      boxes[6 * i + 3 + axis] = p > q ? (p > r ? p : r) : q > r ? q : r;
      point[3 * i + axis] = remap[indices[3 * order[i] + axis]];
    }
  }
  let count = 0;
  visitOverlaps(tree, tree, (i, j) => {
    const p = 6 * i;
    const q = 6 * j;
    if (
      !(boxes[p] <= boxes[q + 3] && boxes[p + 3] >= boxes[q] &&
        boxes[p + 1] <= boxes[q + 4] && boxes[p + 4] >= boxes[q + 1] &&
        boxes[p + 2] <= boxes[q + 5] && boxes[p + 5] >= boxes[q + 2])
    ) return;
    const a = point[3 * i];
    const b = point[3 * i + 1];
    const c = point[3 * i + 2];
    for (let k = 3 * j; k < 3 * j + 3; k++) if (point[k] === a || point[k] === b || point[k] === c) return;
    if (!trianglesIntersect(corners, 9 * i, corners, 9 * j)) return;
    count++;
    report?.(order[i], order[j]);
  });
  return count;
}

/**
 * The same for a part of the triangles only, given by their positions in the leaf order of the
 * tree: reports every other triangle that one of them intersects.
 */
export function visitIntersections(tree: TriangleTree, triangles: Uint32Array, report: (a: number, b: number) => void): void {
  const { corners, order } = tree;
  const resolution = resolutionOf(tree.mesh.positions);
  const isFlat = (i: number): boolean => isDegenerate(corners, 9 * i, corners, 9 * i + 3, corners, 9 * i + 6, resolution);
  const haveCommonCorner = (i: number, j: number): boolean => {
    for (let p = 9 * i; p < 9 * i + 9; p += 3) {
      for (let q = 9 * j; q < 9 * j + 9; q += 3) {
        if (corners[p] === corners[q] && corners[p + 1] === corners[q + 1] && corners[p + 2] === corners[q + 2]) return true;
      }
    }
    return false;
  };
  for (const i of triangles) {
    if (isFlat(i)) continue;
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = corners.subarray(9 * i, 9 * i + 9);
    visitBox(tree, Math.min(ax, bx, cx), Math.min(ay, by, cy), Math.min(az, bz, cz), Math.max(ax, bx, cx), Math.max(ay, by, cy), Math.max(az, bz, cz), (j) => {
      if (!haveCommonCorner(i, j) && !isFlat(j) && trianglesIntersect(corners, 9 * i, corners, 9 * j)) report(order[i], order[j]);
    });
  }
}

/** Directions without any symmetry, tried in turn when a ray grazes an edge */
const RAYS = [
  [0.5257, 0.1493, 0.8375],
  [-0.3181, 0.8894, 0.3283],
  [0.7421, -0.5719, -0.3497],
  [-0.6173, -0.4369, 0.6542],
  [0.2137, 0.6911, -0.6904],
  [-0.8839, 0.2719, -0.3803],
] as const;

/**
 * How often a closed surface winds around a point: 1 inside, 0 outside, 2 where two solids of
 * the same mesh overlap, negative inside surfaces that are inside out. The point is rounded to
 * single precision. Points exactly on the surface give an arbitrary neighboring value.
 */
export function windingNumber(tree: TriangleTree, x: number, y: number, z: number): number {
  const { bounds, corners } = tree;
  if (tree.triangleCount === 0) return 0;
  const px = Math.fround(x);
  const py = Math.fround(y);
  const pz = Math.fround(z);
  if (px < bounds[0] || py < bounds[1] || pz < bounds[2] || px > bounds[3] || py > bounds[4] || pz > bounds[5]) return 0;
  const length = 2 * Math.hypot(bounds[3] - bounds[0], bounds[4] - bounds[1], bounds[5] - bounds[2]) + 1;
  let winding = 0;
  for (const [dx, dy, dz] of RAYS) {
    winding = 0;
    let clean = true;
    const qx = Math.fround(px + length * dx);
    const qy = Math.fround(py + length * dy);
    const qz = Math.fround(pz + length * dz);
    visitSegment(tree, px, py, pz, qx, qy, qz, (i) => {
      if (!clean) return;
      const crossing = segmentCrossing(corners, 9 * i, px, py, pz, qx, qy, qz);
      if (crossing === LEAVES) winding++;
      else if (crossing === ENTERS) winding--;
      else if (crossing !== MISSES) clean = false;
    });
    if (clean) return winding;
  }
  return winding;
}
