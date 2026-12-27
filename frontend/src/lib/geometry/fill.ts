/** Closing holes with smooth patches. */
import { TriangleTree } from './bvh';
import { countEdgeUse, DisjointSets, isCollapsed, nextCorner, NONE, previousCorner } from './connectivity';
import type { MeshTopology } from './contract';
import { cutToManifold } from './cutting';
import { fairPatch } from './fair';
import { HalfedgeMesh } from './halfedge';
import { countSelfIntersections } from './intersections';
import { findBoundaryLoops } from './loops';
import type { MeshData } from './mesh';
import { compactMesh } from './parts';
import { Remesher } from './remesher';
import { topologyOf } from './topology';
import { triangulateLoop } from './triangulate';
import { assertMesh, assertPositive, assertSelection, faceFlags } from './validate';
import { weldExact } from './weld';

export interface FillOptions {
  maxPerimeterMm?: number;
  nearFaces?: Uint32Array;
}

/**
 * Closes holes with patches whose triangles are as large as those around them. A patch
 * continues the slope of the surface at its rim, like the missing piece of a dome; where the
 * walls run straight into the opening, as at the cut end of a vessel, it is a flat lid instead.
 * If a patch would run into the surface, it is drawn tighter.
 *
 * The existing triangles are not changed. The outline of an open sheet, such as a skin flap, is
 * not a hole and is only closed when `nearFaces` points at it, and never when the sheet is flat.
 */
export function fillHoles(mesh: MeshData, { maxPerimeterMm, nearFaces }: FillOptions = {}): { mesh: MeshData; filled: number } {
  assertMesh(mesh);
  if (maxPerimeterMm !== undefined) assertPositive(maxPerimeterMm, 'The largest perimeter');
  if (nearFaces) assertSelection(nearFaces);
  const near = nearFaces ? faceFlags(mesh, nearFaces) : null;
  if (mesh.indices.length === 0) return { mesh, filled: 0 };
  const joined = weldExact(mesh); // triangle soups are open at every edge otherwise
  const isSoup = boundaryEdges(joined) < boundaryEdges(mesh);
  const topology = topologyOf(isSoup ? joined : mesh);
  return closeLoops(topology, findHoles(topology, maxPerimeterMm, near));
}

const boundaryEdges = (mesh: MeshData): number => {
  const { triangleEdges, edges } = topologyOf(mesh);
  return countEdgeUse(mesh.indices, triangleEdges, edges.length / 2).reduce((count, use) => (use === 1 ? count + 1 : count), 0);
};

/** Boundary loops up to a perimeter; with `near` those that touch the flagged triangles, else those that are holes and not outlines */
export function findHoles(topology: MeshTopology, maxPerimeter = Infinity, near: Uint8Array | null = null): Uint32Array[] {
  const { positions, indices } = topology.mesh;
  const { loops } = findBoundaryLoops(topology);
  let touched: Uint8Array | null = null;
  if (near) {
    touched = new Uint8Array(positions.length / 3);
    for (let c = 0; c < indices.length; c++) if (near[Math.floor(c / 3)]) touched[indices[c]] = 1;
  }
  const edgeUse = countEdgeUse(indices, topology.triangleEdges, topology.edges.length / 2);
  return loops.filter((loop) => {
    if (perimeterOf(positions, loop) > maxPerimeter) return false;
    return touched ? loop.some((v) => touched[v] === 1) : turning(topology, edgeUse, loop) > OUTLINE;
  });
}

/** A loop with less than this total turning goes around a sheet: -2 pi for a flat one, 0 for the end of a tube, 2 pi for a hole in a plane */
const OUTLINE = -1.2 * Math.PI;

