/** Fewer triangles for nearly the same shape. */
import { TriangleTree } from './bvh';
import { DistanceBound } from './change';
import { NONE } from './connectivity';
import { GeometryError } from './contract';
import { CrossingGuard } from './crossings';
import { cutToManifold } from './cutting';
import { HalfedgeMesh } from './halfedge';
import { triangleCount, vertexCount, type MeshData } from './mesh';
import { compactMesh } from './parts';
import { joinSeams } from './seams';
import { resolutionOf } from './triangles';
import { assertMesh, assertPositive } from './validate';

export interface SimplifyOptions {
  targetTriangles?: number;
  toleranceMm?: number;
}

/**
 * Collapses edges in the order of the damage they do, measured by the quadrics of Garland and
 * Heckbert (1997), and puts the remaining vertices where they fit the original best. Closed
 * surfaces stay closed, rims keep their course, and the topology never changes, so every
 * separate piece and every handle survives, however small. Thin walls and parts that touch keep as
 * many triangles as they need not to pass through each other. The result can then have more than
 * `targetTriangles`: the rest of the surface does not change more than it would without them.
 *
 * `errorMm` is an upper bound for the distance between any point of the old or the new surface
 * and the other one. With `toleranceMm`, it is never larger than the tolerance.
 */
export function simplifyMesh(input: MeshData, { targetTriangles, toleranceMm }: SimplifyOptions): { mesh: MeshData; errorMm: number } {
  assertMesh(input);
  if (targetTriangles === undefined && toleranceMm === undefined) {
    throw new GeometryError('invalid_input', 'Set the number of triangles to keep or the largest deviation allowed.');
  }
  if (targetTriangles !== undefined) assertPositive(targetTriangles, 'The number of triangles');
  if (toleranceMm !== undefined) assertPositive(toleranceMm, 'The largest deviation');
  const target = Math.max(1, Math.round(targetTriangles ?? 0));
  const mesh = joinSeams(input);
  const unchanged = (): { mesh: MeshData; errorMm: number } => ({ mesh: compactMesh(mesh.positions, mesh.indices), errorMm: 0 });
  if (triangleCount(mesh) <= target) return unchanged();

  const originalTree = new TriangleTree(mesh);
  const original = new DistanceBound(mesh, originalTree);
  const guard = new CrossingGuard(originalTree);
  /** Largest distance from the original allowed around each vertex */
  const limits = new Float64Array(vertexCount(mesh)).fill(0.9 * (toleranceMm ?? Infinity));
  for (let attempt = 0; ; attempt++) {
    const simplified = collapseEdges(mesh, target, original, limits);
    if (simplified.indices.length === 0) return unchanged(); // there was nothing but collapsed triangles
    const tree = new TriangleTree(simplified);
    const change = (): number => Math.max(original.of(simplified), new DistanceBound(simplified, tree).of(mesh));
    if (attempt < MAX_REPEATS && limitAtCrossings(guard, tree, limits, attempt)) {
      if (attempt === 0 && toleranceMm === undefined) {
        // The triangles that have to stay there would otherwise be taken from the rest at any cost
        const most = 1.02 * change() + 0.001;
        for (let v = 0; v < limits.length; v++) limits[v] = Math.min(limits[v], most);
      }
      continue;
    }
    const errorMm = change();
    if (toleranceMm === undefined || errorMm <= toleranceMm) return { mesh: simplified, errorMm };
    // Each new triangle was checked against the original, but not the reverse; tighten and repeat
    if (attempt === MAX_REPEATS) return unchanged();
    const factor = Math.min(0.8, (0.95 * toleranceMm) / errorMm);
    for (let v = 0; v < limits.length; v++) limits[v] *= factor;
  }
}

/** Tightens the limits near places where the surface crosses itself; returns whether there was something to tighten */
function limitAtCrossings(guard: CrossingGuard, simplified: TriangleTree, limits: Float64Array, attempt: number): boolean {
  const { indices } = guard.mesh;
  const near = new Set<number>();
  const extent = guard.visitOriginals(simplified, 0, (triangle) => {
    for (let c = 3 * triangle; c < 3 * triangle + 3; c++) if (limits[indices[c]] > 0) near.add(indices[c]);
  });
  // Two walls cannot meet if each stays within less than half of the gap. Where that does not settle it, the original stays.
  for (const v of near) limits[v] = attempt < 3 ? Math.min(limits[v] / 2, 0.4 * guard.gapAt(v, extent)) : 0;
  return near.size > 0;
}

