/** Planned paths, such as a biopsy trajectory, in relation to surfaces. */
import { requireClosed } from './audit';
import { NearestPoint, nearestOnTriangle, treeOf, visitSegment, type TriangleTree } from './bvh';
import { GeometryError, type ClosestPair } from './contract';
import type { MeshData, Vec3 } from './mesh';
import { isInside } from './overlap';
import { IN_PLANE, MISSES, segmentCrossing } from './predicates';
import { planeParameter, segmentDistance } from './segments';
import { assertMesh, assertNotEmpty, assertPoint } from './validate';

function assertPath(path: Vec3[]): void {
  if (path.length === 0) throw new GeometryError('invalid_input', 'The path has no points.');
  for (const point of path) assertPoint(point, 'A point of the path');
}

/** Long steps of a path are searched in pieces, whose boxes fit more tightly */
const PIECE_MM = 8;

/**
 * Closest approach of a polyline to a surface, 0 where it passes through. Of several equally
 * close places the first one along the path is reported. `pointA` lies on the path.
 */
export function pathClearance(path: Vec3[], mesh: MeshData): ClosestPair & { alongMm: number } {
  assertPath(path);
  assertMesh(mesh);
  assertNotEmpty(mesh, 'This surface');
  const tree = treeOf(mesh);
  const { corners } = tree;
  const nearest = new NearestPoint();
  const piece = new Float64Array(6);
  const points = new Float64Array(6);
  const best = { squared: Infinity, along: 0, a: [0, 0, 0] as Vec3, b: [0, 0, 0] as Vec3 };
  const offer = (squared: number, along: number, a: ArrayLike<number>, i: number, x: number, y: number, z: number): void => {
    if (!(squared < best.squared)) return;
    best.squared = squared;
    best.along = along;
    best.a = [a[i], a[i + 1], a[i + 2]];
    best.b = [x, y, z];
  };

  let start = 0;
  tree.nearest(path[0][0], path[0][1], path[0][2], nearest);
  offer(nearest.squaredDistance, 0, path[0], 0, nearest.x, nearest.y, nearest.z);
  for (let i = 1; i < path.length && best.squared > 0; i++) {
    const [p, q] = [path[i - 1], path[i]];
    const length = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
    const pieces = Math.min(10_000, Math.max(1, Math.ceil(length / PIECE_MM)));
    for (let k = 0; k < pieces && best.squared > 0; k++) {
      for (let axis = 0; axis < 3; axis++) {
        piece[axis] = p[axis] + (k / pieces) * (q[axis] - p[axis]);
        piece[3 + axis] = k + 1 === pieces ? q[axis] : p[axis] + ((k + 1) / pieces) * (q[axis] - p[axis]);
      }
      const alongPiece = start + (k / pieces) * length;
      searchPiece(tree, piece, best, (j) => {
        const t = 9 * j;
        const at = segmentThroughTriangle(corners, t, piece);
        if (at >= 0) {
          for (let axis = 0; axis < 3; axis++) points[axis] = piece[axis] + at * (piece[3 + axis] - piece[axis]);
          const along = alongPiece + (at * length) / pieces;
          if (best.squared > 0 || along < best.along) {
            best.squared = Infinity;
            offer(0, along, points, 0, points[0], points[1], points[2]);
          }
          return;
        }
        nearest.triangle = -1;
        nearest.squaredDistance = best.squared;
        nearestOnTriangle(
          piece[3], piece[4], piece[5],
          corners[t], corners[t + 1], corners[t + 2],
          corners[t + 3], corners[t + 4], corners[t + 5],
          corners[t + 6], corners[t + 7], corners[t + 8],
          0, nearest,
        );
        if (nearest.triangle >= 0) offer(nearest.squaredDistance, alongPiece + length / pieces, piece, 3, nearest.x, nearest.y, nearest.z);
        for (let e = 0; e < 9; e += 3) {
          const squared = segmentDistance(piece, 0, 3, corners, t + e, t + ((e + 3) % 9), points);
          if (squared < best.squared) {
            const along = Math.hypot(points[0] - piece[0], points[1] - piece[1], points[2] - piece[2]);
            offer(squared, alongPiece + along, points, 0, points[3], points[4], points[5]);
          }
        }
      });
    }
    start += length;
  }
  return { distanceMm: Math.sqrt(best.squared), pointA: best.a, pointB: best.b, alongMm: best.along };
}

