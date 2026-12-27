/**
 * Independent, deliberately simple checks of meshes. Apart from the search tree in
 * `sampledDistance`, which has its own test, they share no code with the engine they verify.
 */
import { NearestPoint, TriangleTree } from '../bvh';
import type { MeshData, Vec3 } from '../mesh';
import { randomizer } from './shapes';

export interface Inspection {
  boundaryEdges: number;
  /** Edges with more than two triangles */
  crowdedEdges: number;
  misorientedEdges: number;
  /** Vertices whose triangles do not form a single fan */
  pinchedVertices: number;
  duplicateTriangles: number;
  /** Triangles that repeat a vertex or have no area at all */
  degenerateTriangles: number;
  unusedVertices: number;
  notFinite: number;
  volume: number;
  area: number;
  /** Euler characteristic V - E + F */
  euler: number;
}

export function inspect({ positions, indices }: MeshData): Inspection {
  const triangles = indices.length / 3;
  const vertices = positions.length / 3;
  const directed = new Map<number, number>();
  const count = new Map<number, number>();
  const aroundVertex: number[][] = Array.from({ length: vertices }, () => []);
  const keys = new Set<string>();
  const result: Inspection = {
    boundaryEdges: 0, crowdedEdges: 0, misorientedEdges: 0, pinchedVertices: 0, duplicateTriangles: 0,
    degenerateTriangles: 0, unusedVertices: 0, notFinite: 0, volume: 0, area: 0, euler: 0,
  };
  for (const value of positions) if (!Number.isFinite(value)) result.notFinite++;
  const point = (v: number): Vec3 => [positions[3 * v], positions[3 * v + 1], positions[3 * v + 2]];
  const origin: Vec3 = triangles > 0 ? point(indices[0]) : [0, 0, 0];
  for (let t = 0; t < triangles; t++) {
    const corners = [indices[3 * t], indices[3 * t + 1], indices[3 * t + 2]];
    const [p, q, r] = corners.map(point);
    const u = q.map((x, i) => x - p[i]);
    const v = r.map((x, i) => x - p[i]);
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const area = Math.hypot(...n) / 2;
    result.area += area;
    result.volume += ((p[0] - origin[0]) * n[0] + (p[1] - origin[1]) * n[1] + (p[2] - origin[2]) * n[2]) / 6;
    if (area === 0 || new Set(corners).size < 3) result.degenerateTriangles++;
    const key = [...corners].sort((a, b) => a - b).join();
    if (keys.has(key)) result.duplicateTriangles++;
    keys.add(key);
    for (let k = 0; k < 3; k++) {
      const a = corners[k];
      const b = corners[(k + 1) % 3];
      directed.set(a * vertices + b, (directed.get(a * vertices + b) ?? 0) + 1);
      const low = Math.min(a, b) * vertices + Math.max(a, b);
      count.set(low, (count.get(low) ?? 0) + 1);
      aroundVertex[a].push(t);
    }
  }
  for (const [key, uses] of count) {
    if (uses === 1) result.boundaryEdges++;
    else if (uses > 2) result.crowdedEdges++;
    else if (directed.get(key) === 2 || directed.get(key) === undefined) result.misorientedEdges++;
  }
  for (let v = 0; v < vertices; v++) {
    const around = aroundVertex[v];
    if (around.length === 0) {
      result.unusedVertices++;
      continue;
    }
    // grow the fan of the first triangle across shared edges
    const rest = new Set(around.slice(1));
    const queue = [around[0]];
    while (queue.length > 0) {
      const t = queue.pop()!;
      const others = [...indices.subarray(3 * t, 3 * t + 3)].filter((x) => x !== v);
      for (const s of rest) {
        if ([...indices.subarray(3 * s, 3 * s + 3)].some((x) => others.includes(x))) {
          rest.delete(s);
          queue.push(s);
        }
      }
    }
    if (rest.size > 0) result.pinchedVertices++;
  }
  result.euler = vertices - result.unusedVertices - count.size + triangles;
  return result;
}

/** Problems that make a mesh unusable as a solid, by name; empty for a clean closed manifold */
export function solidProblems(mesh: MeshData): string[] {
  const found = inspect(mesh);
  const names = [
    'boundaryEdges', 'crowdedEdges', 'misorientedEdges', 'pinchedVertices', 'duplicateTriangles',
    'degenerateTriangles', 'unusedVertices', 'notFinite',
  ] as const;
  const problems = names.filter((name) => found[name] > 0).map((name) => `${name}: ${found[name]}`);
  if (!(found.volume > 0)) problems.push(`volume: ${found.volume}`);
  if (mesh.indices.length === 0) problems.push('empty');
  return problems;
}

/** Distance from a point to the nearest triangle, by looking at every triangle */
export function bruteDistance(mesh: MeshData, p: ArrayLike<number>): number {
  let best = Infinity;
  for (let c = 0; c < mesh.indices.length; c += 3) {
    const corners = [0, 1, 2].map((k) => {
      const v = 3 * mesh.indices[c + k];
      return [mesh.positions[v], mesh.positions[v + 1], mesh.positions[v + 2]] as Vec3;
    });
    best = Math.min(best, pointTriangleDistance([p[0], p[1], p[2]], corners[0], corners[1], corners[2]));
  }
  return best;
}

/** Largest distance of the corners and of random points on the triangles of one surface from the other */
export function sampledDistance(from: MeshData, to: MeshData, perTriangle = 4): number {
  const tree = new TriangleTree(to);
  const nearest = new NearestPoint();
  const random = randomizer(from.indices.length);
  let largest = 0;
  const check = (x: number, y: number, z: number): void => {
    largest = Math.max(largest, tree.nearest(x, y, z, nearest, Infinity, nearest.triangle).squaredDistance);
  };
  const { positions: p, indices } = from;
  for (let c = 0; c < indices.length; c += 3) {
    const [i, j, k] = [3 * indices[c], 3 * indices[c + 1], 3 * indices[c + 2]];
    check(p[i], p[i + 1], p[i + 2]);
    for (let n = 0; n < perTriangle; n++) {
      let u = random();
      let v = random();
      if (u + v > 1) [u, v] = [1 - u, 1 - v];
      const w = 1 - u - v;
      check(w * p[i] + u * p[j] + v * p[k], w * p[i + 1] + u * p[j + 1] + v * p[k + 1], w * p[i + 2] + u * p[j + 2] + v * p[k + 2]);
    }
  }
  return Math.sqrt(largest);
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function pointSegmentDistance(p: Vec3, a: Vec3, b: Vec3): number {
  const ab = sub(b, a);
  const t = Math.min(1, Math.max(0, dot(sub(p, a), ab) / (dot(ab, ab) || 1)));
  return Math.hypot(...sub(p, [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]]));
}

export function pointTriangleDistance(p: Vec3, a: Vec3, b: Vec3, c: Vec3): number {
  const n = cross(sub(b, a), sub(c, a));
  const length = Math.hypot(...n);
  if (length > 0) {
    const inside =
      dot(cross(sub(b, a), sub(p, a)), n) >= 0 &&
      dot(cross(sub(c, b), sub(p, b)), n) >= 0 &&
      dot(cross(sub(a, c), sub(p, c)), n) >= 0;
    if (inside) return Math.abs(dot(sub(p, a), n)) / length;
  }
  return Math.min(pointSegmentDistance(p, a, b), pointSegmentDistance(p, b, c), pointSegmentDistance(p, c, a));
}
