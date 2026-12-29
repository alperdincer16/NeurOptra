/**
 * A guaranteed upper bound for the distance between two surfaces, used to report how much an
 * operation changed a shape. It holds for every point of both surfaces, not only for samples.
 *
 * Seen along its normal, a triangle is covered by pieces of triangles of the other surface. On
 * each piece both surfaces are flat, so the gap between them along the normal is largest at a
 * corner of a piece. The largest corner gap therefore bounds the distance of all points of the
 * triangle. Where no such view exists (sharp folds, rims), the triangle is divided until the
 * convexity of the distance to a single triangle gives a bound that is just as strict.
 */
import { NearestPoint, nearestOnTriangle, TriangleTree } from './bvh';
import { buildEdgeTable, buildTriangleNeighbors, NONE } from './connectivity';
import { vertexCount, type MeshData } from './mesh';

/** Upper bound for the distance of any point of either surface from the other one */
export function surfaceChange(before: MeshData, after: MeshData): number {
  if (before.indices.length === 0 || after.indices.length === 0) return before.indices.length === after.indices.length ? 0 : Infinity;
  return Math.max(new DistanceBound(after).of(before), new DistanceBound(before).of(after));
}

const MAX_DIVISIONS = 7;
/** Parts examined per surface before the bounds found so far have to do */
const MAX_PARTS = 100_000;
/** The same when a single triangle is checked */
const MAX_PARTS_OF_ONE = 100;
/** Triangles are drawn in by up to this many millimeters where they do not fit onto the surface, which adds as much to the bound */
const DRAWN_IN = 1e-4;
/** Lines this close to the border of the view, in parts of its size, do not lead to the neighbor */
const BORDER = 1e-9;

/** Distance of each vertex of one mesh from another surface, and the triangle nearest to it */
export interface VertexDistances {
  readonly distance: Float64Array;
  readonly nearest: Uint32Array;
}

/** Bounds distances to one surface */
export class DistanceBound {
  private readonly target: MeshData;
  private readonly tree: TriangleTree;
  private readonly neighbors: Uint32Array;
  /** Number of the search that saw each triangle last */
  private readonly seen: Uint32Array;
  private search = 0;
  private parts = 0;
  private readonly pending: number[] = [];
  private readonly nearest = new NearestPoint();
  private hint = -1;

  // View of the current triangle: weights of its second and third corner and the height, as linear functions
  private readonly view = new Float64Array(9);
  private readonly inner = new Float64Array(9);
  /** 1 when the surface below the triangle faces the same way as it, -1 when it faces the other way */
  private facing = 1;
  /** Corners of a piece: weight of the second and third corner of the triangle, and gap */
  private piece = new Float64Array(3 * 9);
  private clipped = new Float64Array(3 * 9);

  constructor(target: MeshData, tree = new TriangleTree(target)) {
    this.target = target;
    this.tree = tree;
    this.neighbors = buildTriangleNeighbors(target.indices, buildEdgeTable(target.indices, vertexCount(target)));
    this.seen = new Uint32Array(target.indices.length / 3);
  }

  /** Upper bound for the distance of all points of `mesh`, or of the flagged triangles, from the surface */
  of({ positions, indices }: MeshData, flags?: Uint8Array): number {
    const corners = new Float64Array(9);
    const bounds = new Float64Array(indices.length / 3);
    let reached = 0; // a distance that really occurs
    for (let c = 0; c < indices.length; c += 3) {
      if (flags && !flags[c / 3]) continue;
      loadCorners(positions, indices, c, corners);
      bounds[c / 3] = this.byOverlay(corners, false);
      reached = Math.max(reached, this.nearest.squaredDistance);
    }
    return this.closeIn(positions, indices, bounds, Math.sqrt(reached));
  }