/** Weight of the planes that hold rims and blades in place, relative to the surface itself */
const RIM_WEIGHT = 10;
/** Pulls vertices towards the middle of their edge where the shape itself hardly cares */
const REGULARITY = 3e-4;
/** Weight of keeping the volume, relative to staying close to the surface */
const VOLUME_WEIGHT = 10;
const MAX_PASSES = 100;
const MAX_REPEATS = 5;
/** Cost classes per factor of two; edges of one class count as equally good */
const CLASSES_PER_OCTAVE = 8;
const CLASSES = 128 * CLASSES_PER_OCTAVE;

/** `limits`: largest distance from the original surface allowed around each vertex */
function collapseEdges(mesh: MeshData, target: number, original: DistanceBound, limits: Float64Array): MeshData {
  const form = cutToManifold(mesh.positions, mesh.indices);
  const surface = new HalfedgeMesh(form.positions, form.indices, form.twins);
  const locked = form.onCut;
  const limitOf = Float64Array.from(form.source, (v) => limits[v]);
  const shift = middleOf(form.positions);
  const { positions } = surface;
  for (let i = 0; i < positions.length; i++) positions[i] -= shift[i % 3];
  const quadrics = surfaceQuadrics(surface);
  const collapse = new CollapseCheck(surface, resolutionOf(mesh.positions), original, limitOf, shift);

  let triangles = form.indices.length / 3;
  const slots = 3 * surface.triangleSlots;
  const places = new Float64Array(slots); // xyz of the merged vertex; an edge of triangle t uses the slots of its half-edge
  const placesY = new Float64Array(slots);
  const placesZ = new Float64Array(slots);
  const classes = new Uint16Array(slots);
  const order = new Uint32Array(slots);
  const changedIn = new Uint32Array(surface.vertexSlots);
  const spot = new Float64Array(3);
  /** Collapses that a check refused wait until something around them changes */
  const refused = new Uint8Array(slots);
  for (let pass = 1; pass <= MAX_PASSES && triangles > target; pass++) {
    // Cost class of every edge that could be collapsed
    const start = new Uint32Array(CLASSES + 1);
    let candidates = 0;
    for (let h = 0; h < slots; h++) {
      if (surface.from[h] === NONE || (surface.twin[h] !== NONE && surface.twin[h] < h) || refused[h]) continue;
      const cost = placeMerged(surface, quadrics, locked, h, spot, Math.min(limitOf[surface.from[h]], limitOf[surface.to(h)]));
      if (cost === Infinity) continue;
      places[h] = spot[0];
      placesY[h] = spot[1];
      placesZ[h] = spot[2];
      const rank = Math.round(CLASSES_PER_OCTAVE * (Math.log2(cost + 1e-24) + 80));
      classes[h] = Math.max(0, Math.min(CLASSES - 1, rank));
      start[classes[h] + 1]++;
      order[candidates++] = h;
    }
    if (candidates === 0) break;
    for (let i = 0; i < CLASSES; i++) start[i + 1] += start[i];
    // Go a little beyond the edges needed, since neighbors of a collapsed edge must wait
    const needed = Math.max(1, Math.ceil((triangles - target) / 2));
    let lastClass = 0;
    while (lastClass < CLASSES - 1 && start[lastClass + 1] < Math.min(needed, candidates)) lastClass++;
    lastClass = Math.min(CLASSES - 1, lastClass + CLASSES_PER_OCTAVE / 2);
    const sorted = sortByClass(order.subarray(0, candidates), classes, start);

    let done = 0;
    for (let i = 0; i < candidates && triangles > target; i++) {
      const h = sorted[i];
      if (classes[h] > lastClass) break;
      if (surface.from[h] === NONE) continue;
      const a = surface.from[h];
      const b = surface.to(h);
      if (changedIn[a] === pass || changedIn[b] === pass) continue;
      const removed = surface.twin[h] === NONE ? 1 : 2;
      // The vertex with the fixed place survives
      const reverse = !surface.isRim(b) && !locked[b] && (surface.isRim(a) || locked[a]);
      const edge = reverse ? surface.twin[h] : h;
      if (!surface.canCollapse(edge) || !collapse.keepsShape(edge, places[h], placesY[h], placesZ[h])) {
        refused[h] = 1;
        continue;
      }
      const gone = reverse ? b : a;
      const kept = reverse ? a : b;
      forgetRefusals(surface, refused, gone);
      forgetRefusals(surface, refused, kept);
      surface.collapse(edge);
      positions[3 * kept] = places[h];
      positions[3 * kept + 1] = placesY[h];
      positions[3 * kept + 2] = placesZ[h];
      for (let k = 0; k < 10; k++) quadrics[10 * kept + k] += quadrics[10 * gone + k];
      limitOf[kept] = Math.min(limitOf[kept], limitOf[gone]);
      changedIn[kept] = pass;
      triangles -= removed;
      done++;
    }
    if (done === 0 && lastClass === CLASSES - 1) break;
    if (done === 0 && !refused.includes(1)) break;
  }

  for (let i = 0; i < 3 * surface.vertexSlots; i++) positions[i] += shift[i % 3];
  return joinCuts(surface, form.source, form.onCut);
}

