/**
 * Contract of the geometry engine.
 *
 * Every function is pure: inputs are never modified and results are new arrays, so a
 * MeshData can be shared by undo history, planning stages and renderers without copying.
 *
 * Units are millimetres, coordinates are case world (docs/API.md section 1), and triangles
 * are counter-clockwise seen from outside.
 *
 * Failures the user can act on are thrown as GeometryError with a message fit to show.
 */
import type { MeshData, Vec3 } from './mesh';

/** Half-space n·p + c >= 0 is the front. `normal` has unit length. */
export interface Plane { normal: Vec3; constant: number }

export type GeometryErrorCode =
  | 'not_solid'          // a closed manifold solid is required
  | 'empty_result'       // the operation would remove everything or changed nothing
  | 'no_selection'
  | 'too_large'
  | 'invalid_input'
  | 'internal';

export class GeometryError extends Error {
  readonly code: GeometryErrorCode;
  constructor(code: GeometryErrorCode, message: string) {
    super(message);
    this.name = 'GeometryError';
    this.code = code;
  }
}

/** Parametric tool solids, cheap to send to the worker and exact to build there. */
export type ToolSolid =
  /** Sphere swept from a to b (a === b gives a sphere): burr, ultrasonic aspirator */
  | { kind: 'capsule'; a: Vec3; b: Vec3; radius: number }
  /** Flat-ended cylinder or cone frustum: router, burr hole, corridor */
  | { kind: 'frustum'; a: Vec3; b: Vec3; radiusA: number; radiusB: number }
  /** Cylinder from a to b with a hemispherical tip at b: match-head burr */
  | { kind: 'matchhead'; a: Vec3; b: Vec3; radius: number }
  /** Unit cube centered on the origin (-0.5..0.5) placed by a column-major 4x4 matrix */
  | { kind: 'box'; matrix: number[] }
  /** Unit sphere (radius 1) placed by a column-major 4x4 matrix */
  | { kind: 'ellipsoid'; matrix: number[] }
  | { kind: 'mesh'; mesh: MeshData };

export interface SolidCheck {
  /** Closed, manifold and consistently oriented: usable in Boolean operations */
  solid: boolean;
  /** Why not, in words for the user; null when solid */
  problem: string | null;
}

/** The space inside a surface. Estimates where parts of it overlap, see overlap.ts */
export interface EnclosedSpace {
  /** What solid parts share counts once, and what cavities share is taken off once. Null when the surface is not closed */
  volumeMm3: number | null;
  /**
   * What is still wrong in `volumeMm3`: taken off it gives the space inside. 0 unless parts are inside out, which
   * subtract from the volume, and less than 0 then. In a surface that is so as a whole nothing is wrong.
   */
  overlapMm3: number;
  /** What solid parts share, or have inside them once more. What two of them share counts once here, what three share twice */
  sharedMm3: number;
  /** What cavities share, or have outside of the solid around them */
  sharedCavityMm3: number;
}

export interface MeshQuality extends EnclosedSpace {
  vertices: number;
  triangles: number;
  components: number;
  boundaryEdges: number;
  boundaryLoops: number;
  nonManifoldEdges: number;
  nonManifoldVertices: number;
  /** Edges whose two triangles disagree on orientation */
  misorientedEdges: number;
  degenerateTriangles: number;
  duplicateVertices: number;
  /** Null for non-manifold or open surfaces */
  genus: number | null;
  watertight: boolean;
  manifold: boolean;
  /** Pairs of intersecting, non-adjacent triangles; null when not checked */
  selfIntersections: number | null;
  /** Parts whose triangles face inwards although they are no cavity: their volume is subtracted */
  insideOutParts: number;
  areaMm2: number;
  edgeLengthMm: { min: number; mean: number; max: number };
  /** Smallest triangle angle over the mesh, and the share of triangles below 15 degrees */
  minAngleDeg: number;
  sliverFraction: number;
}

