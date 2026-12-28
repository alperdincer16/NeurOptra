/**
 * Incremental isotropic remeshing after Botsch and Kobbelt (2004): long edges are split, short
 * ones collapsed, flips even out the number of neighbors, and vertices slide over the surface
 * until they are evenly spread. Works in place on a half-edge mesh.
 *
 * Creases and rims are kept: their vertices only slide along them and their corners stay put.
 */
import { NearestPoint, type TriangleTree } from './bvh';
import { nextCorner, NONE, previousCorner } from './connectivity';
import { GeometryError } from './contract';
import type { HalfedgeMesh } from './halfedge';
import { MAX_TRIANGLES } from './validate';

const FREE = 0;
const ON_CREASE = 1;
const FIXED = 2;

/** Edges outside these multiples of the wanted length are split or collapsed */
const TOO_LONG = 4 / 3;
const TOO_SHORT = 4 / 5;

export interface RemeshSetup {
  /** Wanted edge length, for all or per vertex */
  size: number | Float64Array;
  /** One byte per vertex: must stay where it is */
  locked: Uint8Array;
  /** One byte per triangle: may be changed; omitted = all */
  region?: Uint8Array;
  /** One byte per half-edge: lies on a crease that must be kept. Rims always are. */
  crease: Uint8Array;
  /** Surface that free vertices are projected onto; omitted = they stay in the plane of their neighbors */
  surface?: TriangleTree;
  /** Creases and rims of that surface as degenerate triangles (a, b, b) */
  lines?: TriangleTree;
}

export class Remesher {
  readonly mesh: HalfedgeMesh;
  private region: Uint8Array | null;
  private readonly uniform: number;
  private sizes: Float64Array | null;
  private crease: Uint8Array;
  private kind: Uint8Array;
  private readonly surface: TriangleTree | null;
  private readonly lines: TriangleTree | null;
  /** Triangle of the original surface below each vertex, where the next search starts */
  private below: Int32Array;
  private readonly nearest = new NearestPoint();
  private readonly normal = new Float64Array(3);
  private readonly other = new Float64Array(3);

  constructor(mesh: HalfedgeMesh, setup: RemeshSetup) {
    this.mesh = mesh;
    this.region = setup.region ?? null;
    this.uniform = typeof setup.size === 'number' ? setup.size : 0;
    this.sizes = typeof setup.size === 'number' ? null : setup.size.slice();
    this.crease = setup.crease.slice();
    this.surface = setup.surface ?? null;
    this.lines = setup.lines ?? null;
    this.kind = new Uint8Array(mesh.vertexSlots);
    this.below = new Int32Array(mesh.vertexSlots).fill(-1);
    for (let v = 0; v < mesh.vertexSlots; v++) this.kind[v] = setup.locked[v] ? FIXED : this.kindFromCreases(v);
  }

  run(iterations: number): void {
    for (let i = 0; i < iterations; i++) {
      this.splitLongEdges();
      this.collapseShortEdges();
      this.evenOutValences();
      this.relax();
    }
    this.improveAngles();
  }

  /**
   * Adds a vertex that stays at the given place, near a triangle that lies close to it. With
   * `onLine` it becomes part of a crease or rim, otherwise it keeps away from them. Returns NONE
   * where this is not possible without turning a triangle over.
   */
  pin(triangle: number, x: number, y: number, z: number, onLine: boolean): number {
    const { mesh } = this;
    let edge = NONE;
    let least = Infinity;
    const consider = (h: number): void => {
      if (this.isCrease(h) !== onLine || !this.canSplit(h)) return;
      const squared = this.squaredDistanceToEdge(h, x, y, z);
      if (squared >= least) return;
      least = squared;
      edge = h;
    };
    for (let h = 3 * triangle; h < 3 * triangle + 3; h++) {
      consider(h);
      const twin = mesh.twin[h];
      if (twin === NONE) continue;
      consider(nextCorner(twin));
      consider(previousCorner(twin));
    }
    if (edge === NONE) return NONE;
    const v = this.splitInTheMiddle(edge, mesh.from[edge], mesh.to(edge));
    if (!this.moveAllowed(v, x, y, z, 0)) return NONE;
    mesh.positions[3 * v] = x;
    mesh.positions[3 * v + 1] = y;
    mesh.positions[3 * v + 2] = z;
    this.kind[v] = FIXED;
    return v;
  }

