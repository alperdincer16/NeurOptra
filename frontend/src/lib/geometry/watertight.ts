/** Rebuilding a closed surface from anything that roughly encloses a volume. */
import { TriangleTree, visitSegment } from './bvh';
import { GrowingPoints } from './buffers';
import { DistanceBound } from './change';
import { GeometryError } from './contract';
import { windingNumber } from './intersections';
import { extractSurface } from './isosurface';
import { findBoundaryLoops } from './loops';
import { boundsOf, type MeshData, type Vec3 } from './mesh';
import { ENTERS, LEAVES, MISSES, segmentCrossing } from './predicates';
import { repairMesh } from './repair';
import { planeParameter } from './segments';
import { SolidAngle } from './solidangle';
import { topologyOf } from './topology';
import { triangulateLoop } from './triangulate';
import { assertMesh, assertNotEmpty, assertPositive } from './validate';
import { windingOnGrid } from './winding';

const MAX_VOXELS = 30_000_000;

/**
 * Rebuilds the surface on a voxel grid. Inside is what the surface winds around, measured by the
 * generalized winding number (Jacobson et al. 2013): it is exact for closed surfaces, unites
 * parts that overlap, and closes gaps and holes with the surface seen from which half of the
 * surroundings is covered. The corners of the new surface lie on the old one. Edges are blunted,
 * and details and walls thinner than a voxel can be lost.
 *
 * `errorMm` is an upper bound for the distance of the old surface from the new one, and of the new
 * surface from the old one except where it closes gaps and holes. Walls that ended up inside,
 * where parts overlapped, do not count.
 */
export function makeWatertight(mesh: MeshData, { voxelMm }: { voxelMm: number }): { mesh: MeshData; errorMm: number } {
  assertMesh(mesh);
  assertNotEmpty(mesh, 'This surface');
  assertPositive(voxelMm, 'The voxel size');
  const field = new InsideField(repairMesh(mesh).mesh, voxelMm);
  const { mesh: result, closes } = field.extract();
  if (result.indices.length === 0) {
    throw new GeometryError(
      'empty_result',
      'This surface encloses no volume at this voxel size. Choose a smaller voxel size, or use Thicken if it is an open sheet.',
    );
  }
  const follows = new Uint8Array(result.indices.length / 3);
  for (let t = 0, c = 0; t < follows.length; t++, c += 3) {
    follows[t] = closes[result.indices[c]] || closes[result.indices[c + 1]] || closes[result.indices[c + 2]] ? 0 : 1;
  }
  const errorMm = Math.max(outerDistance(mesh, new DistanceBound(result), field, voxelMm), new DistanceBound(mesh).of(result, follows));
  return { mesh: result, errorMm };
}

const MAX_PIECES = 200_000;

/** Upper bound for the distance of a surface from the new one, leaving out walls with the inside on both sides */
function outerDistance(surface: MeshData, toNew: DistanceBound, field: InsideField, voxel: number): number {
  const whole = toNew.of(surface);
  const enough = voxel / 2;
  if (whole <= enough) return whole;
  // Triangles can run partly inside: judge them in pieces no larger than a voxel
  const { positions, indices } = surface;
  let largest = 0;
  let pieces = 0;
  const exposed = new GrowingPoints();
  const pending: number[] = [];
  const piece = new Float64Array(9);
  for (let c = 0; c < indices.length; c += 3) {
    for (let k = 0; k < 9; k++) pending.push(positions[3 * indices[c + Math.floor(k / 3)] + (k % 3)]);
    while (pending.length > 0) {
      for (let k = 8; k >= 0; k--) piece[k] = pending.pop()!;
      const bound = toNew.ofTriangle(piece, enough);
      if (bound <= enough) largest = Math.max(largest, bound);
      else if (longestEdge(piece) > voxel && pieces++ < MAX_PIECES) pushQuarters(piece, pending);
      else if (!field.isBuried(piece)) for (let k = 0; k < 9; k += 3) exposed.push(piece[k], piece[k + 1], piece[k + 2]);
    }
  }
  if (exposed.count === 0) return largest;
  return Math.max(largest, toNew.of({ positions: exposed.finish(), indices: Uint32Array.from({ length: exposed.count }, (_, i) => i) }));
}

function longestEdge(p: Float64Array): number {
  let longest = 0;
  for (let a = 0; a < 9; a += 3) {
    const b = (a + 3) % 9;
    longest = Math.max(longest, Math.hypot(p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]));
  }
  return longest;
}

function pushQuarters(p: Float64Array, target: number[]): void {
  const middle = (a: number, b: number): number[] => [0, 1, 2].map((k) => (p[a + k] + p[b + k]) / 2);
  const [a, b, c] = [0, 3, 6].map((o) => [p[o], p[o + 1], p[o + 2]]);
  const [ab, bc, ca] = [middle(0, 3), middle(3, 6), middle(6, 0)];
  target.push(...a, ...ab, ...ca, ...ab, ...b, ...bc, ...ca, ...bc, ...c, ...ab, ...bc, ...ca);
}

