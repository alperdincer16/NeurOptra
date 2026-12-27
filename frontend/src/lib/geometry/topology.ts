/** Connectivity of immutable meshes, built once per mesh and shared by selection, sculpting and editing. */
import {
  buildEdgeTable,
  buildTriangleNeighbors,
  buildVertexNeighbors,
  buildVertexTriangles,
} from './connectivity';
import type { MeshTopology } from './contract';
import { vertexCount, type MeshData } from './mesh';

/**
 * Builds the connectivity tables of a mesh. Works for any index buffer: open, non-manifold and
 * degenerate triangles included. A triangle that uses a vertex twice contributes an edge whose
 * two vertices are equal, so `triangleEdges` never holds an invalid index.
 */
export function buildTopology(mesh: MeshData): MeshTopology {
  const vertices = vertexCount(mesh);
  const table = buildEdgeTable(mesh.indices, vertices);
  const aroundVertex = buildVertexTriangles(mesh.indices, vertices);
  const nextTo = buildVertexNeighbors(table.edges, vertices);
  return {
    mesh,
    edges: table.edges,
    triangleEdges: table.cornerEdges,
    vertexTriangleOffsets: aroundVertex.offsets,
    vertexTriangles: aroundVertex.values,
    vertexNeighborOffsets: nextTo.offsets,
    vertexNeighbors: nextTo.values,
    triangleNeighbors: buildTriangleNeighbors(mesh.indices, table),
  };
}

const cache = new WeakMap<MeshData, MeshTopology>();

/** The topology of a mesh, built on first use and kept as long as the mesh object lives */
export function topologyOf(mesh: MeshData): MeshTopology {
  let topology = cache.get(mesh);
  if (!topology) {
    topology = buildTopology(mesh);
    cache.set(mesh, topology);
  }
  return topology;
}

/**
 * Registers the topology of a mesh that differs from `topology.mesh` only in its vertex
 * positions, as after a sculpting stroke. `topologyOf(mesh)` is then free.
 */
export function adoptTopology(topology: MeshTopology, mesh: MeshData): MeshTopology {
  const adopted = { ...topology, mesh };
  cache.set(mesh, adopted);
  return adopted;
}