function turning({ mesh, triangleEdges, vertexTriangleOffsets, vertexTriangles }: MeshTopology, edgeUse: Uint32Array, loop: Uint32Array): number {
  const { positions: p, indices } = mesh;
  let total = 0;
  for (const v of loop) {
    let angle = 0;
    let rims = 0;
    for (let i = vertexTriangleOffsets[v]; i < vertexTriangleOffsets[v + 1]; i++) {
      const start = 3 * vertexTriangles[i];
      const c = indices[start] === v ? start : indices[start + 1] === v ? start + 1 : start + 2;
      if (edgeUse[triangleEdges[c]] === 1) rims++;
      if (edgeUse[triangleEdges[previousCorner(c)]] === 1) rims++;
      const [o, a, b] = [3 * v, 3 * indices[nextCorner(c)], 3 * indices[previousCorner(c)]];
      const [ux, uy, uz] = [p[a] - p[o], p[a + 1] - p[o + 1], p[a + 2] - p[o + 2]];
      const [vx, vy, vz] = [p[b] - p[o], p[b + 1] - p[o + 1], p[b + 2] - p[o + 2]];
      angle += Math.atan2(Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx), ux * vx + uy * vy + uz * vz);
    }
    total += angle / Math.max(1, rims / 2) - Math.PI;
  }
  return total;
}

function perimeterOf(positions: Float32Array, loop: Uint32Array): number {
  let length = 0;
  for (let k = 0; k < loop.length; k++) {
    const a = 3 * loop[k];
    const b = 3 * loop[(k + 1) % loop.length];
    length += Math.hypot(positions[a] - positions[b], positions[a + 1] - positions[b + 1], positions[a + 2] - positions[b + 2]);
  }
  return length;
}

/** Triangles of a patch at most; larger holes get coarser triangles */
const MAX_PATCH = 30_000;