  /** Works only on the triangles up to `rings` rings away from some vertices */
  refresh(vertices: number[], rings: number, iterations: number): void {
    const { mesh, region } = this;
    // Triangles that are added on the way can take the place of removed ones
    const near = Uint8Array.from({ length: mesh.triangleSlots }, (_, t) => (mesh.exists(t) ? 0 : 1));
    let front = vertices;
    for (let ring = 0; ring < rings; ring++) {
      const next: number[] = [];
      for (const v of front) {
        const start = mesh.out[v];
        let h = start;
        do {
          const triangle = Math.floor(h / 3);
          if (near[triangle] === 0 && this.isEditable(h)) {
            near[triangle] = 1;
            next.push(mesh.to(h), mesh.apex(h));
          }
          h = mesh.turn(h);
        } while (h !== NONE && h !== start);
      }
      front = next;
    }
    this.region = near;
    this.run(iterations);
    this.region = region;
  }

  // ---- classification ---------------------------------------------------------------

  private isCrease(h: number): boolean {
    return this.mesh.twin[h] === NONE || this.crease[h] === 1;
  }

  private isEditable(h: number): boolean {
    const { region } = this;
    if (!region) return true;
    const triangle = Math.floor(h / 3);
    return triangle >= region.length || region[triangle] === 1;
  }

  /** Whether the triangle exists and may be changed */
  private isActive(triangle: number): boolean {
    return this.mesh.exists(triangle) && this.isEditable(3 * triangle);
  }

  /** Whether both triangles of the edge may be changed */
  private isInside(h: number): boolean {
    const twin = this.mesh.twin[h];
    return this.isEditable(h) && (twin === NONE || this.isEditable(twin));
  }

  private kindFromCreases(v: number): number {
    const { mesh } = this;
    const start = mesh.out[v];
    if (start === NONE) return FIXED;
    const p = mesh.positions;
    let count = 0;
    const directions = [0, 0, 0, 0, 0, 0];
    const add = (w: number): void => {
      if (count < 2) {
        const [x, y, z] = [p[3 * w] - p[3 * v], p[3 * w + 1] - p[3 * v + 1], p[3 * w + 2] - p[3 * v + 2]];
        const length = Math.hypot(x, y, z) || 1;
        directions[3 * count] = x / length;
        directions[3 * count + 1] = y / length;
        directions[3 * count + 2] = z / length;
      }
      count++;
    };
    let h = start;
    do {
      if (this.isCrease(h)) add(mesh.to(h));
      const following = mesh.turn(h);
      if (following === NONE) add(mesh.apex(h));
      h = following;
    } while (h !== NONE && h !== start);
    if (count === 0) return FREE;
    if (count !== 2) return FIXED;
    const [ax, ay, az, bx, by, bz] = directions;
    // a corner where the line turns by more than 45 degrees
    return ax * bx + ay * by + az * bz > -Math.SQRT1_2 ? FIXED : ON_CREASE;
  }

  private wanted(a: number, b: number): number {
    return this.sizes ? (this.sizes[a] + this.sizes[b]) / 2 : this.uniform;
  }

  private squaredDistanceToEdge(h: number, x: number, y: number, z: number): number {
    const p = this.mesh.positions;
    const a = 3 * this.mesh.from[h];
    const b = 3 * this.mesh.to(h);
    const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const along = ((x - p[a]) * ux + (y - p[a + 1]) * uy + (z - p[a + 2]) * uz) / (ux * ux + uy * uy + uz * uz || 1);
    const s = Math.max(0, Math.min(1, along));
    return (p[a] + s * ux - x) ** 2 + (p[a + 1] + s * uy - y) ** 2 + (p[a + 2] + s * uz - z) ** 2;
  }

