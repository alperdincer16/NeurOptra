/** How often closed surfaces go around points, counted along rows parallel to the x axis. */
import { boundsOf, type MeshData, type Vec3 } from './mesh';

/**
 * How often a closed surface winds around each grid point, up to 127 times: 1 inside, 2 where
 * parts overlap, negative inside parts that are inside out. Works slice by slice: along each row
 * of points, every triangle crossed changes the number of solids around the points behind it.
 */
export function windingOnGrid(points: Float32Array | Float64Array, indices: Uint32Array, [nx, ny, nz]: Vec3): Int8Array {
  const winding = new Int8Array(nx * ny * nz);
  // Triangles crossing each slice
  const start = new Uint32Array(nz + 1);
  const range = new Int32Array(2 * (indices.length / 3));
  for (let c = 0, t = 0; c < indices.length; c += 3, t += 2) {
    const a = points[3 * indices[c] + 2];
    const b = points[3 * indices[c + 1] + 2];
    const d = points[3 * indices[c + 2] + 2];
    range[t] = Math.max(0, Math.ceil(Math.min(a, b, d)));
    range[t + 1] = Math.min(nz - 1, Math.floor(Math.max(a, b, d)));
    for (let k = range[t]; k <= range[t + 1]; k++) start[k + 1]++;
  }
  for (let k = 0; k < nz; k++) start[k + 1] += start[k];
  const cursor = start.slice(0, nz);
  const crossing = new Uint32Array(start[nz]);
  for (let t = 0; t < range.length; t += 2) for (let k = range[t]; k <= range[t + 1]; k++) crossing[cursor[k]++] = 1.5 * t;

  const change = new Int32Array(nx * ny);
  for (let k = 0; k < nz; k++) {
    if (start[k] === start[k + 1]) continue;
    for (let i = start[k]; i < start[k + 1]; i++) {
      const c = crossing[i];
      addTriangle(points, 3 * indices[c], 3 * indices[c + 1], 3 * indices[c + 2], k, nx, ny, change);
    }
    for (let j = 0, at = 0; j < ny; j++) {
      let around = 0;
      for (let i = 0; i < nx; i++, at++) {
        around += change[at];
        change[at] = 0;
        if (around !== 0) winding[at + nx * ny * k] = around > 127 ? 127 : around < -127 ? -127 : around;
      }
    }
  }
  return winding;
}

/** Notes, for every row of slice k that passes through the triangle, a step at the first voxel behind it */
function addTriangle(
  p: Float32Array | Float64Array, a: number, b: number, c: number,
  k: number, nx: number, ny: number, change: Int32Array,
): void {
  const from = Math.max(0, Math.ceil(Math.min(p[a + 1], p[b + 1], p[c + 1])));
  const to = Math.min(ny - 1, Math.floor(Math.max(p[a + 1], p[b + 1], p[c + 1])));
  for (let j = from; j <= to; j++) {
    const ab = rowSide(p, a, b, j, k);
    const bc = rowSide(p, b, c, j, k);
    const ca = rowSide(p, c, a, j, k);
    const passes = passage(ab, bc, ca);
    if (passes === 0) continue;
    const i = Math.max(0, Math.ceil((bc * p[a] + ca * p[b] + ab * p[c]) / (ab + bc + ca)));
    if (i < nx) change[i + nx * j] += passes;
  }
}

/** Slabs across the z axis into which the triangles are sorted */
const SLABS = 256;

/**
 * How often a closed surface winds around single points. This is ready in a fraction of the time
 * that a search tree takes to build, which pays as long as only a few points are asked for.
 */
export class Rows {
  private readonly low: number;
  private readonly perMm: number;
  private readonly start = new Uint32Array(SLABS + 1);
  /** First corners of the triangles that reach into each slab */
  private readonly corners: Uint32Array;