/** Adds a patch for every loop behind the existing triangles, which stay as they are */
export function closeLoops(topology: MeshTopology, loops: Uint32Array[]): { mesh: MeshData; filled: number } {
  const { mesh } = topology;
  const sewn = sewLoops(topology, loops);
  if (sewn.filled === 0) return { mesh, filled: 0 };
  const vertices = mesh.positions.length / 3;

  // The patches with the triangles around them as a mesh of its own
  const localOf = new Map<number, number>();
  const globalOf: number[] = [];
  const localIndex = (v: number): number => {
    let local = localOf.get(v);
    if (local === undefined) {
      local = globalOf.length;
      localOf.set(v, local);
      globalOf.push(v);
    }
    return local;
  };
  const indices: number[] = [];
  const taken = new Set<number>();
  for (const v of sewn.sizes.keys()) {
    for (let i = topology.vertexTriangleOffsets[v]; i < topology.vertexTriangleOffsets[v + 1]; i++) {
      const triangle = topology.vertexTriangles[i];
      if (taken.has(triangle) || isCollapsed(mesh.indices, 3 * triangle)) continue;
      taken.add(triangle);
      for (let c = 3 * triangle; c < 3 * triangle + 3; c++) indices.push(localIndex(mesh.indices[c]));
    }
  }
  const outside = indices.length / 3;
  for (const v of sewn.triangles) indices.push(localIndex(v));
  const positions = new Float32Array(3 * globalOf.length);
  globalOf.forEach((v, local) => {
    for (let k = 0; k < 3; k++) positions[3 * local + k] = v < vertices ? mesh.positions[3 * v + k] : sewn.centers[3 * (v - vertices) + k];
  });

  const form = cutToManifold(positions, Uint32Array.from(indices));
  const locked = new Uint8Array(form.source.length);
  const sizes = new Float64Array(form.source.length);
  const loopOf = new Int32Array(form.source.length).fill(-1);
  for (let v = 0; v < locked.length; v++) {
    const global = globalOf[form.source[v]];
    locked[v] = global < vertices ? 1 : 0;
    sizes[v] = sewn.sizes.get(global) ?? sewn.centerSizes[global - vertices] ?? 1;
    loopOf[v] = sewn.loopOf.get(global) ?? -1;
  }
  const region = new Uint8Array(form.indices.length / 3).fill(1, outside);
  const surface = new HalfedgeMesh(form.positions, form.indices, form.twins);
  const remesher = new Remesher(surface, { size: sizes, locked, region, crease: new Uint8Array(form.indices.length) });
  remesher.pinned = locked;
  const patch = new Patch(surface, region, locked, loopOf);
  remesher.run(5);
  fairPatch(surface, patch.free(), 'membrane');
  remesher.run(3);
  for (let round = 0; round < 2; round++) fairPatch(surface, patch.free(), 'membrane');
  const { curvature } = sewn;
  if (curvature.some((share) => share > 0)) {
    for (let round = 0; round < 2; round++) fairPatch(surface, patch.free(curvature), 'plate');
    remesher.run(3);
    patch.shapeWithin(mesh, curvature);
  }
  remesher.improveAngles();

  // Hand the patches over to the whole mesh
  const isUseless = patch.coveringMesh(mesh);
  const useless = new Set<number>();
  const added: number[] = [];
  const newVertex = new Map<number, number>();
  const corners: number[] = [];
  patch.forEachTriangle((h) => {
    if (isUseless(h)) {
      for (let k = h; k < h + 3; k++) if (surface.from[k] < loopOf.length) useless.add(loopOf[surface.from[k]]);
      return;
    }
    for (let k = h; k < h + 3; k++) {
      const v = surface.from[k];
      const global = v < form.source.length ? globalOf[form.source[v]] : vertices;
      if (global < vertices) {
        corners.push(global);
        continue;
      }
      let index = newVertex.get(v);
      if (index === undefined) {
        index = vertices + newVertex.size;
        newVertex.set(v, index);
        added.push(surface.positions[3 * v], surface.positions[3 * v + 1], surface.positions[3 * v + 2]);
      }
      corners.push(index);
    }
  });
  useless.delete(-1);
  if (corners.length === 0) return { mesh, filled: 0 };
  const allPositions = new Float32Array(mesh.positions.length + added.length);
  allPositions.set(mesh.positions);
  allPositions.set(added, mesh.positions.length);
  const allIndices = new Uint32Array(mesh.indices.length + corners.length);
  allIndices.set(mesh.indices);
  allIndices.set(corners, mesh.indices.length);
  return { mesh: compactMesh(allPositions, allIndices), filled: sewn.filled - useless.size };
}

// ---- first triangulation ---------------------------------------------------------------

interface SewnLoops {
  filled: number;
  /** Vertices of the mesh, followed by the centers */
  triangles: number[];
  /** xyz of points added inside loops that cannot be filled without */
  centers: number[];
  centerSizes: number[];
  /** Wanted edge length at each vertex on a filled loop */
  sizes: Map<number, number>;
  loopOf: Map<number, number>;
  /** For each filled loop 0..1, how far its patch continues the slope of the surface */
  curvature: number[];
}

