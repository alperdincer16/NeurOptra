/** Taking meshes apart and putting them together: compaction, face subsets, merging. */
import { NONE } from './connectivity';
import { GeometryError } from './contract';
import type { MeshData } from './mesh';
import { formatCount, MAX_TRIANGLES } from './validate';

/** Drops unused vertices and keeps the order of the others. Always returns new arrays. */
export function compactMesh(positions: Float32Array, indices: Uint32Array): MeshData {
  const vertices = positions.length / 3;
  const used = new Uint8Array(vertices);
  for (let i = 0; i < indices.length; i++) used[indices[i]] = 1;
  const renumbered = new Uint32Array(vertices);
  let count = 0;
  for (let v = 0; v < vertices; v++) if (used[v]) renumbered[v] = count++;
  const outIndices = new Uint32Array(indices.length);
  if (count === vertices) {
    outIndices.set(indices);
    return { positions: positions.slice(), indices: outIndices };
  }
  const outPositions = new Float32Array(3 * count);
  for (let v = 0; v < vertices; v++) {
    if (!used[v]) continue;
    const to = 3 * renumbered[v];
    outPositions[to] = positions[3 * v];
    outPositions[to + 1] = positions[3 * v + 1];
    outPositions[to + 2] = positions[3 * v + 2];
  }
  for (let i = 0; i < indices.length; i++) outIndices[i] = renumbered[indices[i]];
  return { positions: outPositions, indices: outIndices };
}

/** The triangles whose flag equals `keep`, without unused vertices */
export function subsetMesh(mesh: MeshData, flags: Uint8Array, keep: 0 | 1): MeshData {
  const { positions, indices } = mesh;
  let triangles = 0;
  for (let t = 0; t < flags.length; t++) if (flags[t] === keep) triangles++;
  const outIndices = new Uint32Array(3 * triangles);
  const renumbered = new Uint32Array(positions.length / 3).fill(NONE);
  let vertices = 0;
  let out = 0;
  for (let t = 0; t < flags.length; t++) {
    if (flags[t] !== keep) continue;
    for (let c = 3 * t; c < 3 * t + 3; c++) {
      const v = indices[c];
      if (renumbered[v] === NONE) renumbered[v] = vertices++;
      outIndices[out++] = renumbered[v];
    }
  }
  const outPositions = new Float32Array(3 * vertices);
  for (let v = 0; v < renumbered.length; v++) {
    if (renumbered[v] === NONE) continue;
    const to = 3 * renumbered[v];
    outPositions[to] = positions[3 * v];
    outPositions[to + 1] = positions[3 * v + 1];
    outPositions[to + 2] = positions[3 * v + 2];
  }
  return { positions: outPositions, indices: outIndices };
}

/** One compact mesh per label, in time linear in the size of the mesh whatever the number of labels */
export function splitByLabel(mesh: MeshData, { ofTriangle, count }: { ofTriangle: Uint32Array; count: number }): MeshData[] {
  const { indices, positions } = mesh;
  const start = new Uint32Array(count + 1);
  for (let t = 0; t < ofTriangle.length; t++) start[ofTriangle[t] + 1]++;
  for (let i = 0; i < count; i++) start[i + 1] += start[i];
  const cursor = start.slice(0, count);
  const order = new Uint32Array(ofTriangle.length);
  for (let t = 0; t < ofTriangle.length; t++) order[cursor[ofTriangle[t]]++] = t;
  const renumbered = new Uint32Array(positions.length / 3);
  const members = new Uint32Array(positions.length / 3);
  const stamp = new Uint32Array(positions.length / 3).fill(NONE);
  const parts: MeshData[] = [];
  for (let i = 0; i < count; i++) {
    const partIndices = new Uint32Array(3 * (start[i + 1] - start[i]));
    let used = 0;
    for (let k = start[i], out = 0; k < start[i + 1]; k++) {
      for (let c = 3 * order[k]; c < 3 * order[k] + 3; c++) {
        const v = indices[c];
        if (stamp[v] !== i) {
          stamp[v] = i;
          members[used] = v;
          renumbered[v] = used++;
        }
        partIndices[out++] = renumbered[v];
      }
    }
    const partPositions = new Float32Array(3 * used);
    for (let v = 0; v < used; v++) {
      const from = 3 * members[v];
      partPositions[3 * v] = positions[from];
      partPositions[3 * v + 1] = positions[from + 1];
      partPositions[3 * v + 2] = positions[from + 2];
    }
    parts.push({ positions: partPositions, indices: partIndices });
  }
  return parts;
}

/** The index buffer with the flagged triangles facing the other way */
export function turnTriangles(indices: Uint32Array, flags: Uint8Array): Uint32Array {
  const turned = indices.slice();
  for (let t = 0; t < flags.length; t++) {
    if (!flags[t]) continue;
    turned[3 * t + 1] = indices[3 * t + 2];
    turned[3 * t + 2] = indices[3 * t + 1];
  }
  return turned;
}

/** One mesh holding all parts, in order. Nothing is welded or cut. */
export function mergeMeshes(meshes: readonly MeshData[]): MeshData {
  let floats = 0;
  let corners = 0;
  for (const mesh of meshes) {
    floats += mesh.positions.length;
    corners += mesh.indices.length;
  }
  if (corners > 3 * MAX_TRIANGLES) {
    throw new GeometryError(
      'too_large',
      `Together these surfaces have ${formatCount(corners / 3)} triangles, which is too many to edit here. Simplify them first.`,
    );
  }
  const positions = new Float32Array(floats);
  const indices = new Uint32Array(corners);
  let atFloat = 0;
  let atCorner = 0;
  for (const mesh of meshes) {
    positions.set(mesh.positions, atFloat);
    const base = atFloat / 3;
    for (let i = 0; i < mesh.indices.length; i++) indices[atCorner + i] = mesh.indices[i] + base;
    atFloat += mesh.positions.length;
    atCorner += mesh.indices.length;
  }
  return { positions, indices };
}