  /**
   * The same when the distances of all vertices are known: upper bound for the larger of
   * `reached`, a distance that really occurs somewhere, and the distances of all points of `mesh`.
   */
  ofMeasured({ positions, indices }: MeshData, { distance, nearest }: VertexDistances, reached: number): number {
    const corners = new Float64Array(9);
    const bounds = new Float64Array(indices.length / 3);
    for (let c = 0; c < indices.length; c += 3) {
      loadCorners(positions, indices, c, corners);
      const atCorners = Math.max(distance[indices[c]], distance[indices[c + 1]], distance[indices[c + 2]]);
      if (atCorners + farthestFromCorners(corners) <= reached) continue;
      const bound = this.overlayAlongNormal(corners, corners, nearest[indices[c]]);
      bounds[c / 3] = bound < Infinity ? bound : this.byOverlay(corners, false);
    }
    return this.closeIn(positions, indices, bounds, reached);
  }

  /** Examines the triangles whose bound exceeds a distance that really occurs, the worst ones first */
  private closeIn(positions: Float32Array, indices: Uint32Array, bounds: Float64Array, worst: number): number {
    const open: number[] = [];
    for (let t = 0; t < bounds.length; t++) if (bounds[t] > worst) open.push(t);
    open.sort((s, t) => bounds[t] - bounds[s]);
    const corners = new Float64Array(9);
    this.parts = 0;
    for (const t of open) {
      if (bounds[t] <= worst) break;
      loadCorners(positions, indices, 3 * t, corners);
      worst = this.byDivision(corners, bounds[t], worst, 0);
    }
    return worst;
  }

  /** Distance of a point from the surface */
  at(x: number, y: number, z: number): number {
    this.tree.nearest(x, y, z, this.nearest, Infinity, this.hint);
    this.hint = this.nearest.triangle;
    return Math.sqrt(this.nearest.squaredDistance);
  }

  /** Upper bound for one triangle given by nine coordinates; values above `enough` need not be exact */
  ofTriangle(corners: Float64Array, enough: number): number {
    const bound = this.byOverlay(corners, false);
    if (bound <= enough) return bound;
    if (this.nearest.squaredDistance > enough * enough) return Infinity;
    this.parts = MAX_PARTS - MAX_PARTS_OF_ONE;
    return this.byDivision(corners, bound, enough, MAX_DIVISIONS - 2);
  }

  /**
   * Bound for one triangle by laying it over the other surface, Infinity when that is not
   * possible. Leaves the nearest point of its center in `nearest`. The view along the triangle's
   * own normal comes first; that of the surface beside it helps with slivers, which may face anywhere.
   */
  private byOverlay(t: Float64Array, bothViews: boolean): number {
    const { nearest } = this;
    this.tree.nearest((t[0] + t[3] + t[6]) / 3, (t[1] + t[4] + t[7]) / 3, (t[2] + t[5] + t[8]) / 3, nearest, Infinity, this.hint);
    const start = nearest.triangle;
    this.hint = start;
    let own = this.overlayAlongNormal(t, t, start);
    if (own === Infinity || bothViews) {
      const shift = this.drawIn(t);
      own = Math.min(own, shift + this.overlayAlongNormal(this.inner, t, start));
    }
    if (own < Infinity && !bothViews) return own;
    const { positions, indices } = this.target;
    const a = 3 * indices[3 * start];
    const b = 3 * indices[3 * start + 1];
    const c = 3 * indices[3 * start + 2];
    const px = positions[b] - positions[a];
    const py = positions[b + 1] - positions[a + 1];
    const pz = positions[b + 2] - positions[a + 2];
    const qx = positions[c] - positions[a];
    const qy = positions[c + 1] - positions[a + 1];
    const qz = positions[c + 2] - positions[a + 2];
    return Math.min(own, this.overlayAlong(t, start, py * qz - pz * qy, pz * qx - px * qz, px * qy - py * qx));
  }