/** The edges around a changed vertex deserve another try */
function forgetRefusals(surface: HalfedgeMesh, refused: Uint8Array, vertex: number): void {
  const start = surface.out[vertex];
  let h = start;
  do {
    const triangle = h - (h % 3);
    for (let k = triangle; k < triangle + 3; k++) {
      refused[k] = 0;
      if (surface.twin[k] !== NONE) refused[surface.twin[k]] = 0;
    }
    h = surface.turn(h);
  } while (h !== NONE && h !== start);
}

/** The finished surface with the sides of cuts joined again */
export function joinCuts(surface: HalfedgeMesh, source: Uint32Array, locked: Uint8Array): MeshData {
  const { positions, indices, vertexMap } = surface.finish();
  if (!locked.includes(1)) return { positions, indices };
  const first = new Uint32Array(source.length).fill(NONE);
  const joined = new Uint32Array(positions.length / 3);
  for (let v = 0; v < joined.length; v++) joined[v] = v;
  for (let v = 0; v < source.length; v++) {
    if (!locked[v] || vertexMap[v] === NONE) continue;
    if (first[source[v]] === NONE) first[source[v]] = vertexMap[v];
    joined[vertexMap[v]] = first[source[v]];
  }
  return compactMesh(positions, indices.map((v) => joined[v]));
}

function middleOf(positions: Float32Array): [number, number, number] {
  const middle: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < positions.length; i++) middle[i % 3] += (3 * positions[i]) / positions.length;
  return middle;
}

function sortByClass(edges: Uint32Array, classes: Uint16Array, start: Uint32Array): Uint32Array {
  const cursor = start.slice();
  const sorted = new Uint32Array(edges.length);
  for (let i = 0; i < edges.length; i++) sorted[cursor[classes[edges[i]]]++] = edges[i];
  return sorted;
}

/**
 * Per vertex the sum of squared distances to the planes of its triangles, weighted by area, as
 * the ten coefficients xx xy xz yy yz zz x y z 1. Rims and blades have planes of their own.
 */
