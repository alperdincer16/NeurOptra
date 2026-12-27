/**
 * Surgical tool shapes as closed triangle meshes.
 *
 * Round shapes are polyhedra whose corners lie slightly outside and whose faces lie slightly
 * inside the true surface, so that the volume of a sphere and the cross-section of a cylinder
 * are exact and the surface error is at most half of what an inscribed polyhedron would have.
 *
 * Every capsule is swept from the same world-aligned sphere. The capsules of one drag therefore
 * meet in identical faces at their joints, which keeps carved surfaces free of slivers.
 */
import { GeometryError, type ToolSolid } from './contract';
import { transformMesh, type MeshData, type Vec3 } from './mesh';
import { compactMesh } from './parts';
import { assertPoint, assertPositive } from './validate';

/** Largest distance between a round tool and its polyhedron, unless the segment limits prevent it */
export const TOOL_TOLERANCE_MM = 0.02;
const MIN_SEGMENTS = 16;
const MAX_SEGMENTS = 128;

/** Segments of a full circle, a multiple of four, for a polygon that stays within `tolerance` of it */
export function circleSegments(radius: number, tolerance: number): number {
  const angle = Math.acos(Math.max(-1, 1 - (2 * tolerance) / radius));
  const segments = 4 * Math.ceil(Math.PI / angle / 4);
  return Math.min(MAX_SEGMENTS, Math.max(MIN_SEGMENTS, segments));
}

/** The same for spheres: their facets are wider than the sides of the main circles */
const sphereSegments = (radius: number, tolerance: number): number => circleSegments(radius, tolerance / 3.1);

/** Closed mesh of a parametric tool. Throws GeometryError('invalid_input') for tools without a volume. */
export function buildToolMesh(tool: ToolSolid, tolerance = TOOL_TOLERANCE_MM): MeshData {
  switch (tool.kind) {
    case 'capsule':
      assertPoint(tool.a, 'The start of the tool');
      assertPoint(tool.b, 'The end of the tool');
      assertPositive(tool.radius, 'The tool radius');
      return capsule(tool.a, tool.b, tool.radius, sphereSegments(tool.radius, tolerance));
    case 'frustum': {
      assertPoint(tool.a, 'The start of the tool');
      assertPoint(tool.b, 'The end of the tool');
      const widest = Math.max(tool.radiusA, tool.radiusB);
      assertPositive(widest, 'The tool radius');
      if (!(Math.min(tool.radiusA, tool.radiusB) >= 0)) {
        throw new GeometryError('invalid_input', 'The tool radius must not be negative.');
      }
      return revolved(tool.a, tool.b, tool.radiusA, tool.radiusB, circleSegments(widest, tolerance), false);
    }
    case 'matchhead':
      assertPoint(tool.a, 'The start of the tool');
      assertPoint(tool.b, 'The end of the tool');
      assertPositive(tool.radius, 'The tool radius');
      return revolved(tool.a, tool.b, tool.radius, tool.radius, sphereSegments(tool.radius, tolerance), true);
    case 'box':
      return transformed(unitCube(), tool.matrix);
    case 'ellipsoid':
      return transformed(unitSphere(sphereSegments(largestScale(tool.matrix), tolerance)), tool.matrix);
    case 'mesh':
      return tool.mesh;
  }
}

function largestScale(m: number[]): number {
  return Math.max(Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]), Math.hypot(m[8], m[9], m[10]), 1e-6);
}

function transformed(mesh: MeshData, matrix: number[]): MeshData {
  if (matrix.length !== 16 || !matrix.every(Number.isFinite)) {
    throw new GeometryError('invalid_input', 'The placement of the tool is not valid.');
  }
  const m = matrix;
  const volume =
    m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
  if (Math.abs(volume) < 1e-12) throw new GeometryError('invalid_input', 'The tool is flat. Give it a size in all three directions.');
  return transformMesh(mesh, matrix);
}

function unitCube(): MeshData {
  const positions = new Float32Array(24);
  for (let v = 0; v < 8; v++) {
    positions[3 * v] = v & 1 ? 0.5 : -0.5;
    positions[3 * v + 1] = v & 2 ? 0.5 : -0.5;
    positions[3 * v + 2] = v & 4 ? 0.5 : -0.5;
  }
  // prettier-ignore
  const indices = Uint32Array.of(
    0, 2, 1, 1, 2, 3, // -z
    4, 5, 6, 5, 7, 6, // +z
    0, 1, 4, 1, 5, 4, // -y
    2, 6, 3, 3, 6, 7, // +y
    0, 4, 2, 2, 4, 6, // -x
    1, 3, 5, 3, 7, 5, // +x
  );
  return { positions, indices };
}