  /** Overlay of a triangle seen along the normal of `facing`, which is itself or a larger copy of it */
  private overlayAlongNormal(t: Float64Array, facing: Float64Array, start: number): number {
    const ux = facing[3] - facing[0];
    const uy = facing[4] - facing[1];
    const uz = facing[5] - facing[2];
    const vx = facing[6] - facing[0];
    const vy = facing[7] - facing[1];
    const vz = facing[8] - facing[2];
    return this.overlayAlong(t, start, uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }

  /**
   * Stores a slightly smaller copy of the triangle in `inner` and returns how far its corners
   * moved. A triangle that ends at a crease or rim can stick out over it by a rounding error,
   * where nothing lies below it, or only the far end of a steep wall; the copy does not.
   */
  private drawIn(t: Float64Array): number {
    const { inner } = this;
    const longest = Math.sqrt(Math.max(edgeSquared(t, 0, 3), edgeSquared(t, 3, 6), edgeSquared(t, 6, 0)));
    const share = Math.min(0.1, DRAWN_IN / longest);
    let shift = 0;
    for (let k = 0; k < 3; k++) {
      const middle = (t[k] + t[3 + k] + t[6 + k]) / 3;
      for (let i = k; i < 9; i += 3) inner[i] = t[i] + share * (middle - t[i]);
    }
    for (let i = 0; i < 9; i += 3) shift = Math.max(shift, Math.hypot(inner[i] - t[i], inner[i + 1] - t[i + 1], inner[i + 2] - t[i + 2]));
    return shift;
  }

  private overlayAlong(t: Float64Array, start: number, nx: number, ny: number, nz: number): number {
    const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(length > 0)) return Infinity;
    nx /= length;
    ny /= length;
    nz /= length;
    const { view, pending, seen, neighbors } = this;
    const ux = t[3] - t[0];
    const uy = t[4] - t[1];
    const uz = t[5] - t[2];
    const vx = t[6] - t[0];
    const vy = t[7] - t[1];
    const vz = t[8] - t[2];
    const area = nx * (uy * vz - uz * vy) + ny * (uz * vx - ux * vz) + nz * (ux * vy - uy * vx);
    if (!(area > 0)) return Infinity;
    // Weights that are 1 at one corner, 0 at the others and constant along the viewing direction
    view[0] = (vy * nz - vz * ny) / area;
    view[1] = (vz * nx - vx * nz) / area;
    view[2] = (vx * ny - vy * nx) / area;
    view[3] = (ny * uz - nz * uy) / area;
    view[4] = (nz * ux - nx * uz) / area;
    view[5] = (nx * uy - ny * ux) / area;
    // Height above the plane of the triangle, measured along the viewing direction
    const second = nx * ux + ny * uy + nz * uz;
    const third = nx * vx + ny * vy + nz * vz;
    view[6] = nx - second * view[0] - third * view[3];
    view[7] = ny - second * view[1] - third * view[4];
    view[8] = nz - second * view[2] - third * view[5];

    const search = ++this.search;
    pending.length = 0;
    pending.push(start);
    seen[start] = search;
    let covered = 0;
    let largest = 0;
    let isFirst = true;
    this.facing = 0;
    for (let guard = 0; pending.length > 0; guard++) {
      if (guard > 5000) return Infinity;
      const s = pending.pop()!;
      const crossed = this.loadPiece(t, s);
      if (crossed < 0) return Infinity;
      if (crossed === 0) {
        if (!isFirst) continue;
        // the nearest triangle may lie just beside the view of this one
        for (let k = 3 * s; k < 3 * s + 3; k++) if (neighbors[k] !== NONE) this.visit(neighbors[k], search);
        isFirst = false;
        continue;
      }
      isFirst = false;
      for (let k = 0; k < 3; k++) {
        if ((crossed & (1 << k)) === 0) continue;
        const neighbor = neighbors[3 * s + k];
        if (neighbor === NONE) return Infinity; // the surface ends below the triangle
        this.visit(neighbor, search);
      }
      const corners = this.clipPiece();
      const { piece } = this;
      for (let i = 0; i < 3 * corners; i += 3) {
        const gap = Math.abs(piece[i + 2]);
        if (gap > largest) largest = gap;
      }
      for (let i = 2; i < corners; i++) {
        const p = 3 * i;
        covered += (piece[p - 3] - piece[0]) * (piece[p + 1] - piece[1]) - (piece[p] - piece[0]) * (piece[p - 2] - piece[1]);
      }
    }
    covered *= this.facing;
    // More than one layer, or a gap that is more than rounding
    if (covered > 1 + 1e-6 || covered < 1 - 1e-6) return Infinity;
    return largest + Math.sqrt(Math.max(0, 1 - covered) * area);
  }

  private visit(triangle: number, search: number): void {
    if (this.seen[triangle] === search) return;
    this.seen[triangle] = search;
    this.pending.push(triangle);
  }

