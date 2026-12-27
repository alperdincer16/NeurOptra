/**
 * Connectivity kernels on raw index buffers: unique edges, incidence lists, components.
 * Everything runs on typed arrays with integer keys; a 200k triangle mesh takes milliseconds.
 *
 * A "corner" is a position in the index buffer. Corner c belongs to triangle floor(c / 3) and
 * stands for the edge from its vertex to the next vertex of the triangle. Triangles that use a
 * vertex twice are called collapsed; they enclose nothing and never separate other triangles.
 */

/** "No element" in every index table of the geometry engine */
export const NONE = 0xffffffff;

export const nextCorner = (corner: number): number => (corner % 3 === 2 ? corner - 2 : corner + 1);
export const previousCorner = (corner: number): number => (corner % 3 === 0 ? corner + 2 : corner - 1);

export interface EdgeTable {
  /**
   * Undirected edges as vertex pairs with a < b, ordered by a. Collapsed triangles contribute
   * an edge with a === b, so that every corner has an edge.
   */
  readonly edges: Uint32Array;
  /** Edge of each corner */
  readonly cornerEdges: Uint32Array;
  /** Triangles on each edge, collapsed ones not counted: 1 at a boundary, 2 inside a manifold surface */
  readonly edgeUse: Uint32Array;
}

/**
 * Finds the unique edges by bucketing the corners by their smaller vertex. Within a bucket the
 * larger vertex is marked, so the cost is linear for any valence and no hashing is needed.
 */
export function buildEdgeTable(indices: Uint32Array, vertices: number): EdgeTable {
  const corners = indices.length;
  const start = new Uint32Array(vertices + 1);
  for (let c = 0; c < corners; c += 3) {
    const a = indices[c];
    const b = indices[c + 1];
    const d = indices[c + 2];
    start[(a < b ? a : b) + 1]++;
    start[(b < d ? b : d) + 1]++;
    start[(d < a ? d : a) + 1]++;
  }
  for (let v = 0; v < vertices; v++) start[v + 1] += start[v];
  const cursor = start.slice(0, vertices);
  const order = new Uint32Array(corners);
  for (let c = 0; c < corners; c += 3) {
    const a = indices[c];
    const b = indices[c + 1];
    const d = indices[c + 2];
    order[cursor[a < b ? a : b]++] = c;
    order[cursor[b < d ? b : d]++] = c + 1;
    order[cursor[d < a ? d : a]++] = c + 2;
  }

  const cornerEdges = new Uint32Array(corners);
  const pairs = new Uint32Array(corners * 2);
  const seenBy = new Uint32Array(vertices).fill(NONE);
  const edgeTo = new Uint32Array(vertices);
  let count = 0;
  for (let low = 0; low < vertices; low++) {
    for (let i = start[low]; i < start[low + 1]; i++) {
      const corner = order[i];
      const a = indices[corner];
      const b = indices[corner % 3 === 2 ? corner - 2 : corner + 1];
      const high = a === low ? b : a;
      if (seenBy[high] !== low) {
        seenBy[high] = low;
        edgeTo[high] = count;
        pairs[2 * count] = low;
        pairs[2 * count + 1] = high;
        count++;
      }
      cornerEdges[corner] = edgeTo[high];
    }
  }
  const edges = pairs.slice(0, 2 * count);
  return { edges, cornerEdges, edgeUse: countEdgeUse(indices, cornerEdges, count) };
}

/** Number of triangles on each edge, collapsed triangles not counted */
export function countEdgeUse(indices: Uint32Array, cornerEdges: Uint32Array, edgeCount: number): Uint32Array {
  const use = new Uint32Array(edgeCount);
  for (let c = 0; c < indices.length; c += 3) {
    if (isCollapsed(indices, c)) continue;
    use[cornerEdges[c]]++;
    use[cornerEdges[c + 1]]++;
    use[cornerEdges[c + 2]]++;
  }
  return use;
}

/** Whether the triangle starting at this corner uses a vertex twice */
export function isCollapsed(indices: Uint32Array, corner: number): boolean {
  const a = indices[corner];
  const b = indices[corner + 1];
  const d = indices[corner + 2];
  return a === b || b === d || d === a;
}