function surfaceQuadrics(surface: HalfedgeMesh): Float64Array {
  const { from, twin, positions: p } = surface;
  const quadrics = new Float64Array(10 * surface.vertexSlots);
  const addPlane = (vertex: number, x: number, y: number, z: number, d: number, weight: number): void => {
    const q = 10 * vertex;
    quadrics[q] += weight * x * x;
    quadrics[q + 1] += weight * x * y;
    quadrics[q + 2] += weight * x * z;
    quadrics[q + 3] += weight * y * y;
    quadrics[q + 4] += weight * y * z;
    quadrics[q + 5] += weight * z * z;
    quadrics[q + 6] += weight * x * d;
    quadrics[q + 7] += weight * y * d;
    quadrics[q + 8] += weight * z * d;
    quadrics[q + 9] += weight * d * d;
  };
  for (let h = 0; h < 3 * surface.triangleSlots; h += 3) {
    const [a, b, c] = [3 * from[h], 3 * from[h + 1], 3 * from[h + 2]];
    const ux = p[b] - p[a];
    const uy = p[b + 1] - p[a + 1];
    const uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a];
    const vy = p[c + 1] - p[a + 1];
    const vz = p[c + 2] - p[a + 2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const doubled = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(doubled > 0)) continue;
    nx /= doubled;
    ny /= doubled;
    nz /= doubled;
    const d = -(nx * p[a] + ny * p[a + 1] + nz * p[a + 2]);
    for (let k = h; k < h + 3; k++) addPlane(from[k], nx, ny, nz, d, doubled / 2);
    for (let k = h; k < h + 3; k++) {
      // Where the surface folds back, its two sides alone would hardly notice that the blade gets shorter
      if (twin[k] !== NONE && !facesAway(surface, twin[k], nx, ny, nz)) continue;
      // a plane through the edge, perpendicular to the triangle
      const [s, t] = [3 * from[k], 3 * surface.to(k)];
      const ex = p[t] - p[s];
      const ey = p[t + 1] - p[s + 1];
      const ez = p[t + 2] - p[s + 2];
      const length = Math.sqrt(ex * ex + ey * ey + ez * ez);
      if (!(length > 0)) continue;
      const x = (ey * nz - ez * ny) / length;
      const y = (ez * nx - ex * nz) / length;
      const z = (ex * ny - ey * nx) / length;
      const offset = -(x * p[s] + y * p[s + 1] + z * p[s + 2]);
      addPlane(from[k], x, y, z, offset, RIM_WEIGHT * length * length);
      addPlane(surface.to(k), x, y, z, offset, RIM_WEIGHT * length * length);
    }
  }
  return quadrics;
}

/** Whether the normal of the triangle that a half-edge belongs to points more than 90 degrees away from a direction */
function facesAway({ from, positions: p }: HalfedgeMesh, h: number, x: number, y: number, z: number): boolean {
  const start = h - (h % 3);
  const a = 3 * from[start];
  const b = 3 * from[start + 1];
  const c = 3 * from[start + 2];
  const ux = p[b] - p[a];
  const uy = p[b + 1] - p[a + 1];
  const uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a];
  const vy = p[c + 1] - p[a + 1];
  const vz = p[c + 2] - p[a + 2];
  return x * (uy * vz - uz * vy) + y * (uz * vx - ux * vz) + z * (ux * vy - uy * vx) < 0;
}

/**
 * Finds the best place for the vertex that replaces the edge and returns its cost, or Infinity if
 * the edge must stay or the mean distance to the planes around it already exceeds the limit
 */