  /**
   * Loads triangle s as seen from the current one. Returns a bit per edge that runs through the
   * inside of the view with an additional bit 8 when the triangles overlap, 0 when they do not,
   * and -1 when the surface folds back there. The first triangle decides which way it faces.
   */
  private loadPiece(t: Float64Array, s: number): number {
    const { view, piece } = this;
    const { positions, indices } = this.target;
    for (let k = 0; k < 3; k++) {
      const v = 3 * indices[3 * s + k];
      const x = positions[v] - t[0];
      const y = positions[v + 1] - t[1];
      const z = positions[v + 2] - t[2];
      piece[3 * k] = view[0] * x + view[1] * y + view[2] * z;
      piece[3 * k + 1] = view[3] * x + view[4] * y + view[5] * z;
      piece[3 * k + 2] = view[6] * x + view[7] * y + view[8] * z;
    }
    const [a0, b0] = [piece[0], piece[1]];
    const [a1, b1] = [piece[3], piece[4]];
    const [a2, b2] = [piece[6], piece[7]];
    if (a0 <= BORDER && a1 <= BORDER && a2 <= BORDER) return 0;
    if (b0 <= BORDER && b1 <= BORDER && b2 <= BORDER) return 0;
    if (a0 + b0 >= 1 - BORDER && a1 + b1 >= 1 - BORDER && a2 + b2 >= 1 - BORDER) return 0;
    let crossed = 0;
    if (runsThrough(a0, b0, a1, b1)) crossed |= 1;
    if (runsThrough(a1, b1, a2, b2)) crossed |= 2;
    if (runsThrough(a2, b2, a0, b0)) crossed |= 4;
    const turning = (a1 - a0) * (b2 - b0) - (a2 - a0) * (b1 - b0);
    if (this.facing === 0) this.facing = turning < 0 ? -1 : 1;
    if (this.facing * turning < -1e-12) return crossed === 0 && !containsView(a0, b0, a1, b1, a2, b2) ? 0 : -1;
    return crossed | 8;
  }

  /** Cuts the loaded piece at the three sides of the view and returns its number of corners */
  private clipPiece(): number {
    let count = 3;
    for (let side = 0; side < 3; side++) {
      const { piece, clipped } = this;
      let filled = 0;
      for (let i = 0; i < count; i++) {
        const p = 3 * i;
        const q = 3 * ((i + 1) % count);
        const from = side === 0 ? piece[p] : side === 1 ? piece[p + 1] : 1 - piece[p] - piece[p + 1];
        const to = side === 0 ? piece[q] : side === 1 ? piece[q + 1] : 1 - piece[q] - piece[q + 1];
        if (from >= 0) {
          clipped[filled++] = piece[p];
          clipped[filled++] = piece[p + 1];
          clipped[filled++] = piece[p + 2];
        }
        if ((from > 0 && to < 0) || (from < 0 && to > 0)) {
          const at = from / (from - to);
          clipped[filled++] = piece[p] + at * (piece[q] - piece[p]);
          clipped[filled++] = piece[p + 1] + at * (piece[q + 1] - piece[p + 1]);
          clipped[filled++] = piece[p + 2] + at * (piece[q + 2] - piece[p + 2]);
        }
      }
      this.piece = clipped;
      this.clipped = piece;
      count = filled / 3;
      if (count === 0) break;
    }
    return count;
  }

