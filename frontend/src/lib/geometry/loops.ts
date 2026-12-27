/** Boundary loops of open surfaces: the rims of holes and the outlines of sheets. */
import { countEdgeUse, isCollapsed, nextCorner, NONE, previousCorner } from './connectivity';
import type { MeshTopology } from './contract';

export interface BoundaryLoops {
  /**
   * Closed rims as ordered vertex indices, without repeating the first one. They run in the
   * direction of the adjoining triangles' own edges: the surface lies to the left when seen from outside.
   * A rim that touches itself in a vertex is returned as several loops, so no loop repeats a vertex.
   */
  loops: Uint32Array[];
  /** Rims that end at an edge where more than two triangles meet and therefore do not close */
  openChains: Uint32Array[];
}

export function findBoundaryLoops(topology: MeshTopology): BoundaryLoops {
  const { indices, positions } = topology.mesh;
  const { triangleEdges, triangleNeighbors } = topology;
  const edgeUse = countEdgeUse(indices, triangleEdges, topology.edges.length / 2);
  const visited = new Uint8Array(edgeUse.length);
  const positionOnPath = new Int32Array(positions.length / 3).fill(-1);
  const result: BoundaryLoops = { loops: [], openChains: [] };

  /** The boundary corner that continues the rim at `vertex`, found by turning around the vertex */
  const follow = (corner: number, vertex: number): number => {
    let current = corner;
    for (let guard = 0; guard < indices.length; guard++) {
      // the other edge of this triangle that ends in `vertex`
      current = indices[nextCorner(current)] === vertex ? nextCorner(current) : previousCorner(current);
      const edge = triangleEdges[current];
      if (edgeUse[edge] === 1) return current;
      const neighbor = triangleNeighbors[current];
      if (neighbor === NONE) return NONE;
      const start = 3 * neighbor;
      current = triangleEdges[start] === edge ? start : triangleEdges[start + 1] === edge ? start + 1 : start + 2;
    }
    return NONE;
  };

  const trace = (firstCorner: number, from: number, to: number): { path: number[]; closed: boolean } => {
    const path = [from];
    let corner = firstCorner;
    let vertex = to;
    visited[triangleEdges[corner]] = 1;
    for (;;) {
      path.push(vertex);
      const next = follow(corner, vertex);
      if (next === firstCorner) {
        path.pop(); // back at `from`
        return { path, closed: true };
      }
      if (next === NONE || visited[triangleEdges[next]]) return { path, closed: false };
      visited[triangleEdges[next]] = 1;
      vertex = indices[next] === vertex ? indices[nextCorner(next)] : indices[next];
      corner = next;
    }
  };

  for (let start = 0; start < indices.length; start += 3) {
    if (isCollapsed(indices, start)) continue;
    for (let c = start; c < start + 3; c++) {
      const edge = triangleEdges[c];
      if (edgeUse[edge] !== 1 || visited[edge]) continue;
      const from = indices[c];
      const to = indices[nextCorner(c)];
      const forward = trace(c, from, to);
      if (forward.closed) {
        splitAtRepeatedVertices(forward.path, positionOnPath, result.loops);
      } else {
        const backward = trace(c, to, from).path.slice(2).reverse();
        result.openChains.push(Uint32Array.from([...backward, ...forward.path]));
      }
    }
  }
  return result;
}

/** Cuts a closed walk into simple loops wherever it returns to a vertex */
function splitAtRepeatedVertices(walk: number[], positionOnPath: Int32Array, loops: Uint32Array[]): void {
  const path: number[] = [];
  for (const vertex of walk) {
    const earlier = positionOnPath[vertex];
    if (earlier >= 0) {
      const loop = path.splice(earlier);
      for (const v of loop) positionOnPath[v] = -1;
      if (loop.length > 2) loops.push(Uint32Array.from(loop));
    }
    positionOnPath[vertex] = path.length;
    path.push(vertex);
  }
  for (const v of path) positionOnPath[v] = -1;
  if (path.length > 2) loops.push(Uint32Array.from(path));
}