function placeMerged(surface: HalfedgeMesh, quadrics: Float64Array, locked: Uint8Array, h: number, out: Float64Array, limit: number): number {
  const a = surface.from[h];
  const b = surface.to(h);
  const fixedA = locked[a] === 1;
  const fixedB = locked[b] === 1;
  if (fixedA && fixedB) return Infinity;
  const p = surface.positions;
  const [i, j] = [10 * a, 10 * b];
  const xx = quadrics[i] + quadrics[j];
  const xy = quadrics[i + 1] + quadrics[j + 1];
  const xz = quadrics[i + 2] + quadrics[j + 2];
  const yy = quadrics[i + 3] + quadrics[j + 3];
  const yz = quadrics[i + 4] + quadrics[j + 4];
  const zz = quadrics[i + 5] + quadrics[j + 5];
  const x1 = quadrics[i + 6] + quadrics[j + 6];
  const y1 = quadrics[i + 7] + quadrics[j + 7];
  const z1 = quadrics[i + 8] + quadrics[j + 8];
  const one = quadrics[i + 9] + quadrics[j + 9];
  const isInner = surface.twin[h] !== NONE;
  let x: number;
  let y: number;
  let z: number;
  if (fixedA || (isInner && !fixedB && surface.isRim(a))) {
    if (surface.isRim(b) && isInner) return Infinity;
    x = p[3 * a];
    y = p[3 * a + 1];
    z = p[3 * a + 2];
  } else if (fixedB || (isInner && surface.isRim(b))) {
    x = p[3 * b];
    y = p[3 * b + 1];
    z = p[3 * b + 2];
  } else {
    const mx = (p[3 * a] + p[3 * b]) / 2;
    const my = (p[3 * a + 1] + p[3 * b + 1]) / 2;
    const mz = (p[3 * a + 2] + p[3 * b + 2]) / 2;
    const pull = REGULARITY * (xx + yy + zz) + 1e-30;
    // Solve (A + pull) v = pull m - b by the adjugate of the symmetric matrix
    let [sxx, sxy, sxz, syy, syz, szz] = [xx + pull, xy, xz, yy + pull, yz, zz + pull];
    let [bx, by, bz] = [x1, y1, z1];
    if (isInner && volumePlane(surface, h, mx, my, mz)) {
      const [nx, ny, nz, d] = plane;
      const weight = VOLUME_WEIGHT * (xx + yy + zz);
      sxx += weight * nx * nx;
      sxy += weight * nx * ny;
      sxz += weight * nx * nz;
      syy += weight * ny * ny;
      syz += weight * ny * nz;
      szz += weight * nz * nz;
      bx += weight * nx * d;
      by += weight * ny * d;
      bz += weight * nz * d;
    }
    const cxx = syy * szz - syz * syz;
    const cxy = sxz * syz - sxy * szz;
    const cxz = sxy * syz - sxz * syy;
    const cyy = sxx * szz - sxz * sxz;
    const cyz = sxy * sxz - sxx * syz;
    const czz = sxx * syy - sxy * sxy;
    const determinant = sxx * cxx + sxy * cxy + sxz * cxz;
    x = mx;
    y = my;
    z = mz;
    // Repeating the step from its result removes the pull where the shape decides, as at corners
    for (let step = 0; step < 3; step++) {
      const rx = pull * x - bx;
      const ry = pull * y - by;
      const rz = pull * z - bz;
      x = (cxx * rx + cxy * ry + cxz * rz) / determinant;
      y = (cxy * rx + cyy * ry + cyz * rz) / determinant;
      z = (cxz * rx + cyz * ry + czz * rz) / determinant;
    }
    const reach = 2 * ((p[3 * a] - mx) ** 2 + (p[3 * a + 1] - my) ** 2 + (p[3 * a + 2] - mz) ** 2) * 4;
    if (!((x - mx) ** 2 + (y - my) ** 2 + (z - mz) ** 2 <= reach)) {
      x = mx;
      y = my;
      z = mz;
    }
  }
  out[0] = x;
  out[1] = y;
  out[2] = z;
  const cost = x * (xx * x + 2 * (xy * y + xz * z + x1)) + y * (yy * y + 2 * (yz * z + y1)) + z * (zz * z + 2 * z1) + one;
  if (cost > limit * limit * (xx + yy + zz)) return Infinity;
  // Among edges of equal cost, short ones first
  const length = (p[3 * a] - p[3 * b]) ** 2 + (p[3 * a + 1] - p[3 * b + 1]) ** 2 + (p[3 * a + 2] - p[3 * b + 2]) ** 2;
  return Math.max(0, cost) + 1e-9 * length * length;
}

const plane = new Float64Array(4);

/**
 * Finds the plane on which the merged vertex of an inner edge must lie so that the volume behind
 * the surface stays the same (Lindstrom and Turk 1998): normal and offset in `plane`. The point
 * m near the edge keeps the numbers small.
 */
function volumePlane(surface: HalfedgeMesh, h: number, mx: number, my: number, mz: number): boolean {
  const { from, positions: p } = surface;
  let gx = 0;
  let gy = 0;
  let gz = 0;
  let volume = 0;
  const g = surface.twin[h];
  for (const start of [h, g]) {
    const center = 3 * from[start];
    const cx = p[center] - mx;
    const cy = p[center + 1] - my;
    const cz = p[center + 2] - mz;
    // the fans of both ends share the triangles of h and g, which vanish; each counts once
    const other = from[start === h ? g : h];
    let i = start;
    do {
      const v = 3 * surface.to(i);
      const w = 3 * surface.apex(i);
      const ux = p[v] - mx;
      const uy = p[v + 1] - my;
      const uz = p[v + 2] - mz;
      const wx = p[w] - mx;
      const wy = p[w + 1] - my;
      const wz = p[w + 2] - mz;
      const nx = uy * wz - uz * wy;
      const ny = uz * wx - ux * wz;
      const nz = ux * wy - uy * wx;
      if (v === 3 * other) {
        volume += cx * nx + cy * ny + cz * nz;
      } else if (w !== 3 * other) {
        volume += cx * nx + cy * ny + cz * nz;
        gx += nx;
        gy += ny;
        gz += nz;
      }
      i = surface.turn(i);
      if (i === NONE) return false;
    } while (i !== start);
  }
  const length = Math.sqrt(gx * gx + gy * gy + gz * gz);
  if (!(length > 0)) return false;
  plane[0] = gx / length;
  plane[1] = gy / length;
  plane[2] = gz / length;
  plane[3] = -(volume + gx * mx + gy * my + gz * mz) / length;
  return true;
}