function sewLoops(topology: MeshTopology, loops: Uint32Array[]): SewnLoops {
  const { positions, indices } = topology.mesh;
  const vertices = positions.length / 3;
  const sewn: SewnLoops = { filled: 0, triangles: [], centers: [], centerSizes: [], sizes: new Map(), loopOf: new Map(), curvature: [] };
  /** Edges between loop vertices that earlier patches have created */
  const created = new Map<number, number[]>();
  for (const loop of loops) {
    const { polygon, normals } = facing(topology, loop);
    const size = polygon.length;
    const placeOf = new Map<number, number>();
    polygon.forEach((v, k) => placeOf.set(v, k));
    const existing = new Set<number>();
    const forbid = (k: number, w: number): void => {
      const other = placeOf.get(w);
      if (other !== undefined) existing.add(k * size + other);
    };
    polygon.forEach((v, k) => {
      for (let i = topology.vertexNeighborOffsets[v]; i < topology.vertexNeighborOffsets[v + 1]; i++) forbid(k, topology.vertexNeighbors[i]);
      for (const w of created.get(v) ?? []) forbid(k, w);
    });
    if (size === 3) {
      // the rim of a single triangle: a second one would lie on its back
      const corner = cornerBetween(topology, polygon[0], polygon[1]);
      if (corner !== NONE && indices[previousCorner(corner)] === polygon[2]) continue;
    }
    const points = new Float64Array(3 * size);
    polygon.forEach((v, k) => {
      for (let axis = 0; axis < 3; axis++) points[3 * k + axis] = positions[3 * v + axis];
    });
    const sizes = edgeLengths(topology, polygon);
    const triangles = triangulateLoop({ points, normals, allowed: (i, j) => !existing.has(i * size + j) });
    const members = polygon.slice();
    let corners = triangles;
    if (!corners) {
      corners = [];
      const center = vertices + sewn.centerSizes.length;
      members.push(center);
      for (let k = 0; k < size; k++) corners.push(k, (k + 1) % size, size);
      for (let axis = 0; axis < 3; axis++) {
        let sum = 0;
        for (let k = 0; k < size; k++) sum += points[3 * k + axis];
        sewn.centers.push(sum / size);
      }
      sewn.centerSizes.push(sizes.reduce((sum, s) => sum + s, 0) / size);
    }
    let area = 0;
    const at = (k: number, axis: number): number => (k < size ? points[3 * k + axis] : sewn.centers[sewn.centers.length - 3 + axis]);
    for (let c = 0; c < corners.length; c += 3) {
      const [i, j, k] = [corners[c], corners[c + 1], corners[c + 2]];
      sewn.triangles.push(members[i], members[j], members[k]);
      const [ux, uy, uz] = [at(j, 0) - at(i, 0), at(j, 1) - at(i, 1), at(j, 2) - at(i, 2)];
      const [vx, vy, vz] = [at(k, 0) - at(i, 0), at(k, 1) - at(i, 1), at(k, 2) - at(i, 2)];
      area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
      for (const [a, b] of [[i, j], [j, k], [k, i]]) {
        if (a >= size || b >= size) continue;
        const list = created.get(members[a]);
        if (list) list.push(members[b]);
        else created.set(members[a], [members[b]]);
        const back = created.get(members[b]);
        if (back) back.push(members[a]);
        else created.set(members[b], [members[a]]);
      }
    }
    const mean = sizes.reduce((sum, s) => sum + s, 0) / size;
    const coarser = Math.max(1, Math.sqrt(area / (0.433 * mean * mean * MAX_PATCH)));
    polygon.forEach((v, k) => {
      sewn.sizes.set(v, coarser * sizes[k]);
      sewn.loopOf.set(v, sewn.filled);
    });
    sewn.curvature.push(continuation(points, normals));
    sewn.filled++;
  }
  return sewn;
}

/** The corner whose edge joins two neighboring rim vertices */
function cornerBetween({ mesh, vertexTriangleOffsets, vertexTriangles }: MeshTopology, u: number, v: number): number {
  const { indices } = mesh;
  for (let i = vertexTriangleOffsets[u]; i < vertexTriangleOffsets[u + 1]; i++) {
    const start = 3 * vertexTriangles[i];
    if (isCollapsed(indices, start)) continue;
    for (let c = start; c < start + 3; c++) {
      const a = indices[c];
      const b = indices[nextCorner(c)];
      if ((a === u && b === v) || (a === v && b === u)) return c;
    }
  }
  return NONE;
}

