/** Plane sections: the outlines drawn on slices and the cross-section areas derived from them. */
import { NONE } from './connectivity';
import type { Plane, Section } from './contract';
import type { MeshData } from './mesh';
import { normalizedPlane } from './validate';

/**
 * Cuts a surface with a plane. A vertex lying exactly on the plane counts as in front of it, so
 * every triangle contributes either nothing or one segment between two crossed edges and the
 * segments of a closed surface always join into closed loops.
 *
 * Loops run counter-clockwise around material when seen from the front of the plane and
 * clockwise around holes in it.
 */
export function sectionMesh(mesh: MeshData, plane: Plane): Section {
  const { normal, constant } = normalizedPlane(plane);
  const { positions, indices } = mesh;
  const [nx, ny, nz] = normal;
  const vertices = positions.length / 3;
  const inFront = new Uint8Array(vertices);
  for (let v = 0, i = 0; v < vertices; v++, i += 3) {
    inFront[v] = nx * positions[i] + ny * positions[i + 1] + nz * positions[i + 2] + constant >= 0 ? 1 : 0;
  }

  const crossing: number[] = [];
  for (let c = 0; c < indices.length; c += 3) {
    const sum = inFront[indices[c]] + inFront[indices[c + 1]] + inFront[indices[c + 2]];
    if (sum === 1 || sum === 2) crossing.push(c);
  }
  if (crossing.length === 0) return { loops: [], areaMm2: 0 };

  // Crossed edges become the nodes of the outline; each triangle links its two nodes
  const nodes = new EdgeNodes(crossing.length);
  const from = new Uint32Array(crossing.length);
  const to = new Uint32Array(crossing.length);
  for (let s = 0; s < crossing.length; s++) {
    const c = crossing[s];
    for (let k = 0; k < 3; k++) {
      const a = indices[c + k];
      const b = indices[c + (k === 2 ? 0 : k + 1)];
      if (inFront[a] === inFront[b]) continue;
      // Leaving the front side starts the segment, entering it ends the segment
      if (inFront[a]) from[s] = nodes.of(a, b);
      else to[s] = nodes.of(a, b);
    }
  }

  const points = new Float64Array(3 * nodes.count);
  for (let n = 0; n < nodes.count; n++) {
    const a = 3 * nodes.pairs[2 * n];
    const b = 3 * nodes.pairs[2 * n + 1];
    const da = nx * positions[a] + ny * positions[a + 1] + nz * positions[a + 2] + constant;
    const db = nx * positions[b] + ny * positions[b + 1] + nz * positions[b + 2] + constant;
    const t = da === db ? 0 : da / (da - db);
    for (let axis = 0; axis < 3; axis++) {
      points[3 * n + axis] = positions[a + axis] + t * (positions[b + axis] - positions[a + axis]);
    }
  }

  const chains = linkSegments(from, to, nodes.count);
  let area: number | null = 0;
  const loops: Section['loops'] = [];
  for (const { path, closed } of chains) {
    const outline = withoutRepeats(points, path, closed);
    if (outline.length < (closed ? 9 : 6)) continue; // the plane only touches the surface here
    loops.push({ points: outline, closed });
    if (!closed) area = null;
    else if (area !== null) area += loopArea(outline, normal);
  }
  return { loops, areaMm2: area === null ? null : Math.abs(area) };
}

/** Numbers the crossed edges, keyed by their vertex pair */
class EdgeNodes {
  count = 0;
  readonly pairs: Uint32Array;
  private readonly slots: Uint32Array;
  private readonly mask: number;

  constructor(segments: number) {
    let size = 16;
    while (size < 4 * segments) size *= 2;
    this.slots = new Uint32Array(size).fill(NONE);
    this.mask = size - 1;
    this.pairs = new Uint32Array(4 * segments);
  }

