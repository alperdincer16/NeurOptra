/** Merging vertices that lie at the same place. */
import { NONE } from './connectivity';
import type { MeshData } from './mesh';

export interface VertexMerge {
  /** New index of each vertex; new vertices are numbered in the order of their first member */
  readonly remap: Uint32Array;
  readonly count: number;
}

const floatBits = new Float32Array(1);
const intBits = new Int32Array(floatBits.buffer);

/** Merges vertices with exactly equal coordinates */
export function mergeEqualVertices(positions: Float32Array): VertexMerge {
  const vertices = positions.length / 3;
  const table = new HashTable(vertices);
  const { slots, mask } = table;
  const representative = new Uint32Array(vertices);
  const remap = new Uint32Array(vertices);
  let count = 0;
  for (let v = 0; v < vertices; v++) {
    const x = positions[3 * v] + 0; // adding zero turns -0 into 0
    const y = positions[3 * v + 1] + 0;
    const z = positions[3 * v + 2] + 0;
    floatBits[0] = x;
    let hash = Math.imul(intBits[0], 0x9e3779b1);
    floatBits[0] = y;
    hash = Math.imul(hash ^ (hash >>> 15) ^ intBits[0], 0x85ebca77);
    floatBits[0] = z;
    hash = Math.imul(hash ^ (hash >>> 13) ^ intBits[0], 0xc2b2ae3d);
    let slot = (hash ^ (hash >>> 16)) & mask;
    for (;;) {
      const candidate = slots[slot];
      if (candidate === NONE) {
        slots[slot] = count;
        representative[count] = v;
        remap[v] = count++;
        break;
      }
      const r = 3 * representative[candidate];
      if (positions[r] === x && positions[r + 1] === y && positions[r + 2] === z) {
        remap[v] = candidate;
        break;
      }
      slot = (slot + 1) & mask;
    }
  }
  return { remap, count };
}

class HashTable {
  readonly slots: Uint32Array;
  readonly mask: number;

  constructor(entries: number) {
    let size = 16;
    while (size < entries * 2) size *= 2;
    this.slots = new Uint32Array(size).fill(NONE);
    this.mask = size - 1;
  }
}

/**
 * Merges vertices closer than `tolerance` to an earlier vertex. Every vertex moves at most
 * `tolerance`: chains of close vertices are not merged into one.
 */
export function mergeCloseVertices(positions: Float32Array, tolerance: number): VertexMerge {
  if (!(tolerance > 0)) return mergeEqualVertices(positions);
  const vertices = positions.length / 3;
  const cell = cellSize(positions, tolerance);
  const { slots, mask } = new HashTable(vertices);
  const nextInCell = new Uint32Array(vertices).fill(NONE);
  const representative = new Uint32Array(vertices);
  const remap = new Uint32Array(vertices);
  const limit = tolerance * tolerance;
  const hashOf = (i: number, j: number, k: number): number => {
    let hash = Math.imul(i, 0x9e3779b1) ^ Math.imul(j, 0x85ebca77) ^ Math.imul(k, 0xc2b2ae3d);
    hash ^= hash >>> 15;
    return hash & mask;
  };
  let count = 0;
  for (let v = 0; v < vertices; v++) {
    const x = positions[3 * v];
    const y = positions[3 * v + 1];
    const z = positions[3 * v + 2];
    let found = NONE;
    const i1 = Math.floor((x + tolerance) / cell);
    const j1 = Math.floor((y + tolerance) / cell);
    const k1 = Math.floor((z + tolerance) / cell);
    for (let i = Math.floor((x - tolerance) / cell); i <= i1; i++) {
      for (let j = Math.floor((y - tolerance) / cell); j <= j1; j++) {
        for (let k = Math.floor((z - tolerance) / cell); k <= k1; k++) {
          // Different cells may share a slot; the distance check below keeps the result right
          for (let m = slots[hashOf(i, j, k)]; m !== NONE; m = nextInCell[m]) {
            if (m >= found) continue; // prefer the earliest match, independent of the cell order
            const r = 3 * representative[m];
            const dx = positions[r] - x;
            const dy = positions[r + 1] - y;
            const dz = positions[r + 2] - z;
            if (dx * dx + dy * dy + dz * dz <= limit) found = m;
          }
        }
      }
    }
    if (found === NONE) {
      const slot = hashOf(Math.floor(x / cell), Math.floor(y / cell), Math.floor(z / cell));
      nextInCell[count] = slots[slot];
      slots[slot] = count;
      representative[count] = v;
      remap[v] = count++;
    } else {
      remap[v] = found;
    }
  }
  return { remap, count };
}

/** Cells hold a few vertices each, and are large enough that most queries touch only one */
function cellSize(positions: Float32Array, tolerance: number): number {
  let low = Infinity;
  let high = -Infinity;
  let reach = 0;
  for (let c = 0; c < 3; c++) {
    low = Infinity;
    high = -Infinity;
    for (let i = c; i < positions.length; i += 3) {
      if (positions[i] < low) low = positions[i];
      if (positions[i] > high) high = positions[i];
    }
    reach = Math.max(reach, high - low, Math.abs(high) * 1e-9, Math.abs(low) * 1e-9);
  }
  const spacing = reach / Math.sqrt(Math.max(1, positions.length / 3));
  // cell indices must stay within 32-bit integers
  return Math.max(2 * tolerance, Math.min(64 * tolerance, spacing / 2), reach / 1e9);
}

/** Applies a merge: vertices keep the coordinates of their first member, triangles are renumbered */
export function applyMerge(mesh: MeshData, merge: VertexMerge): MeshData {
  const positions = new Float32Array(3 * merge.count);
  for (let v = merge.remap.length - 1; v >= 0; v--) {
    const to = 3 * merge.remap[v];
    positions[to] = mesh.positions[3 * v];
    positions[to + 1] = mesh.positions[3 * v + 1];
    positions[to + 2] = mesh.positions[3 * v + 2];
  }
  const indices = new Uint32Array(mesh.indices.length);
  for (let i = 0; i < indices.length; i++) indices[i] = merge.remap[mesh.indices[i]];
  return { positions, indices };
}

/** The same surface with coinciding vertices merged */
export function weldExact(mesh: MeshData): MeshData {
  return applyMerge(mesh, mergeEqualVertices(mesh.positions));
}