  private squaredLength(a: number, b: number): number {
    const p = this.mesh.positions;
    const x = p[3 * a] - p[3 * b];
    const y = p[3 * a + 1] - p[3 * b + 1];
    const z = p[3 * a + 2] - p[3 * b + 2];
    return x * x + y * y + z * z;
  }

  // ---- editing steps ----------------------------------------------------------------

  /**
   * Splits edges in the middle until none is too long. Always the longest edge of both triangles
   * next to it is taken (longest-edge bisection after Rivara), since triangles would otherwise
   * become ever thinner and never short enough.
   */
  private splitLongEdges(): void {
    const { mesh } = this;
    // Triangles added on the way are visited, too
    for (let triangle = 0; triangle < mesh.triangleSlots; triangle++) {
      while (this.isActive(triangle) && this.hasLongEdge(triangle)) {
        const h = this.edgeToSplit(triangle);
        if (h === NONE) break;
        if (mesh.triangleSlots >= MAX_TRIANGLES) throw new GeometryError('too_large', 'This edge length would create too many triangles. Choose a larger one.');
        this.splitInTheMiddle(h, mesh.from[h], mesh.to(h));
      }
    }
  }

  private hasLongEdge(triangle: number): boolean {
    const { mesh } = this;
    for (let h = 3 * triangle; h < 3 * triangle + 3; h++) {
      const a = mesh.from[h];
      const b = mesh.to(h);
      const limit = TOO_LONG * this.wanted(a, b);
      if (this.squaredLength(a, b) > limit * limit && this.canSplit(h)) return true;
    }
    return false;
  }

  /** Follows longer and longer edges from triangle to triangle to one that is the longest on both sides; NONE if it must stay */
  private edgeToSplit(triangle: number): number {
    const { mesh } = this;
    let h = this.longestEdge(triangle);
    while (h !== NONE) {
      const length = this.squaredLength(mesh.from[h], mesh.to(h));
      if (length <= this.fixedLength((h / 3) | 0)) return NONE;
      const twin = mesh.twin[h];
      if (twin === NONE) return h;
      const beyond = (twin / 3) | 0;
      const next = this.longestEdge(beyond);
      if (this.squaredLength(mesh.from[next], mesh.to(next)) <= length) return length > this.fixedLength(beyond) ? h : NONE;
      h = next;
    }
    return NONE;
  }

  private longestEdge(triangle: number): number {
    let longest = NONE;
    let length = -1;
    for (let h = 3 * triangle; h < 3 * triangle + 3; h++) {
      const squared = this.squaredLength(this.mesh.from[h], this.mesh.to(h));
      if (squared <= length || !this.canSplit(h)) continue;
      length = squared;
      longest = h;
    }
    return longest;
  }

  /**
   * Squared length up to which the other edges of a triangle stay whole because one edge must.
   * With less than two thirds of that edge, the splitting beside it would never end.
   */
  private fixedLength(triangle: number): number {
    let length = 0;
    for (let h = 3 * triangle; h < 3 * triangle + 3; h++) {
      if (!this.canSplit(h)) length = Math.max(length, this.squaredLength(this.mesh.from[h], this.mesh.to(h)));
    }
    return 0.75 * 0.75 * length;
  }

  private canSplit(h: number): boolean {
    return this.isInside(h) && !this.isPinned(h);
  }

  /** A rim edge along a cut is joined to another part of the surface later and must stay whole */
  private isPinned(h: number): boolean {
    const { mesh, pinned } = this;
    if (mesh.twin[h] !== NONE || pinned === null) return false;
    const a = mesh.from[h];
    const b = mesh.to(h);
    return a < pinned.length && b < pinned.length && pinned[a] === 1 && pinned[b] === 1;
  }

  /** Vertices on a cut through the original surface; set by the caller when there are any */
  pinned: Uint8Array | null = null;