/** The loop in the direction in which its filling must run, and the normals of the triangles beyond its edges */
function facing(topology: MeshTopology, loop: Uint32Array): { polygon: number[]; normals: Float64Array } {
  const { positions: p, indices } = topology.mesh;
  const size = loop.length;
  let along = 0;
  for (let k = 0; k < size; k++) {
    const corner = cornerBetween(topology, loop[k], loop[(k + 1) % size]);
    if (corner !== NONE) along += indices[corner] === loop[k] ? 1 : -1;
  }
  const polygon = Array.from(loop);
  if (along >= 0) polygon.reverse();
  const normals = new Float64Array(3 * size);
  for (let k = 0; k < size; k++) {
    const corner = cornerBetween(topology, polygon[k], polygon[(k + 1) % size]);
    if (corner === NONE) continue;
    const start = corner - (corner % 3);
    const [a, b, c] = [3 * indices[start], 3 * indices[start + 1], 3 * indices[start + 2]];
    const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    const [x, y, z] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    // seen from the filling, a triangle that runs the same way lies upside down
    const scale = (indices[corner] === polygon[k] ? -1 : 1) / (Math.hypot(x, y, z) || Infinity);
    normals[3 * k] = scale * x;
    normals[3 * k + 1] = scale * y;
    normals[3 * k + 2] = scale * z;
  }
  return { polygon, normals };
}

/**
 * How far a patch should continue the slope of the surface: fully as long as the surface meets
 * the plane of the opening at up to 55 degrees, not at all from 80 degrees. The rim is evened
 * out first, since it often runs in a zigzag along the triangles.
 */
function continuation(points: Float64Array, normals: Float64Array): number {
  const size = points.length / 3;
  const rim = smoothedAlong(points);
  const facing = smoothedAlong(normals);
  let [x, y, z] = [0, 0, 0];
  for (let k = 0; k < size; k++) {
    const [a, b] = [3 * k, 3 * ((k + 1) % size)];
    const [ax, ay, az] = [rim[a] - rim[0], rim[a + 1] - rim[1], rim[a + 2] - rim[2]];
    const [bx, by, bz] = [rim[b] - rim[0], rim[b + 1] - rim[1], rim[b + 2] - rim[2]];
    x += ay * bz - az * by;
    y += az * bx - ax * bz;
    z += ax * by - ay * bx;
  }
  // cosine and sine of the angle between surface and opening, weighted with the edge lengths
  let flat = 0;
  let steep = 0;
  for (let k = 0; k < size; k++) {
    const [a, b] = [3 * k, 3 * ((k + 1) % size)];
    const [tx, ty, tz] = [rim[b] - rim[a], rim[b + 1] - rim[a + 1], rim[b + 2] - rim[a + 2]];
    const [mx, my, mz] = [facing[a], facing[a + 1], facing[a + 2]];
    flat += Math.hypot(tx, ty, tz) * (mx * x + my * y + mz * z);
    steep += (my * tz - mz * ty) * x + (mz * tx - mx * tz) * y + (mx * ty - my * tx) * z;
  }
  const angle = (Math.atan2(Math.abs(steep), flat) * 180) / Math.PI;
  const s = Math.max(0, Math.min(1, (80 - angle) / 25));
  return s * s * (3 - 2 * s);
}

/** Averages of neighboring vectors around a loop */
function smoothedAlong(vectors: Float64Array): Float64Array {
  const size = vectors.length / 3;
  let current = vectors;
  for (let pass = 0; pass < Math.min(8, size >> 2); pass++) {
    const next = new Float64Array(vectors.length);
    for (let i = 0; i < next.length; i++) {
      next[i] = (current[(i + 3 * size - 3) % (3 * size)] + 2 * current[i] + current[(i + 3) % (3 * size)]) / 4;
    }
    current = next;
  }
  return current;
}