/** Distance between two surfaces in both directions, so that a part missing in either one counts */
export interface Deviation {
  /** Upper bound for every point of both surfaces, at most about 2 % above a distance that occurs */
  maxMm: number;
  /** Mean and 95th percentile by area, both surfaces with the same weight */
  meanMm: number;
  p95Mm: number;
  /** Per vertex of the first mesh: distance to the reference surface, positive outside it */
  perVertex: Float32Array;
}

export interface ClosestPair { distanceMm: number; pointA: Vec3; pointB: Vec3 }

export interface Section {
  /** xyz triplets in world coordinates; closed loops do not repeat their first point */
  loops: { points: Float32Array; closed: boolean }[];
  /** Enclosed area, holes subtracted. Null when a loop is open */
  areaMm2: number | null;
}

export interface VoxelGrid {
  dims: Vec3;
  /** Voxel index → world, row-major nested rows */
  worldFromVoxel: number[][];
}

export interface RepairOptions {
  weldToleranceMm?: number;       // default 1e-4
  removeDegenerate?: boolean;     // default true
  fixOrientation?: boolean;       // default true
  splitNonManifold?: boolean;     // default true
  fillHolesUpToPerimeterMm?: number; // default 0 = leave holes alone
  removeComponentsBelowMm3?: number; // default 0 = keep all
  /** Removes small open pieces that lie beside a closed surface and enclose nothing. Default false */
  removeLoosePieces?: boolean;
}
export interface RepairReport {
  weldedVertices: number;
  removedDegenerate: number;
  removedDuplicateTriangles: number;
  flippedTriangles: number;
  resolvedNonManifoldEdges: number;
  resolvedNonManifoldVertices: number;
  filledHoles: number;
  removedComponents: number;
  /** Open pieces that enclosed nothing beside a closed surface, and their area */
  removedLoosePieces?: { count: number; areaMm2: number };
  /** The surface was closed and would have been open, or enclosed something else. At most parts that were inside out were turned. */
  leftAsItWas?: true;
  /** Parts overlap and share edges, and nothing tells them apart: the surface was returned as it was */
  notToldApart?: true;
}

export interface GeometryApi {
  // ---- solids: all of them throw GeometryError('not_solid') for open or non-manifold input, and when a part of it is inside out
  checkSolid(mesh: MeshData): Promise<SolidCheck>;
  boolean(a: MeshData, b: MeshData, operation: 'union' | 'subtract' | 'intersect'): Promise<MeshData>;
  /** target minus the union of the tools */
  subtractTools(target: MeshData, tools: ToolSolid[]): Promise<{ mesh: MeshData; removedMm3: number }>;
  /** Cuts without kerf: both parts share the identical cut surface and add up to the target */
  splitBySolid(target: MeshData, cutter: MeshData): Promise<{ inside: MeshData; outside: MeshData }>;
  splitByPlane(target: MeshData, plane: Plane): Promise<{ front: MeshData; back: MeshData }>;
  toolMesh(tool: ToolSolid): Promise<MeshData>;

  /**
   * Interactive carving (drill, aspirator). The target stays loaded in the worker, so
   * each call only transfers the tools in and the current surface out.
   */
  carveBegin(target: MeshData): Promise<number>;
  carve(session: number, tools: ToolSolid[]): Promise<{ mesh: MeshData; removedMm3: number }>;
  carveEnd(session: number): Promise<void>;

  // ---- analysis
  /** `insideOut`: some parts are, so that `overlapMm3` is not 0 */
  measure(mesh: MeshData): Promise<EnclosedSpace & { areaMm2: number; insideOut: boolean }>;
  /** `selfIntersections` also looks for triangles that cross each other */
  quality(mesh: MeshData, options?: { selfIntersections?: boolean }): Promise<MeshQuality>;
  deviation(mesh: MeshData, reference: MeshData): Promise<Deviation>;
  clearance(a: MeshData, b: MeshData): Promise<ClosestPair>;
  /** Closest approach of a polyline to a surface; `alongMm` is the arc length from the first point */
  pathClearance(path: Vec3[], mesh: MeshData): Promise<ClosestPair & { alongMm: number }>;
  /** Stretches of a polyline inside a closed mesh, as arc lengths from its first point */
  pathInside(path: Vec3[], mesh: MeshData): Promise<{ fromMm: number; toMm: number }[]>;
  section(mesh: MeshData, plane: Plane): Promise<Section>;

