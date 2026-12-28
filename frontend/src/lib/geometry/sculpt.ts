/**
 * Sculpting brushes. A stroke works on its own copy of the vertex positions; triangles and
 * vertices are never added or split, so closed surfaces stay closed.
 *
 * What one dab does at full strength, at the center of the brush:
 *   draw, inflate  raise the surface by a tenth of the radius
 *   flatten        moves it onto the area-weighted plane of the brush region
 *   smooth         blurs it like a Gaussian with a standard deviation of a fifth of the radius
 *   pinch          pulls it a quarter of the way to the center, along the surface
 *   grab           follows the pointer
 * All of these are defined by the size of the brush, not by the size of the triangles.
 */
import { isCollapsed, NONE } from './connectivity';
import type { BeginSculpt, MeshTopology, SculptBrush, SculptStroke } from './contract';
import { floodOf, type SphereFlood } from './flood';
import type { MeshData, Vec3 } from './mesh';
import { normalizeAt, normalsOf } from './normals';
import { findSeams } from './seams';
import { adoptTopology, buildTopology } from './topology';

const RAISE_PER_DAB = 0.1;
const PINCH_PER_DAB = 0.25;
const SMOOTHING_SIGMA = 0.2;
/** Stages of the smoothing integrator; s stages do the work of s(s + 1) / 2 plain passes */
const MAX_SMOOTHING_STAGES = 18;
/** Largest share of the way to its neighbors' average a vertex goes in a plain pass; 1 would oscillate */
const DAMPED_PASS = 0.6;

const NOTHING = new Uint32Array(0);

export const beginSculpt: BeginSculpt = (topology, brush, mask) => {
  const seams = seamsOf(topology);
  return seams ? new StrokeAcrossSeams(topology, seams, brush, mask) : new Stroke(topology, brush, mask);
};

class Stroke implements SculptStroke {
  readonly positions: Float32Array;
  readonly normals: Float32Array;

  private readonly topology: MeshTopology;
  private readonly brush: SculptBrush;
  private readonly mask: Uint8Array | undefined;
  private readonly start: Float32Array;
  private readonly flood: SphereFlood;
  private readonly strength: number;

  /** Vertices of the current dab with their weights and planned movement (xyz per vertex) */
  private region: Uint32Array = NOTHING;
  private weights = new Float64Array(0);
  private movement = new Float64Array(0);
  private count = 0;
  /** Set once `grab` has caught its vertices */
  private caught = false;

  private readonly touchedStamp: Uint32Array;
  private readonly localIndex: Uint32Array;
  private stamp = 0;
  private touched: Uint32Array = new Uint32Array(1024);
  private readonly smoothing: Smoothing;

  constructor(topology: MeshTopology, brush: SculptBrush, mask?: Uint8Array) {
    const { mesh } = topology;
    this.topology = topology;
    this.brush = { ...brush };
    this.mask = mask;
    this.start = mesh.positions;
    this.positions = mesh.positions.slice();
    this.normals = normalsOf(mesh).slice();
    this.flood = floodOf(topology);
    this.strength = Math.min(1, Math.max(0, brush.strength));
    const vertices = mesh.positions.length / 3;
    this.touchedStamp = new Uint32Array(vertices);
    this.localIndex = new Uint32Array(vertices);
    this.smoothing = new Smoothing(topology, this.localIndex);
  }

