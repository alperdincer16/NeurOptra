/** Quality report of a mesh: connectivity defects, triangle shapes, area and volume. */
import { auditEdges, closedForm, signedVolume } from './audit';
import { treeOf } from './bvh';
import { buildEdgeTable, DisjointSets, findComponents, isCollapsed, nextCorner, type EdgeTable } from './connectivity';
import type { MeshQuality } from './contract';
import { countSelfIntersections } from './intersections';
import { findBoundaryLoops } from './loops';
import { vertexCount, type MeshData } from './mesh';
import { measureParts, partsInsideOut } from './outward';
import { miscountedVolume } from './overlap';
import { buildTopology } from './topology';
import { degenerateFlags, squaredLength } from './triangles';
import { mergeEqualVertices } from './weld';

const SLIVER_DEGREES = 15;

/**
 * Definitions, where the names leave room:
 * - watertight: no edge has just one triangle. manifold: every edge has at most two triangles and
 *   the triangles around every vertex form one fan. A surface that is both, without
 *   misoriented edges, is a solid.
 * - nonManifoldVertices: vertices where separate fans of triangles touch in one point.
 * - degenerateTriangles: triangles flatter than the resolution of the coordinates.
 * - duplicateVertices: vertices at exactly the position of an earlier one.
 * - components: pieces whose triangles share no vertex index.
 */
export function meshQuality(mesh: MeshData, againstItself = false): MeshQuality {
  const { indices } = mesh;
  const vertices = vertexCount(mesh);
  const triangles = indices.length / 3;
  const table = buildEdgeTable(indices, vertices);
  const audit = auditEdges(indices, table);
  const { count: components, ofVertex } = findComponents(indices, vertices);
  const nonManifoldVertices = countSplitVertices(indices, vertices, table);
  const manifold = audit.nonManifold === 0 && nonManifoldVertices === 0;
  const watertight = triangles > 0 && audit.boundary === 0;

  let boundaryLoops = 0;
  if (audit.boundary > 0) {
    const { loops, openChains } = findBoundaryLoops(buildTopology(mesh));
    boundaryLoops = loops.length + openChains.length;
  }
  const flags = degenerateFlags(mesh);
  let degenerateTriangles = 0;
  for (let t = 0; t < triangles; t++) degenerateTriangles += flags[t];

  let genus: number | null = null;
  if (watertight && manifold && audit.misoriented === 0) {
    let used = 0;
    for (let v = 0; v < vertices; v++) if (ofVertex[v] < components) used++;
    genus = components - (used - table.edgeUse.length + triangles) / 2;
  }
  const shape = triangleShapes(mesh);
  const closed = audit.unbalanced === 0 && triangles > 0 ? mesh : closedForm(mesh);
  const surface = closed ?? mesh;
  const miscount = againstItself && closed ? miscountedVolume(closed) : null;
  return {
    vertices,
    triangles,
    components,
    boundaryEdges: audit.boundary,
    boundaryLoops,
    nonManifoldEdges: audit.nonManifold,
    nonManifoldVertices,
    misorientedEdges: audit.misoriented,
    degenerateTriangles,
    duplicateVertices: vertices - mergeEqualVertices(mesh.positions).count,
    genus,
    watertight,
    manifold,
    selfIntersections: againstItself ? countSelfIntersections(treeOf(mesh)) : null,
    insideOutParts: partsInsideOut(surface, surface === mesh ? measureParts(mesh, table) : undefined)?.reduce((sum, turned) => sum + turned, 0) ?? 0,
    areaMm2: shape.area,
    volumeMm3: closed ? Math.abs(signedVolume(closed)) : null,
    overlapMm3: miscount && miscount.doubleMm3 + miscount.missingMm3,
    edgeLengthMm: edgeLengths(mesh, table),
    minAngleDeg: shape.minAngle,
    sliverFraction: shape.slivers,
  };
}