/** Visits the triangles that may lie closer to a piece of the path than the best distance so far */
function searchPiece(tree: TriangleTree, piece: Float64Array, best: { squared: number }, visit: (position: number) => void): void {
  const box = new Float64Array(6);
  for (let axis = 0; axis < 3; axis++) {
    box[axis] = Math.min(piece[axis], piece[3 + axis]);
    box[3 + axis] = Math.max(piece[axis], piece[3 + axis]);
  }
  const { bounds, firstLeaf } = tree;
  const gap = (node: number): number => {
    let squared = 0;
    for (let axis = 0; axis < 3; axis++) {
      const d = Math.max(0, bounds[6 * node + axis] - box[3 + axis], box[axis] - bounds[6 * node + 3 + axis]);
      squared += d * d;
    }
    return squared;
  };
  const pending = [0];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (gap(node) > best.squared) continue;
    if (node >= firstLeaf) {
      const end = tree.leafStart(node - firstLeaf + 1);
      for (let i = tree.leafStart(node - firstLeaf); i < end; i++) visit(i);
      continue;
    }
    const left = 2 * node + 1;
    if (gap(left) <= gap(left + 1)) pending.push(left + 1, left);
    else pending.push(left, left + 1);
  }
}

/** Where a piece of a path passes through a triangle (0..1), or -1 */
function segmentThroughTriangle(corners: Float32Array, t: number, piece: Float64Array): number {
  const [px, py, pz, qx, qy, qz] = piece;
  const kind = segmentCrossing(
    corners, t,
    Math.fround(px), Math.fround(py), Math.fround(pz),
    Math.fround(qx), Math.fround(qy), Math.fround(qz),
  );
  if (kind === MISSES || kind === IN_PLANE) return -1;
  return planeParameter(corners, t, px, py, pz, qx, qy, qz);
}

/** Stretches of a path inside a closed surface, joined where one step of the path continues in the next */
export function pathInside(path: Vec3[], mesh: MeshData): { fromMm: number; toMm: number }[] {
  assertPath(path);
  assertMesh(mesh);
  assertNotEmpty(mesh, 'This object');
  const closed = requireClosed(mesh, 'This object');
  const tree = treeOf(closed);
  const { corners } = tree;
  const stretches: { fromMm: number; toMm: number }[] = [];
  let start = 0;
  for (let i = 1; i < path.length; i++) {
    const [px, py, pz] = path[i - 1].map(Math.fround);
    const [qx, qy, qz] = path[i].map(Math.fround);
    const length = Math.hypot(...path[i].map((value, axis) => value - path[i - 1][axis]));
    if (!(length > 0)) continue;
    const crossings = [0, 1];
    visitSegment(tree, px, py, pz, qx, qy, qz, (j) => {
      const kind = segmentCrossing(corners, 9 * j, px, py, pz, qx, qy, qz);
      if (kind !== MISSES && kind !== IN_PLANE) crossings.push(planeParameter(corners, 9 * j, px, py, pz, qx, qy, qz));
    });
    crossings.sort((a, b) => a - b);
    for (let k = 1; k < crossings.length; k++) {
      const [from, to] = [crossings[k - 1], crossings[k]];
      if ((to - from) * length < 1e-6) continue; // the same crossing, reported by neighboring triangles
      const middle = (from + to) / 2;
      if (!isInside(closed, px + middle * (qx - px), py + middle * (qy - py), pz + middle * (qz - pz))) continue;
      const last = stretches[stretches.length - 1];
      const fromMm = start + from * length;
      if (last && fromMm - last.toMm < 1e-5) last.toMm = start + to * length;
      else stretches.push({ fromMm, toMm: start + to * length });
    }
    start += length;
  }
  return stretches;
}