/** Points of a hemisphere around +z in rings: ring r has 4r points, ring 0 is the pole, ring m the equator */
function hemisphere(m: number): { points: Float64Array; triangles: number[] } {
  const points = new Float64Array(3 * (1 + 2 * m * (m + 1)));
  points[2] = 1;
  const quarter = Math.PI / 2;
  const ringStart = (ring: number): number => (ring === 0 ? 0 : 1 + 2 * ring * (ring - 1));
  for (let ring = 1; ring <= m; ring++) {
    for (let i = 0; i < 4 * ring; i++) {
      const quadrant = Math.floor(i / ring);
      const step = i - quadrant * ring;
      // equal angles along the octahedron's edges, blended inside its faces
      const u = Math.sin((quarter * (ring - step)) / m);
      const v = Math.sin((quarter * step) / m);
      const w = Math.sin((quarter * (m - ring)) / m);
      const scale = 1 / Math.hypot(u, v, w);
      const at = 3 * (ringStart(ring) + i);
      const [cos, sin] = [[1, 0], [0, 1], [-1, 0], [0, -1]][quadrant];
      points[at] = (u * cos - v * sin) * scale;
      points[at + 1] = (u * sin + v * cos) * scale;
      points[at + 2] = ring === m ? 0 : w * scale;
    }
  }
  const triangles: number[] = [];
  for (let ring = 1; ring <= m; ring++) {
    const outer = ringStart(ring);
    const inner = ringStart(ring - 1);
    const innerCount = Math.max(1, 4 * (ring - 1));
    for (let quadrant = 0; quadrant < 4; quadrant++) {
      for (let step = 0; step < ring; step++) {
        const o0 = outer + quadrant * ring + step;
        const o1 = outer + ((quadrant * ring + step + 1) % (4 * ring));
        const i0 = inner + ((quadrant * (ring - 1) + step) % innerCount);
        triangles.push(o0, o1, i0);
        if (step < ring - 1) triangles.push(o1, inner + ((quadrant * (ring - 1) + step + 1) % innerCount), i0);
      }
    }
  }
  return { points, triangles };
}

interface Polyhedron { points: Float64Array; triangles: Uint32Array }
const spheres = new Map<number, Polyhedron>();

/** Sphere polyhedron with the volume of the unit sphere, `segments` corners on each main circle */
function sphere(segments: number): Polyhedron {
  const known = spheres.get(segments);
  if (known) return known;
  const m = segments / 4;
  const half = hemisphere(m);
  const upper = half.points.length / 3;
  const equator = upper - 4 * m;
  const points = new Float64Array(3 * (2 * upper - 4 * m));
  points.set(half.points);
  for (let v = 0; v < equator; v++) {
    points[3 * (upper + v)] = half.points[3 * v];
    points[3 * (upper + v) + 1] = half.points[3 * v + 1];
    points[3 * (upper + v) + 2] = -half.points[3 * v + 2];
  }
  const mirrored = (v: number): number => (v >= equator ? v : v + upper);
  const triangles = [...half.triangles];
  for (let i = 0; i < half.triangles.length; i += 3) {
    triangles.push(mirrored(half.triangles[i]), mirrored(half.triangles[i + 2]), mirrored(half.triangles[i + 1]));
  }
  let sixfold = 0;
  for (let i = 0; i < triangles.length; i += 3) {
    const [a, b, c] = [3 * triangles[i], 3 * triangles[i + 1], 3 * triangles[i + 2]];
    sixfold +=
      points[a] * (points[b + 1] * points[c + 2] - points[b + 2] * points[c + 1]) +
      points[a + 1] * (points[b + 2] * points[c] - points[b] * points[c + 2]) +
      points[a + 2] * (points[b] * points[c + 1] - points[b + 1] * points[c]);
  }
  const scale = Math.cbrt((8 * Math.PI) / sixfold);
  for (let i = 0; i < points.length; i++) points[i] *= scale;
  const built = { points, triangles: Uint32Array.from(triangles) };
  spheres.set(segments, built);
  return built;
}

function unitSphere(segments: number): MeshData {
  const { points, triangles } = sphere(segments);
  return { positions: Float32Array.from(points), indices: triangles };
}

/**
 * Sweeps the sphere polyhedron from a to b: faces that look along the path move to b, the others
 * stay at a, and the silhouette between them is joined by parallelograms.
 */