  /** Returns every vertex whose position or normal changed */
  dab(input: { center: Vec3; seedTriangle: number; delta?: Vec3 }): Uint32Array {
    const { tool, radiusMm } = this.brush;
    if (this.strength === 0 || !(radiusMm > 0) || !input.center.every(Number.isFinite)) return NOTHING;
    if (tool === 'grab') {
      if (!this.caught) {
        this.gather(input.center, input.seedTriangle);
        this.caught = this.count > 0;
      }
      const { delta } = input;
      if (!delta || !delta.every(Number.isFinite)) return NOTHING;
      this.moveTogether(delta[0], delta[1], delta[2], this.strength);
      return this.apply();
    }
    this.gather(input.center, input.seedTriangle);
    if (this.count === 0) return NOTHING;
    const sign = this.brush.invert ? -1 : 1;
    switch (tool) {
      case 'draw': {
        const { normal } = this.fitPlane();
        const height = sign * this.strength * RAISE_PER_DAB * radiusMm;
        this.moveTogether(normal[0], normal[1], normal[2], height);
        break;
      }
      case 'inflate':
        this.planInflate(sign * this.strength * RAISE_PER_DAB * radiusMm);
        break;
      case 'flatten':
        this.planFlatten();
        break;
      case 'pinch':
        this.planPinch(input.center, sign * this.strength * PINCH_PER_DAB);
        break;
      case 'smooth':
        this.smoothing.run(
          this.positions,
          this.region,
          this.weights,
          this.count,
          (this.strength * (SMOOTHING_SIGMA * radiusMm) ** 2) / 2,
          this.movement,
        );
        break;
    }
    return this.apply();
  }

  finish(): MeshData {
    const mesh = { positions: this.positions.slice(), indices: this.topology.mesh.indices.slice() };
    adoptTopology(this.topology, mesh);
    return mesh;
  }

  /** Collects the movable vertices under the brush and their weights */
  private gather(center: Vec3, seedTriangle: number): void {
    const { radiusMm, falloff } = this.brush;
    const { flood, mask } = this;
    flood.run(this.positions, seedTriangle, center[0], center[1], center[2], radiusMm);
    if (this.region.length < flood.vertexCount) {
      const capacity = Math.min(this.positions.length / 3, 2 * flood.vertexCount);
      this.region = new Uint32Array(capacity);
      this.weights = new Float64Array(capacity);
      this.movement = new Float64Array(3 * capacity);
    }
    this.count = 0;
    const scale = 1 / (radiusMm * radiusMm);
    for (let i = 0; i < flood.vertexCount; i++) {
      const v = flood.vertices[i];
      if (mask && !mask[v]) continue;
      const squared = Math.min(1, flood.squaredDistances[i] * scale);
      let weight = 1;
      if (falloff === 'sphere') {
        weight = Math.sqrt(1 - squared);
      } else if (falloff !== 'constant') {
        const closeness = 1 - Math.sqrt(squared);
        weight = falloff === 'linear' ? closeness : closeness * closeness * (3 - 2 * closeness);
      }
      if (weight <= 0) continue;
      this.region[this.count] = v;
      this.weights[this.count++] = weight;
    }
  }

  /** Area-weighted plane through the triangles under the brush */
  private fitPlane(): { center: Vec3; normal: Vec3 } {
    const { flood, positions } = this;
    const { indices } = this.topology.mesh;
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let area = 0;
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (let i = 0; i < flood.triangleCount; i++) {
      const t = 3 * flood.triangles[i];
      const a = 3 * indices[t];
      const b = 3 * indices[t + 1];
      const d = 3 * indices[t + 2];
      const ux = positions[b] - positions[a];
      const uy = positions[b + 1] - positions[a + 1];
      const uz = positions[b + 2] - positions[a + 2];
      const vx = positions[d] - positions[a];
      const vy = positions[d + 1] - positions[a + 1];
      const vz = positions[d + 2] - positions[a + 2];
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const doubled = Math.sqrt(nx * nx + ny * ny + nz * nz);
      sx += nx;
      sy += ny;
      sz += nz;
      area += doubled;
      cx += doubled * (positions[a] + positions[b] + positions[d]);
      cy += doubled * (positions[a + 1] + positions[b + 1] + positions[d + 1]);
      cz += doubled * (positions[a + 2] + positions[b + 2] + positions[d + 2]);
    }
    const length = Math.sqrt(sx * sx + sy * sy + sz * sz);
    if (!(area > 0) || !(length > 1e-9 * area)) return { center: [0, 0, 0], normal: [0, 0, 0] };
    return {
      center: [cx / (3 * area), cy / (3 * area), cz / (3 * area)],
      normal: [sx / length, sy / length, sz / length],
    };
  }