  private splitInTheMiddle(h: number, a: number, b: number): number {
    const { mesh } = this;
    const p = mesh.positions;
    const v = mesh.addVertex((p[3 * a] + p[3 * b]) / 2, (p[3 * a + 1] + p[3 * b + 1]) / 2, (p[3 * a + 2] + p[3 * b + 2]) / 2);
    const onCrease = this.isCrease(h);
    const second = mesh.split(h, v);
    if (v >= this.kind.length) this.growVertices();
    if (second >= this.crease.length || mesh.from.length > this.crease.length) this.crease = grown(this.crease, mesh.from.length);
    this.kind[v] = onCrease ? ON_CREASE : FREE;
    this.below[v] = this.below[a];
    if (this.sizes) this.sizes[v] = (this.sizes[a] + this.sizes[b]) / 2;
    // half-edges h, second and their twins lie on the old edge, the two or four new ones do not
    const flag = onCrease ? 1 : 0;
    this.copyFlag(nextCorner(second));
    this.crease[previousCorner(second)] = 0;
    this.crease[mesh.twin[previousCorner(second)]] = 0;
    this.crease[second] = flag;
    this.crease[h] = flag;
    const twin = mesh.twin[h];
    if (twin !== NONE) {
      this.crease[twin] = flag;
      this.crease[mesh.twin[second]] = flag;
      this.copyFlag(nextCorner(twin));
      this.crease[previousCorner(twin)] = 0;
      this.crease[mesh.twin[previousCorner(twin)]] = 0;
    }
    return v;
  }

  private copyFlag(h: number): void {
    const twin = this.mesh.twin[h];
    this.crease[h] = twin === NONE ? 1 : this.crease[twin];
  }

  private growVertices(): void {
    const capacity = this.mesh.out.length;
    this.kind = grown(this.kind, capacity);
    const below = new Int32Array(capacity).fill(-1);
    below.set(this.below);
    this.below = below;
    if (this.sizes) {
      const sizes = new Float64Array(capacity);
      sizes.set(this.sizes);
      this.sizes = sizes;
    }
  }

  private collapseShortEdges(): void {
    const { mesh } = this;
    for (let triangle = 0; triangle < mesh.triangleSlots; triangle++) {
      for (let h = 3 * triangle; h < 3 * triangle + 3 && this.isActive(triangle); h++) {
        const twin = mesh.twin[h];
        if ((twin !== NONE && twin < h) || !this.isInside(h)) continue;
        const a = mesh.from[h];
        const b = mesh.to(h);
        const limit = TOO_SHORT * this.wanted(a, b);
        if (this.squaredLength(a, b) >= limit * limit) continue;
        if (!this.tryCollapse(h) && twin !== NONE) this.tryCollapse(twin);
      }
    }
  }

  /** Merges the origin of h into its end if the kinds of both vertices and the shape allow it */
  private tryCollapse(h: number): boolean {
    const { mesh, kind } = this;
    const a = mesh.from[h];
    const b = mesh.to(h);
    if (kind[a] === FIXED) return false;
    if (kind[a] === ON_CREASE && !this.isCrease(h)) return false;
    if (mesh.isRim(a) && mesh.twin[h] !== NONE) return false;
    const p = mesh.positions;
    let x = p[3 * b];
    let y = p[3 * b + 1];
    let z = p[3 * b + 2];
    if (kind[a] === kind[b]) {
      x = (x + p[3 * a]) / 2;
      y = (y + p[3 * a + 1]) / 2;
      z = (z + p[3 * a + 2]) / 2;
    }
    if (!mesh.canCollapse(h)) return false;
    if (!this.fanAllows(a, b, x, y, z) || (kind[a] === kind[b] && !this.fanAllows(b, a, x, y, z))) return false;
    const sides = [mesh.twin[nextCorner(h)], mesh.twin[previousCorner(h)]];
    const twin = mesh.twin[h];
    const twinSides = twin === NONE ? [] : [mesh.twin[nextCorner(twin)], mesh.twin[previousCorner(twin)]];
    mesh.collapse(h);
    for (const [p1, q1] of [sides, twinSides]) {
      if (p1 === undefined || p1 === NONE || q1 === NONE) continue;
      const flag = this.crease[p1] | this.crease[q1];
      this.crease[p1] = flag;
      this.crease[q1] = flag;
    }
    p[3 * b] = x;
    p[3 * b + 1] = y;
    p[3 * b + 2] = z;
    return true;
  }

