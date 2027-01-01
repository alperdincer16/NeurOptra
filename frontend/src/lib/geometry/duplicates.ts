/** Triangles that occur more than once. */
import { buildEdgeTable, DisjointSets, findComponents, NONE } from './connectivity';
import type { MeshData } from './mesh';
import type { PartSizes } from './outward';
import { mergeEqualVertices } from './weld';

/**
 * Flags the triangles that must go so that no three points are joined twice. Of equal triangles
 * the first stays. Two triangles back to back are a wall without thickness: where it separates
 * two parts that touch, or hangs on a closed surface as a fin, both sides go, which joins the
 * parts; where it stands alone or continues an open surface, one side stays. `alone` counts the
 * triangles standing alone of which one side is an open piece. With `keepAlone` both sides of them stay.
 *
 * `parts` are those of a surface that is closed. Where two of them share space, each keeps its own
 * triangles: without them it would be open, or become one surface with the other that runs into itself.
 */
export function findDuplicates(indices: Uint32Array, vertices: number, keepAlone = false, parts: PartSizes | null = null): { remove: Uint8Array; count: number; alone: number } {
  const triangles = indices.length / 3;
  const remove = new Uint8Array(triangles);
  const groups = groupBySameVertices(indices);
  let count = 0;
  let alone = 0;
  const drop = (t: number): void => {
    remove[t] = 1;
    count++;
  };
  /** Triangle on the back of each triangle that has one */
  const back = new Uint32Array(triangles).fill(NONE);
  const paired: number[] = [];
  const shares = (t: number): boolean => parts?.sharing[parts.ofTriangle[t]] === 1;
  for (let t = 0; t < triangles; t++) {
    if (groups.next[t] === NONE || remove[t] || back[t] !== NONE) continue;
    let opposite = NONE;
    for (let s = groups.next[t]; s !== NONE; s = groups.next[s]) {
      if (remove[s] || back[s] !== NONE || ((shares(t) || shares(s)) && parts!.ofTriangle[t] !== parts!.ofTriangle[s])) continue;
      if (opposite === NONE && !runsAlike(indices, t, s)) opposite = s;
      else drop(s);
    }
    if (opposite === NONE) continue;
    back[t] = opposite;
    back[opposite] = t;
    paired.push(t);
  }
  if (paired.length === 0) return { remove, count, alone };

  // Walls: pairs connected through edges where nothing else is attached
  const { cornerEdges, edgeUse } = buildEdgeTable(indices, vertices);
  const others = new Uint32Array(edgeUse.length);
  for (let c = 0; c < indices.length; c++) {
    const t = Math.floor(c / 3);
    if (!remove[t] && back[t] === NONE) others[cornerEdges[c]]++;
  }
  const walls = new DisjointSets(paired.length);
  const pairAt = new Uint32Array(edgeUse.length).fill(NONE);
  const pairsAt = new Uint32Array(edgeUse.length);
  paired.forEach((t, i) => {
    for (let c = 3 * t; c < 3 * t + 3; c++) {
      const edge = cornerEdges[c];
      if (others[edge] > 0) continue;
      pairsAt[edge]++;
      if (pairAt[edge] === NONE) pairAt[edge] = i;
      else walls.union(pairAt[edge], i);
    }
  });
  const touches = new Uint8Array(paired.length);
  const continues = new Uint8Array(paired.length);
  const ends = new Uint8Array(paired.length);
  paired.forEach((t, i) => {
    for (let c = 3 * t; c < 3 * t + 3; c++) {
      const attached = others[cornerEdges[c]];
      if (attached % 2 === 1) continues[walls.find(i)] = 1;
      else if (attached > 0) touches[walls.find(i)] = 1;
      else if (pairsAt[cornerEdges[c]] % 2 === 1) ends[walls.find(i)] = 1;
    }
  });
  paired.forEach((t, i) => {
    const wall = walls.find(i);
    if (ends[wall] && !touches[wall] && !continues[wall]) {
      alone++;
      if (keepAlone) return;
    }
    drop(back[t]);
    if (touches[wall] && !continues[wall]) drop(t);
  });
  return { remove, count, alone };
}

/** Flags the triangles of parts that are exact copies of an earlier part at the same place; null when there are none */
export function findRepeatedParts({ positions, indices }: MeshData): Uint8Array | null {
  const vertices = positions.length / 3;
  const merge = mergeEqualVertices(positions);
  if (merge.count === vertices) return null;
  const { count, ofTriangle } = findComponents(indices, vertices);
  if (count < 2) return null;
  const places = indices.map((v) => merge.remap[v]);
  const { first } = groupBySameVertices(places);
  const size = new Uint32Array(count);
  const matched = new Uint32Array(count);
  const twin = new Uint32Array(count).fill(NONE);
  for (let t = 0; t < ofTriangle.length; t++) {
    const part = ofTriangle[t];
    size[part]++;
    if (first[t] === t || ofTriangle[first[t]] === part || !runsAlike(places, first[t], t)) continue;
    if (twin[part] === NONE) twin[part] = ofTriangle[first[t]];
    if (twin[part] === ofTriangle[first[t]]) matched[part]++;
  }
  const isCopy = size.map((triangles, part) => (matched[part] === triangles && size[twin[part]] === triangles ? 1 : 0));
  return isCopy.includes(1) ? Uint8Array.from(ofTriangle, (part) => isCopy[part]) : null;
}

/** Chains the triangles that use the same three vertices, in ascending order */
function groupBySameVertices(indices: Uint32Array): { first: Uint32Array; next: Uint32Array } {
  const triangles = indices.length / 3;
  let size = 16;
  while (size < 2 * triangles) size *= 2;
  const slots = new Uint32Array(size).fill(NONE);
  const first = new Uint32Array(triangles);
  const next = new Uint32Array(triangles).fill(NONE);
  const last = new Uint32Array(triangles);
  for (let t = 0; t < triangles; t++) {
    const a = indices[3 * t];
    const b = indices[3 * t + 1];
    const c = indices[3 * t + 2];
    const low = Math.min(a, b, c);
    const high = Math.max(a, b, c);
    const middle = a ^ b ^ c ^ low ^ high;
    let hash = Math.imul(low, 0x9e3779b1) ^ Math.imul(middle, 0x85ebca77) ^ Math.imul(high, 0xc2b2ae3d);
    hash ^= hash >>> 15;
    for (let slot = hash & (size - 1); ; slot = (slot + 1) & (size - 1)) {
      const other = slots[slot];
      if (other === NONE) {
        slots[slot] = t;
        first[t] = t;
        last[t] = t;
        break;
      }
      const x = indices[3 * other];
      const y = indices[3 * other + 1];
      const z = indices[3 * other + 2];
      if ((a === x || a === y || a === z) && (b === x || b === y || b === z) && (c === x || c === y || c === z)) {
        first[t] = other;
        next[last[other]] = t;
        last[other] = t;
        break;
      }
    }
  }
  return { first, next };
}

/** Whether two triangles with the same vertices face the same way */
function runsAlike(indices: Uint32Array, s: number, t: number): boolean {
  for (let k = 0; k < 3; k++) if (indices[3 * t + k] === indices[3 * s]) return indices[3 * t + ((k + 1) % 3)] === indices[3 * s + 1];
  return false;
}