  private moveTogether(x: number, y: number, z: number, amount: number): void {
    const { movement, weights } = this;
    for (let i = 0; i < this.count; i++) {
      const w = amount * weights[i];
      movement[3 * i] = x * w;
      movement[3 * i + 1] = y * w;
      movement[3 * i + 2] = z * w;
    }
  }

  private planInflate(amount: number): void {
    const { movement, weights, region, normals } = this;
    for (let i = 0; i < this.count; i++) {
      const v = 3 * region[i];
      const w = amount * weights[i];
      movement[3 * i] = normals[v] * w;
      movement[3 * i + 1] = normals[v + 1] * w;
      movement[3 * i + 2] = normals[v + 2] * w;
    }
  }

  private planFlatten(): void {
    const { center, normal } = this.fitPlane();
    const { movement, weights, region, positions, strength } = this;
    for (let i = 0; i < this.count; i++) {
      const v = 3 * region[i];
      const height =
        (positions[v] - center[0]) * normal[0] +
        (positions[v + 1] - center[1]) * normal[1] +
        (positions[v + 2] - center[2]) * normal[2];
      const w = -height * strength * weights[i];
      movement[3 * i] = normal[0] * w;
      movement[3 * i + 1] = normal[1] * w;
      movement[3 * i + 2] = normal[2] * w;
    }
  }

  private planPinch(center: Vec3, amount: number): void {
    const { normal } = this.fitPlane();
    const { movement, weights, region, positions } = this;
    for (let i = 0; i < this.count; i++) {
      const v = 3 * region[i];
      const dx = center[0] - positions[v];
      const dy = center[1] - positions[v + 1];
      const dz = center[2] - positions[v + 2];
      const height = dx * normal[0] + dy * normal[1] + dz * normal[2];
      const w = amount * weights[i];
      movement[3 * i] = (dx - height * normal[0]) * w;
      movement[3 * i + 1] = (dy - height * normal[1]) * w;
      movement[3 * i + 2] = (dz - height * normal[2]) * w;
    }
  }

  /** Moves the vertices, enforces the depth limit and refreshes the normals around them */
  private apply(): Uint32Array {
    const { positions, start, region, movement } = this;
    const limit = this.brush.maxDepthMm > 0 ? this.brush.maxDepthMm : Infinity;
    this.stamp++;
    if (this.touched.length < this.count) this.touched = new Uint32Array(2 * this.count);
    let moved = 0;
    for (let i = 0; i < this.count; i++) {
      const v = 3 * region[i];
      let x = positions[v] + movement[3 * i];
      let y = positions[v + 1] + movement[3 * i + 1];
      let z = positions[v + 2] + movement[3 * i + 2];
      const dx = x - start[v];
      const dy = y - start[v + 1];
      const dz = z - start[v + 2];
      const depth = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (depth > limit) {
        const scale = limit / depth;
        x = start[v] + dx * scale;
        y = start[v + 1] + dy * scale;
        z = start[v + 2] + dz * scale;
      }
      x = Math.fround(x);
      y = Math.fround(y);
      z = Math.fround(z);
      if (x === positions[v] && y === positions[v + 1] && z === positions[v + 2]) continue;
      positions[v] = x;
      positions[v + 1] = y;
      positions[v + 2] = z;
      this.touched[moved++] = region[i];
      this.touchedStamp[region[i]] = this.stamp;
    }
    return this.touched.subarray(0, this.updateNormals(moved));
  }