  /**
   * Whether the triangles around `center` keep their direction and get no edge that would be
   * split again when `center` moves to (x, y, z). Triangles that contain `leaving` disappear.
   */
  private fanAllows(center: number, leaving: number, x: number, y: number, z: number): boolean {
    const { mesh, normal, other } = this;
    const p = mesh.positions;
    const start = mesh.out[center];
    let h = start;
    do {
      const v = mesh.to(h);
      const w = mesh.apex(h);
      h = mesh.turn(h);
      if (v !== leaving) {
        const limit = TOO_LONG * this.wanted(center, v);
        if ((p[3 * v] - x) ** 2 + (p[3 * v + 1] - y) ** 2 + (p[3 * v + 2] - z) ** 2 > limit * limit) return false;
      }
      if (v === leaving || w === leaving) continue;
      const c = 3 * center;
      const before = normalOf(p, p[c], p[c + 1], p[c + 2], 3 * v, 3 * w, normal);
      const after = normalOf(p, x, y, z, 3 * v, 3 * w, other);
      if (!(after > 1e-3 * this.squaredLength(v, w))) return false;
      if (before > 0 && dot(normal, other) < 0.5 * before * after) return false;
    } while (h !== NONE && h !== start);
    return true;
  }

  /** Flips edges so that vertices get six neighbors, or four at a rim */
  private evenOutValences(): void {
    const { mesh } = this;
    const valence = new Int32Array(mesh.vertexSlots); // counted when first needed
    const excess = (v: number): number => {
      if (valence[v] === 0) valence[v] = mesh.valence(v);
      return valence[v] - (mesh.isRim(v) ? 4 : 6);
    };
    for (let pass = 0; pass < 2; pass++) {
      this.flipEdges(
        (a, b, c, d) => {
          const [i, j, k, l] = [excess(a), excess(b), excess(c), excess(d)];
          return Math.abs(i - 1) + Math.abs(j - 1) + Math.abs(k + 1) + Math.abs(l + 1) < Math.abs(i) + Math.abs(j) + Math.abs(k) + Math.abs(l);
        },
        (a, b, c, d) => {
          valence[a]--;
          valence[b]--;
          valence[c]++;
          valence[d]++;
        },
      );
    }
  }

  /** Flips edges, without moving anything, wherever that makes the smallest angle of the two triangles larger */
  improveAngles(): void {
    for (let pass = 0; pass < 5; pass++) {
      const flips = this.flipEdges(
        (a, b, c, d) => Math.max(this.largestCosine(c, d, b), this.largestCosine(d, c, a)) < Math.max(this.largestCosine(a, b, c), this.largestCosine(b, a, d)) - 1e-3,
      );
      if (flips === 0) break;
    }
  }

  /**
   * Replaces the edge between triangles abc and bad by the one from c to d wherever `improves`
   * asks for it and the surface keeps its shape. Returns how many were replaced.
   */
  private flipEdges(improves: (a: number, b: number, c: number, d: number) => boolean, onFlip?: (a: number, b: number, c: number, d: number) => void): number {
    const { mesh } = this;
    let flips = 0;
    for (let triangle = 0; triangle < mesh.triangleSlots; triangle++) {
      if (!this.isActive(triangle)) continue;
      for (let h = 3 * triangle; h < 3 * triangle + 3; h++) {
        const twin = mesh.twin[h];
        if (twin === NONE || twin < h || this.crease[h] === 1 || !this.isInside(h)) continue;
        const a = mesh.from[h];
        const b = mesh.to(h);
        const c = mesh.apex(h);
        const d = mesh.apex(twin);
        if (!improves(a, b, c, d) || !this.flipKeepsShape(a, b, c, d) || !mesh.canFlip(h)) continue;
        this.flip(h);
        onFlip?.(a, b, c, d);
        flips++;
      }
    }
    return flips;
  }

  /** Cosine of the smallest angle */
  private largestCosine(a: number, b: number, c: number): number {
    const ab = this.squaredLength(a, b);
    const bc = this.squaredLength(b, c);
    const ca = this.squaredLength(c, a);
    // the smallest angle lies opposite the shortest side
    const shortest = Math.min(ab, bc, ca);
    const product = shortest === ab ? bc * ca : shortest === bc ? ca * ab : ab * bc;
    return (ab + bc + ca - 2 * shortest) / (2 * Math.sqrt(product) || 1e-300);
  }

