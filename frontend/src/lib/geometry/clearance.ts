/** The closest approach of two surfaces. */
import { NearestPoint, nearestOnTriangle, treeOf, type TriangleTree } from './bvh';
import type { ClosestPair } from './contract';
import type { MeshData, Vec3 } from './mesh';
import { IN_PLANE, MISSES, segmentCrossing, trianglesIntersect } from './predicates';
import { planeParameter, segmentDistance } from './segments';
import { assertMesh, assertNotEmpty } from './validate';

/**
 * Smallest distance between two surfaces, 0 when they touch or intersect. Only the surfaces
 * count: an object enclosed by another without touching it has a positive clearance.
 */
export function surfaceClearance(a: MeshData, b: MeshData): ClosestPair {
  assertMesh(a, 'The first object');
  assertMesh(b, 'The second object');
  assertNotEmpty(a, 'The first object');
  assertNotEmpty(b, 'The second object');
  const treeA = treeOf(a);
  const treeB = treeOf(b);
  const pair = new PairSearch();
  // Walking from an arbitrary start to the mutually nearest points gives a good first bound
  const nearest = new NearestPoint();
  let x = treeB.corners[0];
  let y = treeB.corners[1];
  let z = treeB.corners[2];
  for (let step = 0; step < 8; step++) {
    const [from, to] = step % 2 === 0 ? [treeB, treeA] : [treeA, treeB];
    to.nearest(x, y, z, nearest);
    pair.offer(nearest.squaredDistance, x, y, z, nearest.x, nearest.y, nearest.z, from === treeB);
    x = nearest.x;
    y = nearest.y;
    z = nearest.z;
  }
  // Depth first, nearer pairs of boxes first
  const pending = [0, 0];
  while (pending.length > 0 && pair.squared > 0) {
    const nodeB = pending.pop()!;
    const nodeA = pending.pop()!;
    if (boxGap(treeA.bounds, 6 * nodeA, treeB.bounds, 6 * nodeB) >= pair.squared) continue;
    const leafA = nodeA >= treeA.firstLeaf;
    const leafB = nodeB >= treeB.firstLeaf;
    if (leafA && leafB) {
      const endA = treeA.leafStart(nodeA - treeA.firstLeaf + 1);
      const endB = treeB.leafStart(nodeB - treeB.firstLeaf + 1);
      for (let i = treeA.leafStart(nodeA - treeA.firstLeaf); i < endA; i++) {
        for (let j = treeB.leafStart(nodeB - treeB.firstLeaf); j < endB; j++) {
          pair.triangles(treeA.corners, 9 * i, treeB.corners, 9 * j);
        }
      }
      continue;
    }
    const splitA = leafB || (!leafA && nodeSize(treeA, nodeA) >= nodeSize(treeB, nodeB));
    const firstA = splitA ? 2 * nodeA + 1 : nodeA;
    const secondA = splitA ? 2 * nodeA + 2 : nodeA;
    const firstB = splitA ? nodeB : 2 * nodeB + 1;
    const secondB = splitA ? nodeB : 2 * nodeB + 2;
    const gapFirst = boxGap(treeA.bounds, 6 * firstA, treeB.bounds, 6 * firstB);
    const gapSecond = boxGap(treeA.bounds, 6 * secondA, treeB.bounds, 6 * secondB);
    if (gapFirst <= gapSecond) pending.push(secondA, secondB, firstA, firstB);
    else pending.push(firstA, firstB, secondA, secondB);
  }
  return pair.result();
}

const nodeSize = ({ bounds }: TriangleTree, node: number): number =>
  bounds[6 * node + 3] - bounds[6 * node] + bounds[6 * node + 4] - bounds[6 * node + 1] + bounds[6 * node + 5] - bounds[6 * node + 2];

function boxGap(a: Float32Array, i: number, b: Float32Array, j: number): number {
  let squared = 0;
  for (let axis = 0; axis < 3; axis++) {
    const gap = Math.max(0, a[i + axis] - b[j + 3 + axis], b[j + axis] - a[i + 3 + axis]);
    squared += gap * gap;
  }
  return squared;
}

/** Keeps the closest pair of points found so far */
class PairSearch {
  squared = Infinity;
  private readonly a: Vec3 = [0, 0, 0];
  private readonly b: Vec3 = [0, 0, 0];
  private readonly nearest = new NearestPoint();
  private readonly segments = new Float64Array(6);

  offer(squared: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, swapped: boolean): boolean {
    if (!(squared < this.squared)) return false;
    this.squared = squared;
    const [first, second] = swapped ? [this.b, this.a] : [this.a, this.b];
    first[0] = ax;
    first[1] = ay;
    first[2] = az;
    second[0] = bx;
    second[1] = by;
    second[2] = bz;
    return true;
  }

  triangles(a: Float32Array, s: number, b: Float32Array, t: number): void {
    for (let k = 0; k < 9; k += 3) {
      this.pointTriangle(a, s + k, b, t, false);
      this.pointTriangle(b, t + k, a, s, true);
    }
    for (let i = 0; i < 9; i += 3) {
      for (let j = 0; j < 9; j += 3) {
        const p = this.segments;
        const squared = segmentDistance(a, s + i, s + ((i + 3) % 9), b, t + j, t + ((j + 3) % 9), p);
        if (squared < this.squared) this.offer(squared, p[0], p[1], p[2], p[3], p[4], p[5], false);
      }
    }
    if (this.squared > 0 && trianglesIntersect(a, s, b, t)) this.intersection(a, s, b, t);
  }

  /** Where an edge of one triangle passes through the other */
  private intersection(a: Float32Array, s: number, b: Float32Array, t: number): void {
    for (const [line, p, face, f] of [[a, s, b, t], [b, t, a, s]] as const) {
      for (let k = 0; k < 9; k += 3) {
        const u = p + k;
        const v = p + ((k + 3) % 9);
        const kind = segmentCrossing(face, f, line[u], line[u + 1], line[u + 2], line[v], line[v + 1], line[v + 2]);
        if (kind === MISSES || kind === IN_PLANE) continue;
        const at = planeParameter(face, f, line[u], line[u + 1], line[u + 2], line[v], line[v + 1], line[v + 2]);
        const x = line[u] + at * (line[v] - line[u]);
        const y = line[u + 1] + at * (line[v + 1] - line[u + 1]);
        const z = line[u + 2] + at * (line[v + 2] - line[u + 2]);
        this.offer(0, x, y, z, x, y, z, false);
        return;
      }
    }
  }

  private pointTriangle(points: Float32Array, p: number, corners: Float32Array, t: number, swapped: boolean): void {
    const { nearest } = this;
    nearest.triangle = -1;
    nearest.squaredDistance = this.squared;
    nearestOnTriangle(
      points[p], points[p + 1], points[p + 2],
      corners[t], corners[t + 1], corners[t + 2],
      corners[t + 3], corners[t + 4], corners[t + 5],
      corners[t + 6], corners[t + 7], corners[t + 8],
      0, nearest,
    );
    if (nearest.triangle < 0) return;
    this.offer(nearest.squaredDistance, points[p], points[p + 1], points[p + 2], nearest.x, nearest.y, nearest.z, swapped);
  }

  result(): ClosestPair {
    return { distanceMm: Math.sqrt(this.squared), pointA: [...this.a], pointB: [...this.b] };
  }
}