  /** Recomputes the normals of the moved vertices and their neighbors; returns how many vertices that are */
  private updateNormals(moved: number): number {
    const { positions, normals, touchedStamp, stamp } = this;
    const { vertexTriangleOffsets, vertexTriangles, vertexNeighborOffsets, vertexNeighbors, mesh } = this.topology;
    const { indices } = mesh;
    let count = moved;
    for (let i = 0; i < moved; i++) {
      const v = this.touched[i];
      for (let n = vertexNeighborOffsets[v]; n < vertexNeighborOffsets[v + 1]; n++) {
        const neighbor = vertexNeighbors[n];
        if (touchedStamp[neighbor] === stamp) continue;
        touchedStamp[neighbor] = stamp;
        if (count === this.touched.length) {
          const larger = new Uint32Array(2 * count);
          larger.set(this.touched);
          this.touched = larger;
        }
        this.touched[count++] = neighbor;
      }
    }
    for (let i = 0; i < count; i++) {
      const v = this.touched[i];
      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (let n = vertexTriangleOffsets[v]; n < vertexTriangleOffsets[v + 1]; n++) {
        const t = 3 * vertexTriangles[n];
        const a = 3 * indices[t];
        const b = 3 * indices[t + 1];
        const d = 3 * indices[t + 2];
        const ux = positions[b] - positions[a];
        const uy = positions[b + 1] - positions[a + 1];
        const uz = positions[b + 2] - positions[a + 2];
        const vx = positions[d] - positions[a];
        const vy = positions[d + 1] - positions[a + 1];
        const vz = positions[d + 2] - positions[a + 2];
        sx += uy * vz - uz * vy;
        sy += uz * vx - ux * vz;
        sz += ux * vy - uy * vx;
      }
      normals[3 * v] = sx;
      normals[3 * v + 1] = sy;
      normals[3 * v + 2] = sz;
      normalizeAt(normals, 3 * v);
    }
    return count;
  }
}

/** Vertices that share their places along the seams of a surface */
interface Seams {
  /** The surface with one vertex for each place, which bears the number of one of them */
  readonly joined: MeshTopology;
  readonly vertexOf: Uint32Array;
  /** The next vertex at the same place, going around in a ring */
  readonly next: Uint32Array;
}

const knownSeams = new WeakMap<Uint32Array, Seams | null>();

function seamsOf({ mesh, triangleEdges, triangleNeighbors }: MeshTopology): Seams | null {
  let seams = knownSeams.get(triangleEdges);
  if (seams === undefined) {
    const vertexOf = triangleNeighbors.includes(NONE) ? findSeams(mesh) : null;
    seams = null;
    if (vertexOf) {
      const next = Uint32Array.from(vertexOf, (_, v) => v);
      vertexOf.forEach((first, v) => {
        if (first !== v) [next[v], next[first]] = [next[first], v];
      });
      seams = { joined: buildTopology({ positions: mesh.positions, indices: mesh.indices.map((v) => vertexOf[v]) }), vertexOf, next };
    }
    knownSeams.set(triangleEdges, seams);
  }
  return seams;
}

/** A stroke on a surface whose triangles or patches have vertices of their own: those at one place move together */
class StrokeAcrossSeams implements SculptStroke {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  private readonly stroke: Stroke;

  constructor(
    private readonly topology: MeshTopology,
    private readonly seams: Seams,
    brush: SculptBrush,
    mask?: Uint8Array,
  ) {
    const { joined, vertexOf } = seams;
    const common = mask?.slice();
    if (mask && common) for (let v = 0; v < mask.length; v++) if (!mask[v]) common[vertexOf[v]] = 0;
    this.stroke = new Stroke(adoptTopology(joined, { positions: topology.mesh.positions, indices: joined.mesh.indices }), brush, common);
    this.positions = this.stroke.positions;
    this.normals = this.stroke.normals;
    for (let v = 0; v < vertexOf.length; v++) if (vertexOf[v] !== v) this.follow(v, vertexOf[v]);
  }