  private flip(h: number): void {
    const { mesh } = this;
    const twin = mesh.twin[h];
    mesh.flip(h);
    this.crease[h] = 0;
    this.crease[twin] = 0;
    this.copyFlag(nextCorner(h));
    this.copyFlag(previousCorner(h));
    this.copyFlag(nextCorner(twin));
    this.copyFlag(previousCorner(twin));
  }

  /** Whether triangles cdb and dca instead of abc and bad lie close to the same surface and are well shaped */
  private flipKeepsShape(a: number, b: number, c: number, d: number): boolean {
    const p = this.mesh.positions;
    const { normal, other } = this;
    const first = normalOf(p, p[3 * a], p[3 * a + 1], p[3 * a + 2], 3 * b, 3 * c, normal);
    const second = normalOf(p, p[3 * b], p[3 * b + 1], p[3 * b + 2], 3 * a, 3 * d, other);
    if (first > 0 && second > 0 && dot(normal, other) < 0.7 * first * second) return false;
    const [mx, my, mz] = [normal[0] + other[0], normal[1] + other[1], normal[2] + other[2]];
    const mean = Math.sqrt(mx * mx + my * my + mz * mz);
    if (!(mean > 0)) return false;
    const smallest = 0.05 * this.squaredLength(c, d);
    for (const [s, t] of [[d, b], [a, d]]) {
      // triangles c-d-b and c-a-d
      const size = normalOf(p, p[3 * c], p[3 * c + 1], p[3 * c + 2], 3 * s, 3 * t, other);
      if (!(size > smallest)) return false;
      if (other[0] * mx + other[1] * my + other[2] * mz < 0.7 * size * mean) return false;
    }
    return true;
  }

  /** Moves vertices towards the middle of their neighbors within the surface */
  private relax(): void {
    const { mesh, kind } = this;
    const p = mesh.positions;
    for (let v = 0; v < mesh.vertexSlots; v++) {
      if (mesh.out[v] === NONE || kind[v] === FIXED || !this.isEditable(mesh.out[v])) continue;
      if (kind[v] === ON_CREASE) this.relaxAlongCrease(v);
      else this.relaxOnSurface(v, p);
    }
  }