  // ---- editing. `faces` limits the operation to those triangles
  smooth(mesh: MeshData, options: { method: 'taubin' | 'laplacian'; iterations: number; strength: number; faces?: Uint32Array }): Promise<MeshData>;
  /** At least one of the limits. Stops at whichever is reached first; `errorMm` bounds the surface change */
  simplify(mesh: MeshData, options: { targetTriangles?: number; toleranceMm?: number }): Promise<{ mesh: MeshData; errorMm: number }>;
  /** Isotropic remeshing, re-projected onto the input surface */
  remesh(mesh: MeshData, options: { edgeLengthMm: number; iterations?: number; faces?: Uint32Array }): Promise<{ mesh: MeshData; errorMm: number }>;
  /** `midpoint` keeps the shape exactly; `loop` smooths it. A face subset stays conforming with its surroundings */
  subdivide(mesh: MeshData, options: { method: 'midpoint' | 'loop'; faces?: Uint32Array }): Promise<MeshData>;
  repair(mesh: MeshData, options?: RepairOptions): Promise<{ mesh: MeshData; report: RepairReport }>;
  /**
   * Rebuilds a closed manifold surface through a voxel distance field. Last resort: `errorMm` tells
   * the price, `leftOut` which separate parts the new surface does not have
   */
  makeWatertight(mesh: MeshData, options: { voxelMm: number }): Promise<{ mesh: MeshData; errorMm: number; leftOut: { parts: number; areaMm2: number } }>;
  /** Triangulates and fairs boundary loops. `nearFaces` restricts it to loops touching those triangles */
  fillHoles(mesh: MeshData, options?: { maxPerimeterMm?: number; nearFaces?: Uint32Array }): Promise<{ mesh: MeshData; filled: number }>;
  /** Moves the faces by `offset` (or along their normals by `distanceMm`) and builds the side walls */
  extrude(mesh: MeshData, options: { faces: Uint32Array; distanceMm: number; direction?: Vec3 }): Promise<MeshData>;
  /** Turns a surface into a solid sheet of the given thickness, towards the inside */
  thicken(mesh: MeshData, options: { thicknessMm: number }): Promise<MeshData>;
  deleteFaces(mesh: MeshData, faces: Uint32Array): Promise<MeshData>;
  extractFaces(mesh: MeshData, faces: Uint32Array): Promise<{ selected: MeshData; rest: MeshData }>;
  /** Connected components, largest first */
  separate(mesh: MeshData): Promise<MeshData[]>;
  /** Concatenation without a Boolean; overlapping parts stay overlapping */
  merge(meshes: MeshData[]): Promise<MeshData>;

  // ---- voxels
  /** Preview quality only; the authoritative surface is built by the server */
  meshFromMask(mask: Uint8Array, grid: VoxelGrid, options?: { smoothIterations?: number }): Promise<MeshData>;
  maskFromMesh(mesh: MeshData, grid: VoxelGrid): Promise<Uint8Array>;

  // ---- transport and rendering
  encode(mesh: MeshData): Promise<Uint8Array>;
  decode(npmg: ArrayBuffer): Promise<MeshData>;
  /** Index buffer into the SAME vertices with about `targetTriangles` triangles, for drawing while the camera moves */
  lodIndices(mesh: MeshData, targetTriangles: number): Promise<Uint32Array>;
}

// ======================================================================================
// Synchronous part, used on the main thread while the pointer moves
// ======================================================================================