  dab(input: Parameters<SculptStroke['dab']>[0]): Uint32Array {
    const changed = this.stroke.dab(input);
    const { next } = this.seams;
    const followers: number[] = [];
    for (const v of changed) {
      for (let other = next[v]; other !== v; other = next[other]) {
        this.follow(other, v);
        followers.push(other);
      }
    }
    if (followers.length === 0) return changed;
    const all = new Uint32Array(changed.length + followers.length);
    all.set(changed);
    all.set(followers, changed.length);
    return all;
  }

  finish(): MeshData {
    const mesh = { positions: this.positions.slice(), indices: this.topology.mesh.indices.slice() };
    adoptTopology(this.topology, mesh);
    return mesh;
  }

  private follow(vertex: number, leader: number): void {
    for (const values of [this.positions, this.normals]) values.copyWithin(3 * vertex, 3 * leader, 3 * leader + 3);
  }
}

/**
 * Diffusion of the vertex positions over a physical time, so that the result depends on the size
 * of the brush and not on the density of the mesh. Integrated with a Runge-Kutta-Legendre
 * scheme, which is stable and free of overshoot for steps far beyond the explicit limit.
 */
class Smoothing {
  private readonly topology: MeshTopology;
  private readonly localIndex: Uint32Array;
  private readonly boundary: Uint8Array;
  private readonly stamps: Uint32Array;
  private stamp = 0;
  private offsets = new Uint32Array(0);
  private neighbors = new Uint32Array(0);
  /** Diffusion per plain pass at each vertex, relative to the unit step */
  private rates = new Float64Array(0);
  private states: Float64Array[] = [];

  constructor(topology: MeshTopology, localIndex: Uint32Array) {
    this.topology = topology;
    this.localIndex = localIndex;
    this.stamps = new Uint32Array(localIndex.length);
    this.boundary = boundaryVertices(topology);
  }

  /** Writes the movement of each region vertex after diffusing for `time` (square millimeters) */
  run(
    positions: Float32Array,
    region: Uint32Array,
    weights: Float64Array,
    count: number,
    time: number,
    movement: Float64Array,
  ): void {
    const { localIndex, stamps, boundary } = this;
    const { vertexNeighborOffsets, vertexNeighbors } = this.topology;
    this.stamp++;
    let entries = 0;
    for (let i = 0; i < count; i++) {
      localIndex[region[i]] = i;
      stamps[region[i]] = this.stamp;
      entries += vertexNeighborOffsets[region[i] + 1] - vertexNeighborOffsets[region[i]];
    }
    // Neighbors outside the region are appended to the state; they stay where they are
    if (this.offsets.length <= count) this.offsets = new Uint32Array(2 * count + 1);
    if (this.neighbors.length < entries) this.neighbors = new Uint32Array(2 * entries);
    if (this.rates.length < count) this.rates = new Float64Array(2 * count);
    const { offsets, neighbors, rates } = this;
    const outside: number[] = [];
    let filled = 0;
    let rateSum = 0;
    for (let i = 0; i < count; i++) {
      const v = region[i];
      offsets[i] = filled;
      let squares = 0;
      for (let n = vertexNeighborOffsets[v]; n < vertexNeighborOffsets[v + 1]; n++) {
        const u = vertexNeighbors[n];
        // The rim of an open surface is smoothed along itself and not pulled inwards
        if (boundary[v] && !boundary[u]) continue;
        const dx = positions[3 * u] - positions[3 * v];
        const dy = positions[3 * u + 1] - positions[3 * v + 1];
        const dz = positions[3 * u + 2] - positions[3 * v + 2];
        squares += dx * dx + dy * dy + dz * dz;
        if (stamps[u] !== this.stamp) {
          stamps[u] = this.stamp;
          localIndex[u] = count + outside.length;
          outside.push(u);
        }
        neighbors[filled++] = localIndex[u];
      }
      const meanSquare = squares / Math.max(1, filled - offsets[i]);
      // On a regular mesh with edge h the average of the neighbors is off by h²/4 times the Laplacian
      rates[i] = meanSquare > 0 ? (4 * time) / meanSquare : 0;
      rateSum += rates[i];
    }
    offsets[count] = filled;
    if (rateSum === 0) {
      movement.fill(0, 0, 3 * count);
      return;
    }

    const neededPasses = (1.5 * rateSum) / count / DAMPED_PASS;
    const stages = Math.min(MAX_SMOOTHING_STAGES, Math.max(1, Math.ceil((Math.sqrt(1 + 8 * neededPasses) - 1) / 2)));
    const passes = (stages * (stages + 1)) / 2;
    for (let i = 0; i < count; i++) rates[i] = Math.min(rates[i], DAMPED_PASS * passes) * weights[i];

    const total = 3 * (count + outside.length);
    if (this.states.length === 0 || this.states[0].length < total) {
      this.states = [0, 1, 2].map(() => new Float64Array(2 * total));
    }
    let [older, previous, current] = this.states;
    for (let i = 0; i < count + outside.length; i++) {
      const v = 3 * (i < count ? region[i] : outside[i - count]);
      for (let c = 0; c < 3; c++) {
        older[3 * i + c] = positions[v + c];
        previous[3 * i + c] = positions[v + c];
        current[3 * i + c] = positions[v + c];
      }
    }
    const first = 1 / passes;
    this.diffuse(previous, older, older, count, 1, 0, first);
    for (let stage = 2; stage <= stages; stage++) {
      const mu = (2 * stage - 1) / stage;
      this.diffuse(current, previous, older, count, mu, 1 - mu, mu * first);
      [older, previous, current] = [previous, current, older];
    }
    for (let i = 0; i < count; i++) {
      const v = 3 * region[i];
      for (let c = 0; c < 3; c++) movement[3 * i + c] = previous[3 * i + c] - positions[v + c];
    }
  }