/** The generalized winding number of a surface around the points of a grid */
class InsideField {
  private readonly dims: Vec3;
  private readonly origin: Vec3;
  private readonly voxel: number;
  /** The surface in grid coordinates */
  private readonly surface: MeshData;
  /** The surface with a lid on every rim; the shape of the lids makes no difference */
  private readonly closed: MeshData;
  /** The lids alone, null without rims */
  private readonly lids: SolidAngle | null;
  private closedTree: TriangleTree | null = null;

  /** The surface must be manifold and consistently oriented */
  constructor(surface: MeshData, voxel: number) {
    const { min, max } = boundsOf(surface);
    const sizeFor = (step: number): Vec3 => [0, 1, 2].map((k) => Math.ceil((max[k] - min[k]) / step) + 4) as Vec3;
    const isTooLarge = ([nx, ny, nz]: Vec3): boolean => !(nx * ny * nz <= MAX_VOXELS);
    this.dims = surface.indices.length === 0 ? [1, 1, 1] : sizeFor(voxel);
    if (isTooLarge(this.dims)) {
      let step = voxel;
      while (isTooLarge(sizeFor(step))) step *= 1.05;
      const advised = (Math.ceil(step * 20) / 20).toFixed(2);
      throw new GeometryError('too_large', `This voxel size needs too much memory for an object of this size. Choose at least ${advised} mm.`);
    }
    this.voxel = voxel;
    // An odd fraction, so that flat ends of the surface do not fall onto grid points
    this.origin = min.map((low) => low - 1.618 * voxel) as Vec3;
    const positions = surface.positions.map((value, i) => (value - this.origin[i % 3]) / voxel);
    this.surface = { positions, indices: surface.indices };

    const lids: number[] = [];
    for (const loop of findBoundaryLoops(topologyOf(this.surface)).loops) {
      loop.reverse(); // the lid runs along the rim the other way round than the surface
      const points = Float64Array.from({ length: 3 * loop.length }, (_, i) => positions[3 * loop[Math.floor(i / 3)] + (i % 3)]);
      const triangles = triangulateLoop({ points, normals: new Float64Array(points.length), allowed: () => true });
      if (triangles) for (const corner of triangles) lids.push(loop[corner]);
      else for (let i = 2; i < loop.length; i++) lids.push(loop[0], loop[i - 1], loop[i]);
    }
    const indices = new Uint32Array(surface.indices.length + lids.length);
    indices.set(surface.indices);
    indices.set(lids, surface.indices.length);
    this.closed = { positions, indices };
    this.lids = lids.length === 0 ? null : new SolidAngle({ positions, indices: Uint32Array.from(lids) });
  }

  /** Whether the inside lies on both sides of the middle of a triangle given in world coordinates */
  isBuried(corners: Float64Array): boolean {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = corners;
    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const step = (0.01 * this.voxel) / (Math.hypot(nx, ny, nz) || 1);
    return [step, -step].every((s) => this.isInside((ax + bx + cx) / 3 + s * nx, (ay + by + cy) / 3 + s * ny, (az + bz + cz) / 3 + s * nz));
  }

  private isInside(x: number, y: number, z: number): boolean {
    this.closedTree ??= new TriangleTree(this.closed);
    const [i, j, k] = [x, y, z].map((value, axis) => (value - this.origin[axis]) / this.voxel);
    return windingNumber(this.closedTree, i, j, k) - (this.lids?.at(i, j, k) ?? 0) > 0.5;
  }

  /** The surface where the winding number passes one half, and which of its vertices close a gap of the old surface */
  extract(): { mesh: MeshData; closes: number[] } {
    const { dims, voxel, origin } = this;
    const winding = windingOnGrid(this.closed.positions, this.closed.indices, dims);
    if (this.lids) this.subtractLids(winding, this.lids);
    const inside = new Uint8Array(winding.length);
    for (let i = 0; i < inside.length; i++) inside[i] = winding[i] > 0 ? 1 : 0;

    const tree = new TriangleTree(this.surface);
    const closes: number[] = [];
    const steps = [1, dims[0], dims[0] * dims[1]];
    const { points, indices } = extractSurface(inside, dims, (x, y, z, axis) => {
      const from = x + dims[0] * (y + dims[1] * z);
      const to = from + steps[axis];
      const end: Vec3 = [x, y, z];
      end[axis]++;
      const goesIn = inside[to] === 1;
      const crossing = entryInto(tree, [x, y, z], end, goesIn, goesIn ? winding[from] : winding[to]);
      closes.push(crossing === null ? 1 : 0);
      return crossing ?? this.halfway([x, y, z], end, goesIn);
    });
    const positions = points.finish();
    for (let i = 0; i < positions.length; i++) positions[i] = origin[i % 3] + voxel * positions[i];
    return { mesh: { positions, indices }, closes };
  }