  of(a: number, b: number): number {
    const low = a < b ? a : b;
    const high = a < b ? b : a;
    let hash = Math.imul(low, 0x9e3779b1) ^ Math.imul(high, 0x85ebca77);
    hash ^= hash >>> 15;
    let slot = hash & this.mask;
    for (;;) {
      const node = this.slots[slot];
      if (node === NONE) {
        this.slots[slot] = this.count;
        this.pairs[2 * this.count] = low;
        this.pairs[2 * this.count + 1] = high;
        return this.count++;
      }
      if (this.pairs[2 * node] === low && this.pairs[2 * node + 1] === high) return node;
      slot = (slot + 1) & this.mask;
    }
  }
}

/**
 * Joins directed segments into chains. On consistently oriented surfaces every node has as many
 * incoming as outgoing segments; where orientations conflict, segments are followed backwards.
 */
function linkSegments(from: Uint32Array, to: Uint32Array, nodeCount: number): { path: number[]; closed: boolean }[] {
  const segments = from.length;
  // Segments around each node as linked lists: entry 2s is the start of segment s, 2s + 1 its end
  const head = new Uint32Array(nodeCount).fill(NONE);
  const next = new Uint32Array(2 * segments);
  for (let entry = 2 * segments - 1; entry >= 0; entry--) {
    const node = entry & 1 ? to[entry >> 1] : from[entry >> 1];
    next[entry] = head[node];
    head[node] = entry;
  }
  const used = new Uint8Array(segments);
  /** An unused segment at the node, preferably one that starts there */
  const pick = (node: number, preferredSide: 0 | 1): number => {
    let fallback = NONE;
    for (let entry = head[node]; entry !== NONE; entry = next[entry]) {
      if (used[entry >> 1]) continue;
      if ((entry & 1) === preferredSide) return entry;
      if (fallback === NONE) fallback = entry;
    }
    return fallback;
  };
  const extend = (path: number[], side: 0 | 1): boolean => {
    for (;;) {
      const node = path[path.length - 1];
      const entry = pick(node, side);
      if (entry === NONE) return false;
      const segment = entry >> 1;
      used[segment] = 1;
      const other = entry & 1 ? from[segment] : to[segment];
      if (other === path[0]) return true;
      path.push(other);
    }
  };
  const chains: { path: number[]; closed: boolean }[] = [];
  for (let s = 0; s < segments; s++) {
    if (used[s]) continue;
    used[s] = 1;
    const path = [from[s], to[s]];
    if (extend(path, 0)) {
      chains.push({ path, closed: true });
      continue;
    }
    path.reverse();
    const closed = extend(path, 1);
    path.reverse();
    chains.push({ path, closed });
  }
  return chains;
}

/** The chain as coordinates without consecutive equal points */
function withoutRepeats(points: Float64Array, path: number[], closed: boolean): Float32Array {
  const out = new Float32Array(3 * path.length);
  let length = 0;
  for (const node of path) {
    const x = Math.fround(points[3 * node]);
    const y = Math.fround(points[3 * node + 1]);
    const z = Math.fround(points[3 * node + 2]);
    if (length > 0 && out[length - 3] === x && out[length - 2] === y && out[length - 1] === z) continue;
    out[length++] = x;
    out[length++] = y;
    out[length++] = z;
  }
  while (closed && length > 3 && out[0] === out[length - 3] && out[1] === out[length - 2] && out[2] === out[length - 1]) {
    length -= 3;
  }
  return out.slice(0, length);
}

/** Signed area of a planar loop, positive when it runs counter-clockwise around `normal` */
export function loopArea(points: Float32Array, normal: ArrayLike<number>): number {
  const ox = points[0];
  const oy = points[1];
  const oz = points[2];
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 3; i + 3 < points.length; i += 3) {
    const ax = points[i] - ox;
    const ay = points[i + 1] - oy;
    const az = points[i + 2] - oz;
    const bx = points[i + 3] - ox;
    const by = points[i + 4] - oy;
    const bz = points[i + 5] - oz;
    sx += ay * bz - az * by;
    sy += az * bx - ax * bz;
    sz += ax * by - ay * bx;
  }
  return (sx * normal[0] + sy * normal[1] + sz * normal[2]) / 2;
}