  /** target = mu * a + nu * b + step * rate * (average of a's neighbors - a) */
  private diffuse(
    target: Float64Array,
    a: Float64Array,
    b: Float64Array,
    count: number,
    mu: number,
    nu: number,
    step: number,
  ): void {
    const { offsets, neighbors, rates } = this;
    for (let i = 0; i < count; i++) {
      const start = offsets[i];
      const end = offsets[i + 1];
      const x = a[3 * i];
      const y = a[3 * i + 1];
      const z = a[3 * i + 2];
      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (let n = start; n < end; n++) {
        const j = 3 * neighbors[n];
        sx += a[j];
        sy += a[j + 1];
        sz += a[j + 2];
      }
      const degree = Math.max(1, end - start);
      const k = end > start ? step * rates[i] : 0;
      target[3 * i] = mu * x + nu * b[3 * i] + k * (sx / degree - x);
      target[3 * i + 1] = mu * y + nu * b[3 * i + 1] + k * (sy / degree - y);
      target[3 * i + 2] = mu * z + nu * b[3 * i + 2] + k * (sz / degree - z);
    }
  }
}

const boundaryFlags = new WeakMap<Uint32Array, Uint8Array>();

/** One byte per vertex: 1 on the rim of an open surface and on edges with more than two triangles */
function boundaryVertices(topology: MeshTopology): Uint8Array {
  let flags = boundaryFlags.get(topology.triangleEdges);
  if (!flags) {
    const { indices } = topology.mesh;
    const { triangleNeighbors, triangleEdges, edges } = topology;
    flags = new Uint8Array(topology.mesh.positions.length / 3);
    for (let start = 0; start < indices.length; start += 3) {
      if (isCollapsed(indices, start)) continue;
      for (let c = start; c < start + 3; c++) {
        if (triangleNeighbors[c] !== NONE) continue;
        flags[edges[2 * triangleEdges[c]]] = 1;
        flags[edges[2 * triangleEdges[c] + 1]] = 1;
      }
    }
    boundaryFlags.set(topology.triangleEdges, flags);
  }
  return flags;
}