/** Mean edge length of the surface at each loop vertex, evened out along the loop */
function edgeLengths({ mesh, vertexNeighborOffsets, vertexNeighbors }: MeshTopology, polygon: number[]): number[] {
  const p = mesh.positions;
  let lengths = polygon.map((v) => {
    let sum = 0;
    for (let i = vertexNeighborOffsets[v]; i < vertexNeighborOffsets[v + 1]; i++) {
      const w = vertexNeighbors[i];
      sum += Math.hypot(p[3 * v] - p[3 * w], p[3 * v + 1] - p[3 * w + 1], p[3 * v + 2] - p[3 * w + 2]);
    }
    return sum / (vertexNeighborOffsets[v + 1] - vertexNeighborOffsets[v]);
  });
  const size = lengths.length;
  for (let pass = 0; pass < 10; pass++) {
    lengths = lengths.map((length, k) => (lengths[(k + size - 1) % size] + 2 * length + lengths[(k + 1) % size]) / 4);
  }
  const mean = lengths.reduce((sum, length) => sum + length, 0) / size;
  return lengths.map((length) => Math.max(length, mean / 4, 1e-6));
}

// ---- shaping ----------------------------------------------------------------------------

/** The new triangles within the mesh that also holds their surroundings */
class Patch {
  constructor(
    private readonly surface: HalfedgeMesh,
    private readonly region: Uint8Array,
    private readonly locked: Uint8Array,
    /** Number of the loop of each rim vertex, -1 for others */
    private readonly loopOf: Int32Array,
  ) {}

  private isNew(h: number): boolean {
    const triangle = Math.floor(h / 3);
    return triangle >= this.region.length || this.region[triangle] === 1;
  }

  forEachTriangle(visit: (h: number) => void): void {
    const { surface } = this;
    for (let h = 0; h < 3 * surface.triangleSlots; h += 3) if (surface.from[h] !== NONE && this.isNew(h)) visit(h);
  }

  /** Flags of the vertices that may move; only those in patches with some curvature if that is given */
  free(curvature?: number[]): Uint8Array {
    const { surface, locked } = this;
    const flags = new Uint8Array(surface.vertexSlots);
    const pieces = curvature ? this.pieces() : null;
    const loops = pieces ? this.loopsOf(pieces) : null;
    this.forEachTriangle((h) => {
      if (curvature && !(curvature[loops!.get(pieces![h / 3]) ?? -1] > 0)) return;
      for (let k = h; k < h + 3; k++) if (surface.from[k] >= locked.length || !locked[surface.from[k]]) flags[surface.from[k]] = 1;
    });
    return flags;
  }

  /**
   * Gives the patches their final shape, and draws those tighter that would intersect the mesh
   * or themselves
   */
  shapeWithin(mesh: MeshData, curvature: number[]): void {
    const { surface } = this;
    for (let round = 0; round < 2; round++) fairPatch(surface, this.free(curvature), 'plate');
    const curved = surface.positions.slice(0, 3 * surface.vertexSlots);
    const free = this.free();
    for (let round = 0; round < 3; round++) fairPatch(surface, free, 'membrane');
    const tight = surface.positions.slice(0, 3 * surface.vertexSlots);

    const pieces = this.pieces();
    const loops = this.loopsOf(pieces);
    const pieceOf = new Uint32Array(surface.vertexSlots);
    this.forEachTriangle((h) => {
      for (let k = h; k < h + 3; k++) pieceOf[surface.from[k]] = pieces[h / 3];
    });
    const share = new Map<number, number>();
    for (const [piece, loop] of loops) share.set(piece, curvature[loop] ?? 0);
    this.blend(tight, curved, free, pieceOf, share);
    for (const reduction of [0.5, 0.5, 0]) {
      const meeting = this.meeting(mesh, pieces);
      if (meeting.size === 0) return;
      for (const piece of meeting.keys()) share.set(piece, reduction * (share.get(piece) ?? 0));
      this.blend(tight, curved, free, pieceOf, share);
    }
  }

  /** The loop that each patch, given by its number, belongs to */
  private loopsOf(pieces: Uint32Array): Map<number, number> {
    const { from, twin } = this.surface;
    const loops = new Map<number, number>();
    this.forEachTriangle((start) => {
      for (let h = start; h < start + 3; h++) {
        if ((twin[h] === NONE || !this.isNew(twin[h])) && from[h] < this.loopOf.length) loops.set(pieces[start / 3], this.loopOf[from[h]]);
      }
    });
    return loops;
  }

