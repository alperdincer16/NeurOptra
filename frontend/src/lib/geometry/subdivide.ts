/** Splitting triangles into smaller ones, exactly or with smoothing. */
import { buildEdgeTable, isCollapsed, previousCorner, nextCorner, NONE, type EdgeTable } from './connectivity';
import { GeometryError } from './contract';
import { vertexCount, type MeshData } from './mesh';
import { compactMesh } from './parts';
import { joinSeams } from './seams';
import { squaredLength } from './triangles';
import { assertMesh, assertSelection, faceFlags, formatCount, MAX_TRIANGLES } from './validate';

export interface SubdivideOptions {
  method: 'midpoint' | 'loop';
  faces?: Uint32Array;
}

/**
 * Splits every selected triangle into four. Unselected neighbors are split into two or three so
 * that no cracks appear; everything else keeps its triangles.
 *
 * `midpoint` puts the new vertices onto the edges and leaves the shape as it is. `loop` applies
 * the smoothing rules of Loop (1987), with the rim rules for open edges; with a selection, only
 * its inside is smoothed and its border stays in place.
 */
export function subdivideMesh(input: MeshData, { method, faces }: SubdivideOptions): MeshData {
  assertMesh(input);
  if (faces) assertSelection(faces);
  const mesh = joinSeams(input);
  const { positions } = mesh;
  const flags = faces ? faceFlags(mesh, faces) : null;
  const { indices, selected } = withoutCollapsed(mesh.indices, flags);
  const vertices = vertexCount(mesh);
  const table = buildEdgeTable(indices, vertices);
  const { cornerEdges, edges, edgeUse } = table;

  const middle = new Uint32Array(edgeUse.length).fill(NONE);
  for (let c = 0; c < indices.length; c++) if (!selected || selected[(c / 3) | 0]) middle[cornerEdges[c]] = 0;
  let added = 0;
  for (let e = 0; e < middle.length; e++) if (middle[e] === 0) middle[e] = vertices + added++;
  let triangles = indices.length / 3;
  for (let c = 0; c < indices.length; c++) if (middle[cornerEdges[c]] !== NONE) triangles++;
  if (triangles > MAX_TRIANGLES) {
    throw new GeometryError(
      'too_large',
      `This would create ${formatCount(triangles)} triangles; the limit is ${formatCount(MAX_TRIANGLES)}. Select a smaller area or simplify first.`,
    );
  }

  const outPositions = new Float32Array(3 * (vertices + added));
  outPositions.set(positions);
  for (let e = 0; e < middle.length; e++) {
    if (middle[e] === NONE) continue;
    const a = 3 * edges[2 * e];
    const b = 3 * edges[2 * e + 1];
    for (let k = 0; k < 3; k++) outPositions[3 * middle[e] + k] = (positions[a + k] + positions[b + k]) / 2;
  }
  if (method === 'loop') applyLoopRules(positions, indices, selected, table, middle, outPositions);

  const outIndices = new Uint32Array(3 * triangles);
  let out = 0;
  const emit = (a: number, b: number, c: number): void => {
    outIndices[out++] = a;
    outIndices[out++] = b;
    outIndices[out++] = c;
  };
  for (let c = 0; c < indices.length; c += 3) {
    const m0 = middle[cornerEdges[c]];
    const m1 = middle[cornerEdges[c + 1]];
    const m2 = middle[cornerEdges[c + 2]];
    const split = (m0 !== NONE ? 1 : 0) + (m1 !== NONE ? 1 : 0) + (m2 !== NONE ? 1 : 0);
    if (split === 0) {
      emit(indices[c], indices[c + 1], indices[c + 2]);
    } else if (split === 3) {
      emit(indices[c], m0, m2);
      emit(m0, indices[c + 1], m1);
      emit(m2, m1, indices[c + 2]);
      emit(m0, m1, m2);
    } else {
      // turn the triangle so that the first edge is split and, with two splits, the last one is not
      const turn = split === 1 ? (m0 !== NONE ? 0 : m1 !== NONE ? 1 : 2) : m0 === NONE ? 1 : m1 === NONE ? 2 : 0;
      const first = c + turn;
      const second = nextCorner(first);
      const third = previousCorner(first);
      const [p, q, r] = [indices[first], indices[second], indices[third]];
      const onFirst = middle[cornerEdges[first]];
      if (split === 1) {
        emit(p, onFirst, r);
        emit(onFirst, q, r);
      } else {
        const onSecond = middle[cornerEdges[second]];
        emit(onFirst, q, onSecond);
        // the rest is a quadrilateral p, onFirst, onSecond, r; its shorter diagonal gives better triangles
        const direct = squaredLength(outPositions, 3 * p, outPositions, 3 * onSecond);
        if (direct <= squaredLength(outPositions, 3 * onFirst, outPositions, 3 * r)) {
          emit(p, onFirst, onSecond);
          emit(p, onSecond, r);
        } else {
          emit(p, onFirst, r);
          emit(onFirst, onSecond, r);
        }
      }
    }
  }
  return compactMesh(outPositions, outIndices);
}

