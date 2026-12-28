/** Joining surfaces that meet without sharing vertices. */
import { buildEdgeTable, DisjointSets, nextCorner, NONE } from './connectivity';
import { resolveSeams } from './junctions';
import { vertexCount, type MeshData } from './mesh';
import { compactMesh } from './parts';
import { mergeCloseVertices } from './weld';

/**
 * The surface with open edges joined where they coincide exactly and face the same way. Many
 * files give every triangle or every patch vertices of its own; an operation that took such
 * seams for rims would tear the surface open there. No point moves, nothing connected is
 * separated, and the triangles keep their order. Without seams the result is `mesh` itself.
 */
export function joinSeams(mesh: MeshData): MeshData {
  const joined = findSeams(mesh);
  return joined ? compactMesh(mesh.positions, mesh.indices.map((v) => joined[v])) : mesh;
}

/** For each vertex the one that stands for all vertices joined with it, or null when there are no seams */
export function findSeams(mesh: MeshData): Uint32Array | null {
  const { positions, indices } = mesh;
  const vertices = vertexCount(mesh);
  const table = buildEdgeTable(indices, vertices);
  const { cornerEdges, edgeUse } = table;
  if (!edgeUse.includes(1)) return null;
  const merged = joinOpenVertices(mesh, 0, table);
  if (merged.every((v, c) => v === indices[c])) return null;
  const { partner } = resolveSeams(positions, merged, buildEdgeTable(merged, vertices), false);
  const isOpen = (corner: number): boolean => edgeUse[cornerEdges[corner]] === 1;
  const sets = new DisjointSets(vertices);
  let count = 0;
  for (let c = 0; c < partner.length; c++) {
    const d = partner[c];
    // surfaces that face opposite ways have no common inside
    if (d === NONE || d < c || !isOpen(c) || !isOpen(d) || merged[c] === merged[d]) continue;
    sets.union(indices[c], indices[nextCorner(d)]);
    sets.union(indices[nextCorner(c)], indices[d]);
    count++;
  }
  return count > 0 ? Uint32Array.from({ length: vertices }, (_, v) => sets.find(v)) : null;
}

/**
 * The index buffer after merging vertices at open or crowded edges that lie within the
 * tolerance. Vertices inside an intact surface have nothing to be joined to and are left alone,
 * even where another surface touches them.
 */
export function joinOpenVertices(
  { positions, indices }: MeshData,
  tolerance: number,
  { edges, edgeUse } = buildEdgeTable(indices, positions.length / 3),
): Uint32Array {
  const vertices = positions.length / 3;
  const isOpen = new Uint8Array(vertices);
  for (let e = 0; e < edgeUse.length; e++) if (edgeUse[e] !== 2 && edges[2 * e] !== edges[2 * e + 1]) isOpen[edges[2 * e]] = isOpen[edges[2 * e + 1]] = 1;
  const open: number[] = [];
  for (let v = 0; v < vertices; v++) if (isOpen[v]) open.push(v);
  const points = new Float32Array(3 * open.length);
  open.forEach((v, i) => {
    for (let k = 0; k < 3; k++) points[3 * i + k] = positions[3 * v + k];
  });
  const { remap, count } = mergeCloseVertices(points, tolerance);
  const first = new Uint32Array(count).fill(NONE);
  const target = new Uint32Array(vertices);
  for (let v = 0; v < vertices; v++) target[v] = v;
  open.forEach((v, i) => {
    if (first[remap[i]] === NONE) first[remap[i]] = v;
    target[v] = first[remap[i]];
  });
  return indices.map((v) => target[v]);
}