/** Smallest cosine between the old and the new normal of a triangle */
const MIN_COSINE = 0.2;

class CollapseCheck {
  private readonly surface: HalfedgeMesh;
  private readonly resolution: number;
  private readonly original: DistanceBound;
  private readonly limits: Float64Array;
  private readonly shift: readonly number[];
  private readonly corners = new Float64Array(9);

  /** `limits`: largest distance from the original around each vertex; `shift`: from the coordinates of `surface` to those of the original */
  constructor(surface: HalfedgeMesh, resolution: number, original: DistanceBound, limits: Float64Array, shift: readonly number[]) {
    this.surface = surface;
    this.resolution = resolution;
    this.original = original;
    this.limits = limits;
    this.shift = shift;
  }

  /** Whether the triangles around the edge stay well shaped and keep facing the same way when both ends move to (x, y, z) */
  keepsShape(h: number, x: number, y: number, z: number): boolean {
    const a = this.surface.from[h];
    const b = this.surface.to(h);
    return this.fanKeepsShape(a, b, x, y, z) && this.fanKeepsShape(b, a, x, y, z);
  }

  private fanKeepsShape(center: number, other: number, x: number, y: number, z: number): boolean {
    const { surface, resolution, original, limits, shift, corners } = this;
    const limitAtCenter = Math.min(limits[center], limits[other]);
    const p = surface.positions;
    const c = 3 * center;
    const start = surface.out[center];
    let h = start;
    do {
      const v = surface.to(h);
      const w = surface.apex(h);
      h = surface.turn(h);
      if (v === other || w === other) continue;
      const ux = p[3 * v];
      const uy = p[3 * v + 1];
      const uz = p[3 * v + 2];
      const ex = p[3 * w] - ux;
      const ey = p[3 * w + 1] - uy;
      const ez = p[3 * w + 2] - uz;
      // normals before and after, with the side v-w in common
      const bx = p[c] - ux;
      const by = p[c + 1] - uy;
      const bz = p[c + 2] - uz;
      const ox = ey * bz - ez * by;
      const oy = ez * bx - ex * bz;
      const oz = ex * by - ey * bx;
      const dx = x - ux;
      const dy = y - uy;
      const dz = z - uz;
      const nx = ey * dz - ez * dy;
      const ny = ez * dx - ex * dz;
      const nz = ex * dy - ey * dx;
      const before = Math.sqrt(ox * ox + oy * oy + oz * oz);
      const after = Math.sqrt(nx * nx + ny * ny + nz * nz);
      const base = ex * ex + ey * ey + ez * ez;
      const second = dx * dx + dy * dy + dz * dz;
      const third = (dx - ex) ** 2 + (dy - ey) ** 2 + (dz - ez) ** 2;
      if (after <= 4 * resolution * Math.sqrt(Math.max(base, second, third))) return false;
      if (before > 0 && ox * nx + oy * ny + oz * nz < MIN_COSINE * before * after) return false;
      // no new needles: roundness is 1 for equilateral triangles
      const roundness = (2 * Math.sqrt(3) * after) / (base + second + third);
      if (roundness < 0.1) {
        const old = (2 * Math.sqrt(3) * before) / (base + bx * bx + by * by + bz * bz + (bx - ex) ** 2 + (by - ey) ** 2 + (bz - ez) ** 2);
        if (roundness < 0.5 * old) return false;
      }
      const limit = Math.min(limitAtCenter, limits[v], limits[w]);
      if (limit < Infinity) {
        corners[0] = x + shift[0];
        corners[1] = y + shift[1];
        corners[2] = z + shift[2];
        for (let k = 0; k < 3; k++) {
          corners[3 + k] = p[3 * v + k] + shift[k];
          corners[6 + k] = p[3 * w + k] + shift[k];
        }
        if (original.ofTriangle(corners, limit) > limit) return false;
      }
    } while (h !== NONE && h !== start);
    return true;
  }
}