/** Lazily built connectivity of one immutable mesh. Cache one per MeshData. (topology.ts) */
export interface MeshTopology {
  readonly mesh: MeshData;
  /** Unique undirected edges as vertex pairs (a < b): [a0, b0, a1, b1, ...] */
  readonly edges: Uint32Array;
  /** Edge index of each triangle corner's edge (corner k → edge k,k+1): 3 per triangle */
  readonly triangleEdges: Uint32Array;
  /** Compressed rows: triangles around vertex v are vertexTriangles[offsets[v] .. offsets[v + 1]] */
  readonly vertexTriangleOffsets: Uint32Array;
  readonly vertexTriangles: Uint32Array;
  /** Neighboring vertices in compressed rows */
  readonly vertexNeighborOffsets: Uint32Array;
  readonly vertexNeighbors: Uint32Array;
  /** Triangle on the other side of each corner's edge, or 0xffffffff at a boundary or non-manifold edge: 3 per triangle */
  readonly triangleNeighbors: Uint32Array;
}

export type SelectionMode = 'vertex' | 'edge' | 'face';
/** Sorted, unique element indices. Edges are indices into MeshTopology.edges. */
export interface Selection { mode: SelectionMode; elements: Uint32Array }

/** selection.ts */
export interface SelectionApi {
  combine(current: Selection, added: Selection, how: 'replace' | 'add' | 'subtract' | 'intersect'): Selection;
  /** One ring outwards */
  expand(topology: MeshTopology, selection: Selection): Selection;
  contract(topology: MeshTopology, selection: Selection): Selection;
  invert(topology: MeshTopology, selection: Selection): Selection;
  /** Everything connected to the given elements */
  connected(topology: MeshTopology, selection: Selection): Selection;
  convert(topology: MeshTopology, selection: Selection, mode: SelectionMode): Selection;
  toFaces(topology: MeshTopology, selection: Selection): Uint32Array;
  toVertices(topology: MeshTopology, selection: Selection): Uint32Array;
  /** Elements inside a sphere, reachable over the surface from the seed triangle, so a brush never leaks to the far side of a thin wall */
  withinSphere(topology: MeshTopology, seedTriangle: number, center: Vec3, radius: number, mode: SelectionMode): Selection;
  /**
   * Elements whose screen position lies inside a closed polygon (lasso, polygon and box selection).
   * `viewProjection` is column-major world → clip; the polygon is in normalized device coordinates.
   * With `visibleOnly`, triangles facing away from `eye` are skipped (occlusion is the caller's concern through `accept`).
   */
  withinScreenPolygon(
    topology: MeshTopology,
    polygon: [number, number][],
    viewProjection: ArrayLike<number>,
    mode: SelectionMode,
    options?: { visibleOnly?: boolean; eye?: Vec3; accept?: (element: number, point: Vec3) => boolean },
  ): Selection;
  /** Boundary loops as ordered vertex indices */
  boundaryLoops(topology: MeshTopology): Uint32Array[];
}

export type SculptTool = 'draw' | 'inflate' | 'flatten' | 'smooth' | 'grab' | 'pinch';
export interface SculptBrush {
  tool: SculptTool;
  radiusMm: number;
  /** 0..1 */
  strength: number;
  falloff: 'smooth' | 'sphere' | 'linear' | 'constant';
  /** Push instead of pull, deflate, expand instead of pinch */
  invert: boolean;
  /** Largest distance a vertex may move away from its position at the start of the stroke; 0 = unlimited */
  maxDepthMm: number;
}

/**
 * One brush stroke (sculpt.ts). The input mesh is copied once at construction and never changed.
 * Positions are edited in place in `positions` so the renderer can upload just the touched range.
 */
export interface SculptStroke {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  /**
   * Applies one dab and returns the indices of moved vertices (valid until the next call).
   * `delta` is the pointer movement in world space since the last dab and only used by `grab`,
   * which keeps acting on the vertices it caught at the first dab.
   */
  dab(input: { center: Vec3; seedTriangle: number; delta?: Vec3 }): Uint32Array;
  /** The finished mesh; shares no memory with the input */
  finish(): MeshData;
}
/** `mask`: vertices that may move, one byte each; omitted = all */
export type BeginSculpt = (topology: MeshTopology, brush: SculptBrush, mask?: Uint8Array) => SculptStroke;