  /**
   * Bound for the larger of `worst` and the distance of a triangle, starting from a known bound
   * and dividing the triangle until the bound comes close to distances that really occur.
   */
  private byDivision(t: Float64Array, bound: number, worst: number, depth: number): number {
    const { nearest, tree } = this;
    let farthest = 0;
    const candidates = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      tree.nearest(t[3 * k], t[3 * k + 1], t[3 * k + 2], nearest, Infinity, this.hint);
      this.hint = candidates[k] = nearest.triangle;
      farthest = Math.max(farthest, nearest.squaredDistance);
    }
    farthest = Math.sqrt(farthest);
    // The distance to one triangle is a convex function: if all corners lie close to the same
    // triangle, so does everything between them
    const { positions, indices } = this.target;
    for (let k = 0; k < 3; k++) {
      if (k > 0 && candidates[k] === candidates[k - 1]) continue;
      const c = 3 * candidates[k];
      const [i, j, l] = [3 * indices[c], 3 * indices[c + 1], 3 * indices[c + 2]];
      let largest = 0;
      for (let p = 0; p < 9; p += 3) {
        nearest.triangle = -1;
        nearest.squaredDistance = Infinity;
        nearestOnTriangle(
          t[p], t[p + 1], t[p + 2],
          positions[i], positions[i + 1], positions[i + 2],
          positions[j], positions[j + 1], positions[j + 2],
          positions[l], positions[l + 1], positions[l + 2],
          0, nearest,
        );
        largest = Math.max(largest, nearest.squaredDistance);
      }
      bound = Math.min(bound, Math.sqrt(largest));
    }
    bound = Math.min(bound, farthest + farthestFromCorners(t)); // distances cannot grow faster than the way
    if (bound > worst && bound > farthest * 1.02 + 1e-4) bound = Math.min(bound, this.byOverlay(t, true));
    if (bound <= worst) return worst;
    if (depth === MAX_DIVISIONS || bound <= farthest * 1.02 + 1e-4 || ++this.parts > MAX_PARTS) return bound;
    const m = new Float64Array(9);
    for (let k = 0; k < 3; k++) {
      m[k] = (t[k] + t[3 + k]) / 2;
      m[3 + k] = (t[3 + k] + t[6 + k]) / 2;
      m[6 + k] = (t[6 + k] + t[k]) / 2;
    }
    const part = new Float64Array(9);
    const divide = (p: Float64Array, i: number, q: Float64Array, j: number, r: Float64Array, l: number): void => {
      for (let k = 0; k < 3; k++) {
        part[k] = p[i + k];
        part[3 + k] = q[j + k];
        part[6 + k] = r[l + k];
      }
      worst = this.byDivision(part.slice(), bound, worst, depth + 1);
    };
    divide(m, 0, m, 3, m, 6);
    divide(t, 0, m, 0, m, 6);
    divide(m, 0, t, 3, m, 3);
    divide(m, 6, m, 3, t, 6);
    return worst;
  }
}

function loadCorners(positions: Float32Array, indices: Uint32Array, c: number, out: Float64Array): void {
  for (let k = 0; k < 3; k++) {
    const v = 3 * indices[c + k];
    out[3 * k] = positions[v];
    out[3 * k + 1] = positions[v + 1];
    out[3 * k + 2] = positions[v + 2];
  }
}

/** No point of a triangle is farther from its nearest corner than this */
const farthestFromCorners = (t: Float64Array): number =>
  Math.sqrt(Math.max(edgeSquared(t, 0, 3), edgeSquared(t, 3, 6), edgeSquared(t, 6, 0)) / 3);

const edgeSquared = (t: Float64Array, i: number, j: number): number =>
  (t[i] - t[j]) ** 2 + (t[i + 1] - t[j + 1]) ** 2 + (t[i + 2] - t[j + 2]) ** 2;

/** Whether part of the line from (a, b) to (c, d) lies inside the unit triangle a > 0, b > 0, a + b < 1, not just on its border */
function runsThrough(a: number, b: number, c: number, d: number): boolean {
  let from = 0;
  let to = 1;
  for (let side = 0; side < 3; side++) {
    const p = (side === 0 ? a : side === 1 ? b : 1 - a - b) - BORDER;
    const q = (side === 0 ? c : side === 1 ? d : 1 - c - d) - BORDER;
    if (p <= 0 && q <= 0) return false;
    if (p < 0) from = Math.max(from, p / (p - q));
    else if (q < 0) to = Math.min(to, p / (p - q));
  }
  return to - from > 1e-9;
}

/** Whether the triangle, in either orientation, contains the middle of the unit triangle */
function containsView(a0: number, b0: number, a1: number, b1: number, a2: number, b2: number): boolean {
  const m = 1 / 3;
  const u = (a1 - a0) * (m - b0) - (m - a0) * (b1 - b0);
  const v = (a2 - a1) * (m - b1) - (m - a1) * (b2 - b1);
  const w = (a0 - a2) * (m - b2) - (m - a2) * (b0 - b2);
  return (u > 0 && v > 0 && w > 0) || (u < 0 && v < 0 && w < 0);
}