  private relaxOnSurface(v: number, p: Float64Array): void {
    const { mesh, normal, nearest } = this;
    const c = 3 * v;
    let nx = 0;
    let ny = 0;
    let nz = 0;
    let x = 0;
    let y = 0;
    let z = 0;
    let total = 0;
    const start = mesh.out[v];
    let h = start;
    do {
      const a = 3 * mesh.to(h);
      const b = 3 * mesh.apex(h);
      const doubled = normalOf(p, p[c], p[c + 1], p[c + 2], a, b, normal);
      nx += normal[0];
      ny += normal[1];
      nz += normal[2];
      // triangles that are too large for their place pull more strongly
      const size = this.sizes ? this.sizes[a / 3] + this.sizes[b / 3] + this.sizes[v] : 1;
      const weight = doubled / (size * size);
      x += weight * (p[c] + p[a] + p[b]);
      y += weight * (p[c + 1] + p[a + 1] + p[b + 1]);
      z += weight * (p[c + 2] + p[a + 2] + p[b + 2]);
      total += 3 * weight;
      h = mesh.turn(h);
    } while (h !== start && h !== NONE);
    const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(length > 0) || !(total > 0)) return;
    nx /= length;
    ny /= length;
    nz /= length;
    x = x / total - p[c];
    y = y / total - p[c + 1];
    z = z / total - p[c + 2];
    const along = x * nx + y * ny + z * nz;
    x += p[c] - along * nx;
    y += p[c + 1] - along * ny;
    z += p[c + 2] - along * nz;
    if (this.surface) {
      this.surface.nearest(x, y, z, nearest, Infinity, this.below[v]);
      if (!this.facesSameWay(nearest.triangle, nx, ny, nz)) return; // the other side of a thin wall
      this.below[v] = nearest.triangle;
      x = nearest.x;
      y = nearest.y;
      z = nearest.z;
    }
    if (this.moveAllowed(v, x, y, z)) {
      p[c] = x;
      p[c + 1] = y;
      p[c + 2] = z;
    }
  }

  private facesSameWay(triangle: number, nx: number, ny: number, nz: number): boolean {
    const { positions, indices } = this.surface!.mesh;
    const a = 3 * indices[3 * triangle];
    const size = normalOf(positions, positions[a], positions[a + 1], positions[a + 2], 3 * indices[3 * triangle + 1], 3 * indices[3 * triangle + 2], this.other);
    return size === 0 || this.other[0] * nx + this.other[1] * ny + this.other[2] * nz > 0;
  }

  private relaxAlongCrease(v: number): void {
    const { mesh, nearest } = this;
    const p = mesh.positions;
    let a = NONE;
    let b = NONE;
    const start = mesh.out[v];
    let h = start;
    do {
      if (this.isCrease(h)) [a, b] = [mesh.to(h), a];
      const following = mesh.turn(h);
      if (following === NONE) [a, b] = [mesh.apex(h), a];
      h = following;
    } while (h !== NONE && h !== start);
    if (a === NONE || b === NONE) return;
    const tx = p[3 * b] - p[3 * a];
    const ty = p[3 * b + 1] - p[3 * a + 1];
    const tz = p[3 * b + 2] - p[3 * a + 2];
    const squared = tx * tx + ty * ty + tz * tz;
    if (!(squared > 0)) return;
    const c = 3 * v;
    const along =
      (((p[3 * a] + p[3 * b]) / 2 - p[c]) * tx + ((p[3 * a + 1] + p[3 * b + 1]) / 2 - p[c + 1]) * ty + ((p[3 * a + 2] + p[3 * b + 2]) / 2 - p[c + 2]) * tz) / squared;
    let x = p[c] + along * tx;
    let y = p[c + 1] + along * ty;
    let z = p[c + 2] + along * tz;
    if (this.lines) {
      this.lines.nearest(x, y, z, nearest);
      x = nearest.x;
      y = nearest.y;
      z = nearest.z;
    }
    if (this.moveAllowed(v, x, y, z)) {
      p[c] = x;
      p[c + 1] = y;
      p[c + 2] = z;
    }
  }

  /** Whether all triangles around v keep some height and turn by no more than the angle with the given cosine */
  private moveAllowed(v: number, x: number, y: number, z: number, cosine = 0.5): boolean {
    const { mesh, normal, other } = this;
    const p = mesh.positions;
    const c = 3 * v;
    const start = mesh.out[v];
    let h = start;
    do {
      const a = 3 * mesh.to(h);
      const b = 3 * mesh.apex(h);
      const before = normalOf(p, p[c], p[c + 1], p[c + 2], a, b, normal);
      const after = normalOf(p, x, y, z, a, b, other);
      if (after < 0.1 * before || (before > 0 && dot(normal, other) < cosine * before * after)) return false;
      h = mesh.turn(h);
    } while (h !== start && h !== NONE);
    return true;
  }
}

function grown(array: Uint8Array, capacity: number): Uint8Array {
  const next = new Uint8Array(capacity);
  next.set(array.subarray(0, capacity));
  return next;
}

/** Normal of the triangle from (x, y, z) to the points at offsets b and c, not normalized; returns its length */
function normalOf(p: Float64Array | Float32Array, x: number, y: number, z: number, b: number, c: number, out: Float64Array): number {
  const ux = p[b] - x;
  const uy = p[b + 1] - y;
  const uz = p[b + 2] - z;
  const vx = p[c] - x;
  const vy = p[c + 1] - y;
  const vz = p[c + 2] - z;
  out[0] = uy * vz - uz * vy;
  out[1] = uz * vx - ux * vz;
  out[2] = ux * vy - uy * vx;
  return Math.sqrt(out[0] * out[0] + out[1] * out[1] + out[2] * out[2]);
}

const dot = (a: Float64Array, b: Float64Array): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