function withoutCollapsed(indices: Uint32Array, flags: Uint8Array | null): { indices: Uint32Array; selected: Uint8Array | null } {
  const kept = new Uint32Array(indices.length);
  const selected = flags ? new Uint8Array(flags.length) : null;
  let count = 0;
  for (let c = 0; c < indices.length; c += 3) {
    if (isCollapsed(indices, c)) continue;
    kept[count] = indices[c];
    kept[count + 1] = indices[c + 1];
    kept[count + 2] = indices[c + 2];
    if (flags && selected) selected[count / 3] = flags[c / 3];
    count += 3;
  }
  return { indices: kept.subarray(0, count), selected };
}

/** Moves the vertices and the new edge vertices to where Loop's scheme puts them */
function applyLoopRules(
  positions: Float32Array,
  indices: Uint32Array,
  selected: Uint8Array | null,
  { cornerEdges, edges, edgeUse }: EdgeTable,
  middle: Uint32Array,
  out: Float32Array,
): void {
  const vertices = positions.length / 3;
  // Edges inside the smoothed area: two triangles, both selected
  const inner = new Uint8Array(edgeUse.length);
  const opposite = new Float64Array(3 * edgeUse.length);
  for (let c = 0; c < indices.length; c++) {
    if (selected && !selected[(c / 3) | 0]) continue;
    const e = cornerEdges[c];
    if (edgeUse[e] !== 2) continue;
    inner[e]++;
    const v = 3 * indices[previousCorner(c)];
    for (let k = 0; k < 3; k++) opposite[3 * e + k] += positions[v + k];
  }
  for (let e = 0; e < edgeUse.length; e++) {
    if (inner[e] !== 2) continue;
    const a = 3 * edges[2 * e];
    const b = 3 * edges[2 * e + 1];
    const to = 3 * middle[e];
    for (let k = 0; k < 3; k++) out[to + k] = (3 * (positions[a + k] + positions[b + k]) + opposite[3 * e + k]) / 8;
  }

  // Vertices: sums over all neighbors, and separately over neighbors along rims
  const fixed = new Uint8Array(vertices);
  if (selected) for (let c = 0; c < indices.length; c++) if (!selected[(c / 3) | 0]) fixed[indices[c]] = 1;
  const valence = new Uint32Array(vertices);
  const rims = new Uint32Array(vertices);
  const sum = new Float64Array(3 * vertices);
  const rimSum = new Float64Array(3 * vertices);
  for (let e = 0; e < edgeUse.length; e++) {
    for (let end = 0; end < 2; end++) {
      const v = edges[2 * e + end];
      const w = 3 * edges[2 * e + 1 - end];
      if (edgeUse[e] > 2) fixed[v] = 1;
      valence[v]++;
      for (let k = 0; k < 3; k++) sum[3 * v + k] += positions[w + k];
      if (edgeUse[e] === 1) {
        rims[v]++;
        for (let k = 0; k < 3; k++) rimSum[3 * v + k] += positions[w + k];
      }
    }
  }
  for (let v = 0; v < vertices; v++) {
    if (fixed[v] || valence[v] === 0) continue;
    if (rims[v] === 2) {
      for (let k = 3 * v; k < 3 * v + 3; k++) out[k] = (6 * positions[k] + rimSum[k]) / 8;
    } else if (rims[v] === 0) {
      const n = valence[v];
      const weight = (5 / 8 - (3 / 8 + Math.cos((2 * Math.PI) / n) / 4) ** 2) / n;
      for (let k = 3 * v; k < 3 * v + 3; k++) out[k] = (1 - n * weight) * positions[k] + weight * sum[k];
    }
  }
}