  /** Where the winding number passes one half between two grid points with a gap of the surface between them, 0 to 1 */
  private halfway(p: Vec3, q: Vec3, goesIn: boolean): number {
    const { lids } = this;
    if (!lids) return 0.5;
    // Behind a lid both its share and the whole number of the closed surface change by one, so the difference is continuous
    const jumps = crossingsBetween(lids.tree, p, q);
    const first = lids.at(p[0], p[1], p[2]);
    const start = Math.round(first) - first + (goesIn ? 0 : 1);
    const windingAt = (t: number): number => {
      let winding = start + first - lids.at(p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]), p[2] + t * (q[2] - p[2]));
      for (const { at, step } of jumps) if (at < t) winding += step;
      return winding;
    };
    let [low, high] = [0, 1];
    for (let round = 0; round < 5; round++) {
      const middle = (low + high) / 2;
      if (windingAt(middle) > 0.5 === goesIn) high = middle;
      else low = middle;
    }
    return (low + high) / 2;
  }

  /** Subtracts the share of the lids from whole winding numbers: greater than zero remains where the surface alone winds more than half around */
  private subtractLids(winding: Int8Array, lids: SolidAngle): void {
    const [nx, ny, nz] = this.dims;
    const visit = (i0: number, j0: number, k0: number, size: number): void => {
      if (i0 >= nx || j0 >= ny || k0 >= nz) return;
      const half = (size - 1) / 2;
      const share = lids.at(i0 + half, j0 + half, k0 + half);
      const shift = Math.round(share);
      // Away from the lids their share hardly changes within a block
      if (Math.abs(share - shift) + lids.variation(i0 + half, j0 + half, k0 + half, Math.sqrt(3) * half) < 0.45) {
        if (shift !== 0) eachPoint(i0, j0, k0, size, (at) => (winding[at] = clampByte(winding[at] - shift)));
        return;
      }
      if (size > 2) {
        const part = size / 2;
        for (let n = 0; n < 8; n++) visit(i0 + (n & 1) * part, j0 + ((n >> 1) & 1) * part, k0 + (n >> 2) * part, part);
        return;
      }
      eachPoint(i0, j0, k0, size, (at, i, j, k) => (winding[at] = winding[at] - lids.at(i, j, k) > 0.5 ? 1 : 0));
    };
    const eachPoint = (i0: number, j0: number, k0: number, size: number, apply: (at: number, i: number, j: number, k: number) => void): void => {
      for (let k = k0; k < Math.min(nz, k0 + size); k++) {
        for (let j = j0; j < Math.min(ny, j0 + size); j++) {
          for (let i = i0; i < Math.min(nx, i0 + size); i++) apply(i + nx * (j + ny * k), i, j, k);
        }
      }
    };
    const block = 32;
    for (let k = 0; k < nz; k += block) for (let j = 0; j < ny; j += block) for (let i = 0; i < nx; i += block) visit(i, j, k, block);
  }
}

const clampByte = (value: number): number => Math.max(-127, Math.min(127, value));

interface Crossing {
  /** 0 at p, 1 at q */
  at: number;
  /** Change of the winding number on the way from p to q; 0 where the way only touches the surface */
  step: number;
}

/** Where the way from p to q crosses a surface, in order */
function crossingsBetween(tree: TriangleTree, p: Vec3, q: Vec3): Crossing[] {
  const found: Crossing[] = [];
  const { corners } = tree;
  visitSegment(tree, p[0], p[1], p[2], q[0], q[1], q[2], (i) => {
    const kind = segmentCrossing(corners, 9 * i, p[0], p[1], p[2], q[0], q[1], q[2]);
    if (kind === MISSES) return;
    const at = planeParameter(corners, 9 * i, p[0], p[1], p[2], q[0], q[1], q[2]);
    found.push({ at, step: kind === ENTERS ? 1 : kind === LEAVES ? -1 : 0 });
  });
  return found.length > 1 ? found.sort((a, b) => a.at - b.at) : found;
}

/**
 * Where the way between an outside and an inside point enters the solid, 0 at p and 1 at q, or
 * null when it passes no surface. `outer` is the winding number around the outside point, which
 * is p when the way `goesIn`.
 */
function entryInto(tree: TriangleTree, p: Vec3, q: Vec3, goesIn: boolean, outer: number): number | null {
  const crossings = crossingsBetween(tree, p, q);
  if (crossings.length === 0) return null;
  if (!goesIn) crossings.reverse();
  let winding = outer;
  for (const { at, step } of crossings) {
    winding += goesIn ? step : -step;
    if (winding > 0) return at;
  }
  // Met only borders of triangles, or came through a gap: the first contact is as good as any
  return crossings[0].at;
}