  private blend(tight: Float64Array, curved: Float64Array, free: Uint8Array, pieceOf: Uint32Array, share: Map<number, number>): void {
    const { positions } = this.surface;
    for (let v = 0; v < pieceOf.length; v++) {
      if (!free[v]) continue;
      const s = share.get(pieceOf[v]) ?? 0;
      for (let k = 3 * v; k < 3 * v + 3; k++) positions[k] = tight[k] + s * (curved[k] - tight[k]);
    }
  }

  /** Flags of the patches that mostly lie on the mesh itself, as the filled outline of a flat sheet does */
  coveringMesh(mesh: MeshData): (h: number) => boolean {
    const pieces = this.pieces();
    const meeting = this.meeting(mesh, pieces);
    if (meeting.size === 0) return () => false;
    const triangles = new Map<number, number>();
    this.forEachTriangle((h) => triangles.set(pieces[h / 3], (triangles.get(pieces[h / 3]) ?? 0) + 1));
    return (h) => (meeting.get(pieces[h / 3]) ?? 0) > (triangles.get(pieces[h / 3]) ?? 0) / 2;
  }

  /** A number for each triangle that tells the separate patches apart */
  private pieces(): Uint32Array {
    const { twin, triangleSlots } = this.surface;
    const sets = new DisjointSets(triangleSlots);
    this.forEachTriangle((start) => {
      for (let h = start; h < start + 3; h++) if (twin[h] !== NONE && this.isNew(twin[h])) sets.union(start / 3, Math.floor(twin[h] / 3));
    });
    const piece = new Uint32Array(triangleSlots);
    for (let t = 0; t < triangleSlots; t++) piece[t] = sets.find(t);
    return piece;
  }

  /** For each patch that intersects itself, another one or the mesh, the number of triangles that do */
  private meeting(mesh: MeshData, pieces: Uint32Array): Map<number, number> {
    const { from, positions: p } = this.surface;
    const { positions, indices } = mesh;
    const low = [Infinity, Infinity, Infinity];
    const high = [-Infinity, -Infinity, -Infinity];
    const points: number[] = [];
    const owner: number[] = [];
    this.forEachTriangle((h) => {
      for (let k = h; k < h + 3; k++) {
        for (let axis = 0; axis < 3; axis++) {
          const value = Math.fround(p[3 * from[k] + axis]);
          points.push(value);
          low[axis] = Math.min(low[axis], value);
          high[axis] = Math.max(high[axis], value);
        }
      }
      owner.push(pieces[h / 3]);
    });
    const patchTriangles = owner.length;
    for (let c = 0; c < indices.length; c += 3) {
      const [a, b, d] = [3 * indices[c], 3 * indices[c + 1], 3 * indices[c + 2]];
      let isNear = true;
      for (let axis = 0; axis < 3 && isNear; axis++) {
        const [x, y, z] = [positions[a + axis], positions[b + axis], positions[d + axis]];
        isNear = Math.min(x, y, z) <= high[axis] && Math.max(x, y, z) >= low[axis];
      }
      if (!isNear) continue;
      for (const o of [a, b, d]) points.push(positions[o], positions[o + 1], positions[o + 2]);
    }
    const all = Float32Array.from(points);
    const tree = new TriangleTree({ positions: all, indices: Uint32Array.from({ length: all.length / 3 }, (_, i) => i) });
    const isMeeting = new Uint8Array(patchTriangles);
    countSelfIntersections(tree, (a, b) => {
      if (a < patchTriangles) isMeeting[a] = 1;
      if (b < patchTriangles) isMeeting[b] = 1;
    });
    const found = new Map<number, number>();
    for (let t = 0; t < patchTriangles; t++) if (isMeeting[t]) found.set(owner[t], (found.get(owner[t]) ?? 0) + 1);
    return found;
  }
}