/** Vertices whose triangles fall into several groups that share no edge */
function countSplitVertices(indices: Uint32Array, vertices: number, table: EdgeTable): number {
  const fans = cornerFans(indices, table);
  const firstFan = new Uint32Array(vertices);
  const split = new Uint8Array(vertices);
  let count = 0;
  for (let c = 0; c < indices.length; c++) {
    if (isCollapsed(indices, c - (c % 3))) continue;
    const fan = fans.find(c) + 1;
    const v = indices[c];
    if (firstFan[v] === 0) firstFan[v] = fan;
    else if (firstFan[v] !== fan && !split[v]) {
      split[v] = 1;
      count++;
    }
  }
  return count;
}

/** Groups the corners at each vertex by the triangles that hang together around it through shared edges */
function cornerFans(indices: Uint32Array, { cornerEdges, edgeUse }: EdgeTable): DisjointSets {
  const sets = new DisjointSets(indices.length);
  const seen = new Uint32Array(edgeUse.length); // first corner of each edge, plus one
  for (let c = 0; c < indices.length; c++) {
    if (isCollapsed(indices, c - (c % 3))) continue;
    const edge = cornerEdges[c];
    if (seen[edge] === 0) {
      seen[edge] = c + 1;
      continue;
    }
    const other = seen[edge] - 1;
    const sameWay = indices[other] === indices[c];
    sets.union(c, sameWay ? other : nextCorner(other));
    sets.union(nextCorner(c), sameWay ? nextCorner(other) : other);
  }
  return sets;
}

function edgeLengths(mesh: MeshData, { edges, edgeUse }: EdgeTable): MeshQuality['edgeLengthMm'] {
  const { positions } = mesh;
  let min = Infinity;
  let max = 0;
  let sum = 0;
  let count = 0;
  for (let e = 0; e < edgeUse.length; e++) {
    if (edgeUse[e] === 0) continue; // only in collapsed triangles
    const length = Math.sqrt(squaredLength(positions, 3 * edges[2 * e], positions, 3 * edges[2 * e + 1]));
    if (length < min) min = length;
    if (length > max) max = length;
    sum += length;
    count++;
  }
  return count === 0 ? { min: 0, mean: 0, max: 0 } : { min, mean: sum / count, max };
}

function triangleShapes(mesh: MeshData): { area: number; minAngle: number; slivers: number } {
  const { positions, indices } = mesh;
  const sliverCosine = Math.cos((SLIVER_DEGREES * Math.PI) / 180);
  let doubled = 0;
  let largestCosine = -1;
  let slivers = 0;
  for (let c = 0; c < indices.length; c += 3) {
    const a = 3 * indices[c];
    const b = 3 * indices[c + 1];
    const d = 3 * indices[c + 2];
    const ux = positions[b] - positions[a];
    const uy = positions[b + 1] - positions[a + 1];
    const uz = positions[b + 2] - positions[a + 2];
    const vx = positions[d] - positions[a];
    const vy = positions[d + 1] - positions[a + 1];
    const vz = positions[d + 2] - positions[a + 2];
    const wx = vx - ux;
    const wy = vy - uy;
    const wz = vz - uz;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    doubled += Math.sqrt(nx * nx + ny * ny + nz * nz);
    const uu = ux * ux + uy * uy + uz * uz;
    const vv = vx * vx + vy * vy + vz * vz;
    const ww = wx * wx + wy * wy + wz * wz;
    // the smallest angle lies between the two longest edges
    const cosine =
      uu <= vv && uu <= ww ? (vx * wx + vy * wy + vz * wz) / Math.sqrt(vv * ww)
      : vv <= ww ? -(ux * wx + uy * wy + uz * wz) / Math.sqrt(uu * ww)
      : (ux * vx + uy * vy + uz * vz) / Math.sqrt(uu * vv);
    if (cosine > largestCosine) largestCosine = cosine;
    if (!(cosine <= sliverCosine)) slivers++; // also counts triangles that shrank to a point
    if (cosine !== cosine) largestCosine = 1;
  }
  const triangles = indices.length / 3;
  return {
    area: doubled / 2,
    minAngle: triangles === 0 ? 0 : (Math.acos(Math.min(1, largestCosine)) * 180) / Math.PI,
    slivers: triangles === 0 ? 0 : slivers / triangles,
  };
}
