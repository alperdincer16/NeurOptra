/** Turning any triangle surface into a manifold one by cutting it open where it branches. */
import { buildEdgeTable, DisjointSets, isCollapsed, nextCorner, NONE, type EdgeTable } from './connectivity';

/** For each corner, the corner whose edge runs the other way in the only other triangle there; NONE elsewhere */
export function findTwins(indices: Uint32Array, { cornerEdges, edgeUse }: EdgeTable): Uint32Array {
  const twins = new Uint32Array(indices.length).fill(NONE);
  const first = new Uint32Array(edgeUse.length).fill(NONE);
  for (let c = 0; c < indices.length; c++) {
    const edge = cornerEdges[c];
    if (edgeUse[edge] !== 2 || isCollapsed(indices, c - (c % 3))) continue;
    const other = first[edge];
    if (other === NONE) first[edge] = c;
    else if (indices[other] !== indices[c]) {
      twins[c] = other;
      twins[other] = c;
    }
  }
  return twins;
}

export interface CutSurface {
  /** Triangles with separate vertices on both sides of every cut */
  readonly indices: Uint32Array;
  /** Vertex of the original surface behind each vertex; the first ones keep their number */
  readonly source: Uint32Array;
}

/** Gives every fan of triangles that is connected through `twins` its own vertex. Twins may also run the same way. */
export function separateFans(indices: Uint32Array, twins: Uint32Array, vertices: number): CutSurface {
  const sets = new DisjointSets(indices.length);
  for (let c = 0; c < indices.length; c++) {
    const twin = twins[c];
    if (twin === NONE || twin < c) continue;
    const isReversed = indices[twin] !== indices[c];
    sets.union(c, isReversed ? nextCorner(twin) : twin);
    sets.union(nextCorner(c), isReversed ? twin : nextCorner(twin));
  }
  const taken = new Uint8Array(vertices);
  const vertexOf = new Uint32Array(indices.length).fill(NONE);
  const extra: number[] = [];
  const out = new Uint32Array(indices.length);
  for (let c = 0; c < indices.length; c++) {
    const root = sets.find(c);
    if (vertexOf[root] === NONE) {
      const v = indices[c];
      if (taken[v]) {
        vertexOf[root] = vertices + extra.length;
        extra.push(v);
      } else {
        vertexOf[root] = v;
        taken[v] = 1;
      }
    }
    out[c] = vertexOf[root];
  }
  const source = new Uint32Array(vertices + extra.length);
  for (let v = 0; v < vertices; v++) source[v] = v;
  source.set(extra, vertices);
  return { indices: out, source };
}

export interface ManifoldForm extends CutSurface {
  readonly positions: Float32Array;
  readonly twins: Uint32Array;
  /** Vertices on a cut. They must keep their place, so that `source` can join the sides again. */
  readonly onCut: Uint8Array;
}

/**
 * The surface as a manifold with rims: collapsed triangles are left out, and it is cut open at
 * edges where more than two triangles meet or neighbors face opposite ways, and at vertices
 * where it touches itself.
 */
export function cutToManifold(positions: Float32Array, allIndices: Uint32Array): ManifoldForm {
  const kept = new Uint32Array(allIndices.length);
  let count = 0;
  for (let c = 0; c < allIndices.length; c += 3) {
    if (isCollapsed(allIndices, c)) continue;
    kept[count++] = allIndices[c];
    kept[count++] = allIndices[c + 1];
    kept[count++] = allIndices[c + 2];
  }
  const indices = kept.subarray(0, count);
  const vertices = positions.length / 3;
  const table = buildEdgeTable(indices, vertices);
  const twins = findTwins(indices, table);
  const cut = separateFans(indices, twins, vertices);
  const onCut = new Uint8Array(cut.source.length);
  const copies = new Uint8Array(vertices);
  for (let v = vertices; v < cut.source.length; v++) copies[cut.source[v]] = 1;
  for (let v = 0; v < cut.source.length; v++) onCut[v] = copies[cut.source[v]];
  // edges that were cut although both ends stayed in one piece, such as a slit inside the surface
  for (let c = 0; c < count; c++) {
    if (twins[c] !== NONE || table.edgeUse[table.cornerEdges[c]] === 1) continue;
    onCut[cut.indices[c]] = 1;
    onCut[cut.indices[nextCorner(c)]] = 1;
  }
  const separate = new Float32Array(3 * cut.source.length);
  for (let v = 0; v < cut.source.length; v++) {
    const s = 3 * cut.source[v];
    separate[3 * v] = positions[s];
    separate[3 * v + 1] = positions[s + 1];
    separate[3 * v + 2] = positions[s + 2];
  }
  return { positions: separate, indices: cut.indices, source: cut.source, twins, onCut };
}