/** Triangle across each corner's edge; NONE at boundaries and where more than two triangles meet */
export function buildTriangleNeighbors(indices: Uint32Array, table: EdgeTable): Uint32Array {
  const { cornerEdges, edgeUse } = table;
  const neighbors = new Uint32Array(cornerEdges.length).fill(NONE);
  const firstCorner = new Uint32Array(edgeUse.length).fill(NONE);
  for (let start = 0; start < cornerEdges.length; start += 3) {
    if (isCollapsed(indices, start)) continue;
    for (let c = start; c < start + 3; c++) {
      const edge = cornerEdges[c];
      if (edgeUse[edge] !== 2) continue;
      const other = firstCorner[edge];
      if (other === NONE) {
        firstCorner[edge] = c;
      } else {
        neighbors[c] = (other / 3) | 0;
        neighbors[other] = (c / 3) | 0;
      }
    }
  }
  return neighbors;
}

export interface CompressedRows {
  readonly offsets: Uint32Array;
  readonly values: Uint32Array;
}

/** Triangles around each vertex. A collapsed triangle appears once per distinct vertex. */
export function buildVertexTriangles(indices: Uint32Array, vertices: number): CompressedRows {
  const offsets = new Uint32Array(vertices + 1);
  for (let c = 0; c < indices.length; c += 3) {
    const a = indices[c];
    const b = indices[c + 1];
    const d = indices[c + 2];
    offsets[a + 1]++;
    if (b !== a) offsets[b + 1]++;
    if (d !== a && d !== b) offsets[d + 1]++;
  }
  for (let v = 0; v < vertices; v++) offsets[v + 1] += offsets[v];
  const cursor = offsets.slice(0, vertices);
  const values = new Uint32Array(offsets[vertices]);
  for (let c = 0, t = 0; c < indices.length; c += 3, t++) {
    const a = indices[c];
    const b = indices[c + 1];
    const d = indices[c + 2];
    values[cursor[a]++] = t;
    if (b !== a) values[cursor[b]++] = t;
    if (d !== a && d !== b) values[cursor[d]++] = t;
  }
  return { offsets, values };
}

/** Vertices connected to each vertex by an edge */
export function buildVertexNeighbors(edges: Uint32Array, vertices: number): CompressedRows {
  const offsets = new Uint32Array(vertices + 1);
  for (let e = 0; e < edges.length; e += 2) {
    if (edges[e] === edges[e + 1]) continue;
    offsets[edges[e] + 1]++;
    offsets[edges[e + 1] + 1]++;
  }
  for (let v = 0; v < vertices; v++) offsets[v + 1] += offsets[v];
  const cursor = offsets.slice(0, vertices);
  const values = new Uint32Array(offsets[vertices]);
  for (let e = 0; e < edges.length; e += 2) {
    const a = edges[e];
    const b = edges[e + 1];
    if (a === b) continue;
    values[cursor[a]++] = b;
    values[cursor[b]++] = a;
  }
  return { offsets, values };
}

/** Disjoint sets over 0..n-1 with path halving */
export class DisjointSets {
  readonly parent: Uint32Array;

  constructor(size: number) {
    this.parent = new Uint32Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }

  find(element: number): number {
    const parent = this.parent;
    while (parent[element] !== element) {
      parent[element] = parent[parent[element]];
      element = parent[element];
    }
    return element;
  }

  /** The smaller root wins, which keeps results independent of the order of the unions */
  union(a: number, b: number): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA < rootB) this.parent[rootB] = rootA;
    else if (rootB < rootA) this.parent[rootA] = rootB;
  }
}

export interface Components {
  readonly count: number;
  /** Component of each triangle, numbered in the order of their first triangle */
  readonly ofTriangle: Uint32Array;
  /** Component of each vertex; NONE for vertices no triangle uses */
  readonly ofVertex: Uint32Array;
}

/** Connected pieces of the surface. Triangles that share a vertex index are connected. */
export function findComponents(indices: Uint32Array, vertices: number): Components {
  const sets = new DisjointSets(vertices);
  for (let c = 0; c < indices.length; c += 3) {
    sets.union(indices[c], indices[c + 1]);
    sets.union(indices[c], indices[c + 2]);
  }
  const label = new Uint32Array(vertices).fill(NONE);
  const ofTriangle = new Uint32Array(indices.length / 3);
  let count = 0;
  for (let c = 0, t = 0; c < indices.length; c += 3, t++) {
    const root = sets.find(indices[c]);
    if (label[root] === NONE) label[root] = count++;
    ofTriangle[t] = label[root];
  }
  const ofVertex = new Uint32Array(vertices).fill(NONE);
  for (let c = 0; c < indices.length; c++) ofVertex[indices[c]] = ofTriangle[(c / 3) | 0];
  return { count, ofTriangle, ofVertex };
}
