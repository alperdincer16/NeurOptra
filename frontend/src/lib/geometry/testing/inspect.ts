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
  const result: Inspection = {
    boundaryEdges: 0, crowdedEdges: 0, misorientedEdges: 0, pinchedVertices: 0, duplicateTriangles: 0,
    degenerateTriangles: 0, unusedVertices: 0, notFinite: 0, volume: 0, area: 0, euler: 0,
  };
  for (const value of positions) if (!Number.isFinite(value)) result.notFinite++;

  // Every side of a triangle as one number, made of its lower vertex, its higher one and its
  // direction, so that sorting brings those of the same edge together
  const sides = new Float64Array(3 * triangles);
  const around: number[][] = Array.from({ length: vertices }, () => []);
  /** Under the lowest vertex of each triangle a number made of the other two */
  const names: number[][] = Array.from({ length: vertices }, () => []);
  const origin = 3 * (indices[0] ?? 0);
  for (let t = 0; t < triangles; t++) {
    const [i, j, k] = [indices[3 * t], indices[3 * t + 1], indices[3 * t + 2]];
    const [p, q, r] = [3 * i, 3 * j, 3 * k];
    const [ux, uy, uz] = [positions[q] - positions[p], positions[q + 1] - positions[p + 1], positions[q + 2] - positions[p + 2]];
    const [vx, vy, vz] = [positions[r] - positions[p], positions[r + 1] - positions[p + 1], positions[r + 2] - positions[p + 2]];
    const [nx, ny, nz] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const area = Math.hypot(nx, ny, nz) / 2;
    result.area += area;
    result.volume +=
      ((positions[p] - positions[origin]) * nx + (positions[p + 1] - positions[origin + 1]) * ny + (positions[p + 2] - positions[origin + 2]) * nz) / 6;
    if (area === 0 || i === j || j === k || k === i) result.degenerateTriangles++;
    const [low, high] = [Math.min(i, j, k), Math.max(i, j, k)];
    names[low].push((i + j + k - low - high) * vertices + high);
    for (let c = 3 * t; c < 3 * t + 3; c++) {
      const [a, b] = [indices[c], indices[c % 3 === 2 ? c - 2 : c + 1]];
      sides[c] = 2 * (Math.min(a, b) * vertices + Math.max(a, b)) + (a < b ? 1 : 0);
      around[a].push(t);
    }
  }

  for (const same of names) result.duplicateTriangles += same.filter((name, i) => same.indexOf(name) < i).length;
  sides.sort();
  let edges = 0;
  for (let start = 0, end = 0; start < sides.length; start = end) {
    const edge = Math.floor(sides[start] / 2);
    let forward = 0;
    for (; end < sides.length && Math.floor(sides[end] / 2) === edge; end++) forward += sides[end] % 2;
    edges++;
    if (end - start === 1) result.boundaryEdges++;
    else if (end - start > 2) result.crowdedEdges++;
    else if (forward !== 1) result.misorientedEdges++;
  }

  /** Whether two triangles share a vertex other than v */
  const haveEdge = (t: number, s: number, v: number): boolean => {
    for (let c = 3 * t; c < 3 * t + 3; c++) {
      const x = indices[c];
      if (x !== v && (indices[3 * s] === x || indices[3 * s + 1] === x || indices[3 * s + 2] === x)) return true;
    }
    return false;
  };
  around.forEach((rest, v) => {
    if (rest.length === 0) {
      result.unusedVertices++;
      return;
    }
    // grow the fan of one triangle across shared edges
    const fan = [rest.pop()!];
    for (const t of fan) {
      for (let i = rest.length - 1; i >= 0; i--) if (haveEdge(t, rest[i], v)) fan.push(...rest.splice(i, 1));
    }
    if (rest.length > 0) result.pinchedVertices++;
  });
  result.euler = vertices - result.unusedVertices - edges + triangles;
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