function capsule(a: Vec3, b: Vec3, radius: number, segments: number): MeshData {
  const { points, triangles } = sphere(segments);
  const count = points.length / 3;
  const [dx, dy, dz] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const length = Math.hypot(dx, dy, dz);
  const place = (target: Float32Array, offset: number, center: Vec3): void => {
    for (let v = 0; v < count; v++) {
      for (let c = 0; c < 3; c++) target[3 * (offset + v) + c] = center[c] + radius * points[3 * v + c];
    }
  };
  if (!(length > 1e-6 * radius)) {
    const positions = new Float32Array(3 * count);
    place(positions, 0, a);
    return { positions, indices: triangles.slice() };
  }
  const positions = new Float32Array(6 * count);
  place(positions, 0, a);
  place(positions, count, b);
  const moved = new Uint8Array(triangles.length / 3);
  for (let t = 0; t < moved.length; t++) {
    const [p, q, r] = [3 * triangles[3 * t], 3 * triangles[3 * t + 1], 3 * triangles[3 * t + 2]];
    const ux = points[q] - points[p];
    const uy = points[q + 1] - points[p + 1];
    const uz = points[q + 2] - points[p + 2];
    const vx = points[r] - points[p];
    const vy = points[r + 1] - points[p + 1];
    const vz = points[r + 2] - points[p + 2];
    const facing = dx * (uy * vz - uz * vy) + dy * (uz * vx - ux * vz) + dz * (ux * vy - uy * vx);
    moved[t] = facing > 1e-9 * length ? 1 : 0;
  }
  // The silhouette consists of the edges of moved triangles whose neighbor stays
  const movedFrom = new Map<number, number>();
  const indices: number[] = [];
  for (let t = 0; t < moved.length; t++) {
    const shift = moved[t] ? count : 0;
    for (let k = 0; k < 3; k++) {
      const from = triangles[3 * t + k];
      const to = triangles[3 * t + ((k + 1) % 3)];
      indices.push(from + shift);
      if (moved[t]) movedFrom.set(from * count + to, 1);
    }
  }
  for (let t = 0; t < moved.length; t++) {
    if (moved[t]) continue;
    for (let k = 0; k < 3; k++) {
      const from = triangles[3 * t + k];
      const to = triangles[3 * t + ((k + 1) % 3)];
      if (movedFrom.has(to * count + from)) indices.push(to, from, from + count, to, from + count, to + count);
    }
  }
  return compactMesh(positions, Uint32Array.from(indices));
}

/** Cone frustum around the axis from a to b, optionally with a hemisphere centered at b */
function revolved(a: Vec3, b: Vec3, radiusA: number, radiusB: number, segments: number, roundTip: boolean): MeshData {
  const axis: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const length = Math.hypot(...axis);
  if (!(length > 1e-6)) throw new GeometryError('invalid_input', 'The tool has no length. Start and end must be different points.');
  const w: Vec3 = [axis[0] / length, axis[1] / length, axis[2] / length];
  const helper: Vec3 = Math.abs(w[0]) < 0.6 ? [1, 0, 0] : [0, 1, 0];
  const u: Vec3 = [w[1] * helper[2] - w[2] * helper[1], w[2] * helper[0] - w[0] * helper[2], w[0] * helper[1] - w[1] * helper[0]];
  const uLength = Math.hypot(...u);
  for (let c = 0; c < 3; c++) u[c] /= uLength;
  const v: Vec3 = [w[1] * u[2] - w[2] * u[1], w[2] * u[0] - w[0] * u[2], w[0] * u[1] - w[1] * u[0]];

  const positions: number[] = [];
  const indices: number[] = [];
  const add = (center: Vec3, x: number, y: number, z: number): number => {
    for (let c = 0; c < 3; c++) positions.push(center[c] + x * u[c] + y * v[c] + z * w[c]);
    return positions.length / 3 - 1;
  };
  // Corners pushed out so that the polygon has the area of the circle
  const step = (2 * Math.PI) / segments;
  const outward = Math.sqrt(step / Math.sin(step));
  const ring = (center: Vec3, radius: number): number[] => {
    if (radius === 0) return [add(center, 0, 0, 0)];
    return Array.from({ length: segments }, (_, i) =>
      add(center, radius * outward * Math.cos(i * step), radius * outward * Math.sin(i * step), 0),
    );
  };
  const low = ring(a, radiusA);
  let high: number[];
  if (roundTip) {
    const tip = hemisphere(segments / 4);
    const base = positions.length / 3;
    const count = tip.points.length / 3;
    for (let i = 0; i < count; i++) {
      add(b, radiusB * outward * tip.points[3 * i], radiusB * outward * tip.points[3 * i + 1], radiusB * outward * tip.points[3 * i + 2]);
    }
    for (const index of tip.triangles) indices.push(base + index);
    high = Array.from({ length: segments }, (_, i) => base + count - segments + i);
  } else {
    high = ring(b, radiusB);
    if (high.length > 1) {
      const center = add(b, 0, 0, 0);
      for (let i = 0; i < segments; i++) indices.push(center, high[i], high[(i + 1) % segments]);
    }
  }
  if (low.length > 1) {
    const center = add(a, 0, 0, 0);
    for (let i = 0; i < segments; i++) indices.push(center, low[(i + 1) % segments], low[i]);
  }
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % segments;
    if (low.length > 1) indices.push(low[i], low[j], high.length > 1 ? high[j] : high[0]);
    if (high.length > 1) indices.push(low.length > 1 ? low[i] : low[0], high[j], high[i]);
  }
  return { positions: Float32Array.from(positions), indices: Uint32Array.from(indices) };
}