  constructor(private readonly mesh: MeshData) {
    const { positions: p, indices } = mesh;
    const { min, max } = boundsOf(mesh);
    this.low = min[2];
    this.perMm = SLABS / (max[2] - min[2]);
    const range = new Uint16Array(2 * (indices.length / 3));
    for (let c = 0, t = 0; c < indices.length; c += 3, t += 2) {
      const a = p[3 * indices[c] + 2];
      const b = p[3 * indices[c + 1] + 2];
      const d = p[3 * indices[c + 2] + 2];
      range[t] = this.slab(Math.min(a, b, d));
      range[t + 1] = this.slab(Math.max(a, b, d));
      for (let k = range[t]; k <= range[t + 1]; k++) this.start[k + 1]++;
    }
    for (let k = 0; k < SLABS; k++) this.start[k + 1] += this.start[k];
    const cursor = this.start.slice(0, SLABS);
    this.corners = new Uint32Array(this.start[SLABS]);
    for (let t = 0; t < range.length; t += 2) for (let k = range[t]; k <= range[t + 1]; k++) this.corners[cursor[k]++] = 1.5 * t;
  }

  private slab(z: number): number {
    return Math.min(SLABS - 1, Math.max(0, Math.floor(this.perMm * (z - this.low))));
  }

  /** 1 inside, 0 outside, 2 where parts overlap, negative in parts that are inside out; either of two neighboring values on the surface */
  windingAt(x: number, y: number, z: number): number {
    let winding = 0;
    this.follow(y, z, (at, passes) => {
      if (at < x) winding += passes;
    });
    return winding;
  }

  /** x of a point within the surface on the row at (y, z), as far along as `share` of what the row has in there. Null when it misses the surface. */
  within(y: number, z: number, share: number): number | null {
    const passages: [number, number][] = [];
    this.follow(y, z, (at, passes) => passages.push([at, passes]));
    passages.sort((a, b) => a[0] - b[0]);
    let winding = 0;
    let length = 0;
    const spans = passages.flatMap(([at, passes], i): [number, number][] => {
      winding += passes;
      if (winding === 0 || i === passages.length - 1) return [];
      length += passages[i + 1][0] - at;
      return [[at, passages[i + 1][0] - at]];
    });
    let rest = share * length;
    for (const [at, span] of spans) {
      if (rest < span) return at + rest;
      rest -= span;
    }
    return null;
  }

  /** Reports where the row at (y, z) passes through the surface, in any order, and what that changes in the winding number behind it */
  private follow(y: number, z: number, report: (x: number, passes: number) => void): void {
    const { mesh: { positions: p, indices }, start, corners } = this;
    const k = this.slab(z);
    for (let i = start[k]; i < start[k + 1]; i++) {
      const a = 3 * indices[corners[i]];
      const b = 3 * indices[corners[i] + 1];
      const c = 3 * indices[corners[i] + 2];
      if (Math.min(p[a + 1], p[b + 1], p[c + 1]) > y || Math.max(p[a + 1], p[b + 1], p[c + 1]) < y) continue;
      const ab = rowSide(p, a, b, y, z);
      const bc = rowSide(p, b, c, y, z);
      const ca = rowSide(p, c, a, y, z);
      const passes = passage(ab, bc, ca);
      if (passes !== 0) report((bc * p[a] + ca * p[b] + ab * p[c]) / (ab + bc + ca), passes);
    }
  }
}

/**
 * What a row does at a triangle on whose edges it passes on these sides: 1 where it enters what the
 * triangle encloses, through a front that faces -x, -1 where it leaves, 0 where it misses. The
 * sides are proportional to the weights of the opposite corners in the point it passes through.
 */
const passage = (ab: number, bc: number, ca: number): -1 | 0 | 1 => (ab > 0 && bc > 0 && ca > 0 ? -1 : ab < 0 && bc < 0 && ca < 0 ? 1 : 0);

const TINY = Number.MIN_VALUE;

/**
 * On which side of the edge pq the row at y = j, z = k passes, never 0. The value depends only on
 * the edge, not on the triangle asking, and rows that hit it exactly are pushed to one side
 * consistently, so a row can neither slip through between two triangles nor count twice.
 */
function rowSide(points: Float32Array | Float64Array, p: number, q: number, j: number, k: number): number {
  if (p > q) return -rowSide(points, q, p, j, k);
  const py = points[p + 1] - j;
  const pz = points[p + 2] - k;
  const qy = points[q + 1] - j;
  const qz = points[q + 2] - k;
  const side = py * qz - pz * qy;
  if (side !== 0) return side;
  // As if the row passed at (j + e, k + e²) for a vanishingly small e
  const first = pz - qz;
  if (first !== 0) return first > 0 ? TINY : -TINY;
  return qy - py >= 0 ? TINY : -TINY;
}
