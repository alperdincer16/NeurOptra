/**
 * Bounding volume hierarchy over the triangles of a mesh, for nearest-point, ray and overlap
 * queries. The tree is a complete binary tree stored without pointers: the children of node i
 * are 2i + 1 and 2i + 2, and the leaves share the triangles evenly. Bounds are exact because
 * vertex coordinates are single precision already.
 */
import type { MeshData } from './mesh';

const TRIANGLES_PER_LEAF = 4;

/** Closest feature of a triangle: its face, corner k (1 + k) or the edge from corner k (4 + k) */
export type Feature = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** Result of a nearest-point query, reused between queries */
export class NearestPoint {
  x = 0;
  y = 0;
  z = 0;
  squaredDistance = Infinity;
  /** Triangle of the mesh, or -1 when nothing lies within the search radius */
  triangle = -1;
  feature: Feature = 0;
}

export class TriangleTree {
  readonly mesh: MeshData;
  readonly triangleCount: number;
  /** Mesh triangle at each position of the leaf order */
  readonly order: Uint32Array;
  /** Corner coordinates in leaf order, 9 per triangle */
  readonly corners: Float32Array;
  /** min xyz, max xyz per node */
  readonly bounds: Float32Array;
  readonly leafCount: number;
  /** Index of the first leaf node; smaller indices are inner nodes */
  readonly firstLeaf: number;

  private readonly stack = new Uint32Array(64);
  private readonly stackDistance = new Float64Array(64);

  constructor(mesh: MeshData) {
    const { positions, indices } = mesh;
    const triangles = indices.length / 3;
    this.mesh = mesh;
    this.triangleCount = triangles;
    let leaves = 1;
    while (leaves * TRIANGLES_PER_LEAF < triangles) leaves *= 2;
    this.leafCount = leaves;
    this.firstLeaf = leaves - 1;

    const centers = new Float32Array(4 * triangles);
    const numbers = new Uint32Array(centers.buffer);
    for (let t = 0, c = 0, o = 0; t < triangles; t++, c += 3, o += 4) {
      const a = 3 * indices[c];
      const b = 3 * indices[c + 1];
      const d = 3 * indices[c + 2];
      centers[o] = positions[a] + positions[b] + positions[d];
      centers[o + 1] = positions[a + 1] + positions[b + 1] + positions[d + 1];
      centers[o + 2] = positions[a + 2] + positions[b + 2] + positions[d + 2];
      numbers[o + 3] = t;
    }
    this.order = arrange(centers, triangles, leaves);

    this.corners = new Float32Array(9 * triangles);
    this.bounds = new Float32Array(6 * (2 * leaves - 1));
    this.refit();
  }

  /** Follows vertices of the mesh that were moved. After large changes a new tree is faster to query. */
  refit(): void {
    const { corners, order } = this;
    const { positions, indices } = this.mesh;
    for (let i = 0, out = 0; i < order.length; i++) {
      const c = 3 * order[i];
      for (let k = 0; k < 3; k++) {
        const v = 3 * indices[c + k];
        corners[out++] = positions[v];
        corners[out++] = positions[v + 1];
        corners[out++] = positions[v + 2];
      }
    }
    this.fitBounds();
  }

  /** First triangle, in leaf order, of a leaf; the leaf ends where the next one starts */
  leafStart(leaf: number): number {
    return Math.floor((leaf * this.triangleCount) / this.leafCount);
  }

  private fitBounds(): void {
    const { bounds, corners, firstLeaf, leafCount } = this;
    for (let leaf = 0; leaf < leafCount; leaf++) {
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      const end = 9 * this.leafStart(leaf + 1);
      for (let i = 9 * this.leafStart(leaf); i < end; i += 3) {
        const x = corners[i];
        const y = corners[i + 1];
        const z = corners[i + 2];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const o = 6 * (firstLeaf + leaf);
      bounds[o] = minX;
      bounds[o + 1] = minY;
      bounds[o + 2] = minZ;
      bounds[o + 3] = maxX;
      bounds[o + 4] = maxY;
      bounds[o + 5] = maxZ;
    }
    for (let node = firstLeaf - 1; node >= 0; node--) {
      const o = 6 * node;
      const a = 6 * (2 * node + 1);
      const b = a + 6;
      for (let k = 0; k < 3; k++) {
        bounds[o + k] = Math.min(bounds[a + k], bounds[b + k]);
        bounds[o + 3 + k] = Math.max(bounds[a + 3 + k], bounds[b + 3 + k]);
      }
    }
  }

  /**
   * Nearest point of the surface within `maxDistance`. Neighboring queries are much faster when
   * the triangle found for the previous one is passed as `hint`.
   */
  nearest(x: number, y: number, z: number, result: NearestPoint, maxDistance = Infinity, hint = -1): NearestPoint {
    result.triangle = -1;
    result.squaredDistance = maxDistance * maxDistance;
    if (this.triangleCount === 0) return result;
    if (hint >= 0) {
      const { positions, indices } = this.mesh;
      const a = 3 * indices[3 * hint];
      const b = 3 * indices[3 * hint + 1];
      const c = 3 * indices[3 * hint + 2];
      nearestOnTriangle(
        x, y, z,
        positions[a], positions[a + 1], positions[a + 2],
        positions[b], positions[b + 1], positions[b + 2],
        positions[c], positions[c + 1], positions[c + 2],
        hint, result,
      );
    }
    const { bounds, corners, order, firstLeaf, stack, stackDistance } = this;
    let depth = 0;
    let node = 0;
    let boxDistance = squaredBoxDistance(bounds, 0, x, y, z);
    for (;;) {
      if (boxDistance <= result.squaredDistance) {
        if (node >= firstLeaf) {
          const leaf = node - firstLeaf;
          const end = this.leafStart(leaf + 1);
          for (let i = this.leafStart(leaf); i < end; i++) {
            const o = 9 * i;
            nearestOnTriangle(
              x, y, z,
              corners[o], corners[o + 1], corners[o + 2],
              corners[o + 3], corners[o + 4], corners[o + 5],
              corners[o + 6], corners[o + 7], corners[o + 8],
              order[i], result,
            );
          }
        } else {
          const left = 2 * node + 1;
          const toLeft = squaredBoxDistance(bounds, 6 * left, x, y, z);
          const toRight = squaredBoxDistance(bounds, 6 * left + 6, x, y, z);
          if (toLeft <= toRight) {
            stack[depth] = left + 1;
            stackDistance[depth++] = toRight;
            node = left;
            boxDistance = toLeft;
          } else {
            stack[depth] = left;
            stackDistance[depth++] = toLeft;
            node = left + 1;
            boxDistance = toRight;
          }
          continue;
        }
      }
      if (depth === 0) return result;
      node = stack[--depth];
      boxDistance = stackDistance[depth];
    }
  }
}

/** Calls `visit` with the position in leaf order of every triangle that may touch the box */
export function visitBox(
  tree: TriangleTree,
  minX: number, minY: number, minZ: number,
  maxX: number, maxY: number, maxZ: number,
  visit: (position: number) => void,
): void {
  const { bounds, firstLeaf } = tree;
  if (tree.triangleCount === 0) return;
  // Pointerless depth-first walk: after a subtree comes the sibling of its nearest left ancestor
  let node = 0;
  for (;;) {
    const o = 6 * node;
    if (
      bounds[o] <= maxX && bounds[o + 3] >= minX &&
      bounds[o + 1] <= maxY && bounds[o + 4] >= minY &&
      bounds[o + 2] <= maxZ && bounds[o + 5] >= minZ
    ) {
      if (node < firstLeaf) {
        node = 2 * node + 1;
        continue;
      }
      const end = tree.leafStart(node - firstLeaf + 1);
      for (let i = tree.leafStart(node - firstLeaf); i < end; i++) visit(i);
    }
    node = nextSubtree(node);
    if (node === 0) return;
  }
}

/** Calls `visit` with the position in leaf order of every triangle that may touch the segment from p to q */
export function visitSegment(
  tree: TriangleTree,
  px: number, py: number, pz: number,
  qx: number, qy: number, qz: number,
  visit: (position: number) => void,
): void {
  const { bounds, firstLeaf } = tree;
  if (tree.triangleCount === 0) return;
  // Center and half extent form of the separating axis test (Ericson, 5.3.3)
  const mx = (px + qx) / 2;
  const my = (py + qy) / 2;
  const mz = (pz + qz) / 2;
  const hx = (qx - px) / 2;
  const hy = (qy - py) / 2;
  const hz = (qz - pz) / 2;
  const reach = Math.abs(mx) + Math.abs(my) + Math.abs(mz) + Math.abs(hx) + Math.abs(hy) + Math.abs(hz);
  const slack = 1e-12 * reach;
  const ax = Math.abs(hx) + slack;
  const ay = Math.abs(hy) + slack;
  const az = Math.abs(hz) + slack;
  let node = 0;
  for (;;) {
    const o = 6 * node;
    const ex = (bounds[o + 3] - bounds[o]) / 2;
    const ey = (bounds[o + 4] - bounds[o + 1]) / 2;
    const ez = (bounds[o + 5] - bounds[o + 2]) / 2;
    const cx = mx - (bounds[o + 3] + bounds[o]) / 2;
    const cy = my - (bounds[o + 4] + bounds[o + 1]) / 2;
    const cz = mz - (bounds[o + 5] + bounds[o + 2]) / 2;
    if (
      Math.abs(cx) <= ex + ax && Math.abs(cy) <= ey + ay && Math.abs(cz) <= ez + az &&
      Math.abs(cy * hz - cz * hy) <= ey * az + ez * ay + slack * reach &&
      Math.abs(cz * hx - cx * hz) <= ex * az + ez * ax + slack * reach &&
      Math.abs(cx * hy - cy * hx) <= ex * ay + ey * ax + slack * reach
    ) {
      if (node < firstLeaf) {
        node = 2 * node + 1;
        continue;
      }
      const end = tree.leafStart(node - firstLeaf + 1);
      for (let i = tree.leafStart(node - firstLeaf); i < end; i++) visit(i);
    }
    node = nextSubtree(node);
    if (node === 0) return;
  }
}

/** The node after the subtree of `node` in depth-first order; 0 at the end */
function nextSubtree(node: number): number {
  while (node > 0 && (node & 1) === 0) node = (node - 1) >> 1; // from right children up to a left one
  return node === 0 ? 0 : node + 1;
}

/** Calls `visit` with the leaf positions of all pairs of triangles, one of each tree, whose leaves overlap */
export function visitOverlaps(a: TriangleTree, b: TriangleTree, visit: (inA: number, inB: number) => void): void {
  if (a.triangleCount === 0 || b.triangleCount === 0) return;
  const pending = [0, 0];
  const self = a === b;
  while (pending.length > 0) {
    const nodeB = pending.pop()!;
    const nodeA = pending.pop()!;
    if (!boxesOverlap(a.bounds, 6 * nodeA, b.bounds, 6 * nodeB)) continue;
    const leafA = nodeA >= a.firstLeaf;
    const leafB = nodeB >= b.firstLeaf;
    if (leafA && leafB) {
      const endA = a.leafStart(nodeA - a.firstLeaf + 1);
      const endB = b.leafStart(nodeB - b.firstLeaf + 1);
      const startB = b.leafStart(nodeB - b.firstLeaf);
      for (let i = a.leafStart(nodeA - a.firstLeaf); i < endA; i++) {
        for (let j = self && nodeA === nodeB ? i + 1 : startB; j < endB; j++) visit(i, j);
      }
    } else if (self && nodeA === nodeB) {
      const left = 2 * nodeA + 1;
      pending.push(left, left, left, left + 1, left + 1, left + 1);
    } else if (leafB || (!leafA && extent(a.bounds, 6 * nodeA) >= extent(b.bounds, 6 * nodeB))) {
      pending.push(2 * nodeA + 1, nodeB, 2 * nodeA + 2, nodeB);
    } else {
      pending.push(nodeA, 2 * nodeB + 1, nodeA, 2 * nodeB + 2);
    }
  }
}

function boxesOverlap(a: Float32Array, i: number, b: Float32Array, j: number): boolean {
  return (
    a[i] <= b[j + 3] && a[i + 3] >= b[j] &&
    a[i + 1] <= b[j + 4] && a[i + 4] >= b[j + 1] &&
    a[i + 2] <= b[j + 5] && a[i + 5] >= b[j + 2]
  );
}

const extent = (bounds: Float32Array, o: number): number =>
  bounds[o + 3] - bounds[o] + (bounds[o + 4] - bounds[o + 1]) + (bounds[o + 5] - bounds[o + 2]);

function squaredBoxDistance(bounds: Float32Array, o: number, x: number, y: number, z: number): number {
  const dx = x < bounds[o] ? bounds[o] - x : x > bounds[o + 3] ? x - bounds[o + 3] : 0;
  const dy = y < bounds[o + 1] ? bounds[o + 1] - y : y > bounds[o + 4] ? y - bounds[o + 4] : 0;
  const dz = z < bounds[o + 2] ? bounds[o + 2] - z : z > bounds[o + 5] ? z - bounds[o + 5] : 0;
  return dx * dx + dy * dy + dz * dz;
}

/** Updates `result` when the triangle abc is closer to p than what was found before (Ericson, 5.1.5) */
export function nearestOnTriangle(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  triangle: number,
  result: NearestPoint,
): void {
  const abx = bx - ax;
  const aby = by - ay;
  const abz = bz - az;
  const acx = cx - ax;
  const acy = cy - ay;
  const acz = cz - az;
  const apx = px - ax;
  const apy = py - ay;
  const apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let feature: Feature;
  let x: number;
  let y: number;
  let z: number;
  if (d1 <= 0 && d2 <= 0) {
    feature = 1;
    x = ax;
    y = ay;
    z = az;
  } else {
    const bpx = px - bx;
    const bpy = py - by;
    const bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    const vc = d1 * d4 - d3 * d2;
    if (d3 >= 0 && d4 <= d3) {
      feature = 2;
      x = bx;
      y = by;
      z = bz;
    } else if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const v = d1 / (d1 - d3);
      feature = 4;
      x = ax + v * abx;
      y = ay + v * aby;
      z = az + v * abz;
    } else {
      const cpx = px - cx;
      const cpy = py - cy;
      const cpz = pz - cz;
      const d5 = abx * cpx + aby * cpy + abz * cpz;
      const d6 = acx * cpx + acy * cpy + acz * cpz;
      const vb = d5 * d2 - d1 * d6;
      const va = d3 * d6 - d5 * d4;
      if (d6 >= 0 && d5 <= d6) {
        feature = 3;
        x = cx;
        y = cy;
        z = cz;
      } else if (vb <= 0 && d2 >= 0 && d6 <= 0) {
        const w = d2 / (d2 - d6);
        feature = 6;
        x = ax + w * acx;
        y = ay + w * acy;
        z = az + w * acz;
      } else if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
        const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
        feature = 5;
        x = bx + w * (cx - bx);
        y = by + w * (cy - by);
        z = bz + w * (cz - bz);
      } else {
        const scale = 1 / (va + vb + vc);
        const v = vb * scale;
        const w = vc * scale;
        feature = 0;
        x = ax + abx * v + acx * w;
        y = ay + aby * v + acy * w;
        z = az + abz * v + acz * w;
      }
    }
  }
  const dx = px - x;
  const dy = py - y;
  const dz = pz - z;
  const squared = dx * dx + dy * dy + dz * dz;
  if (squared < result.squaredDistance || (result.triangle < 0 && squared <= result.squaredDistance)) {
    result.squaredDistance = squared;
    result.triangle = triangle;
    result.feature = feature;
    result.x = x;
    result.y = y;
    result.z = z;
  }
}

/**
 * Orders the triangles so that each leaf, and each subtree, covers a compact region. `items`
 * holds the center of each triangle and its number (as integer bits); it is reordered in place,
 * which keeps the passes over it sequential in memory.
 */
function arrange(items: Float32Array, triangles: number, leaves: number): Uint32Array {
  // Each entry is a subtree: its leaf range. Splitting at the leaf in the middle keeps the tree complete.
  const pending = [0, leaves];
  while (pending.length > 0) {
    const lastLeaf = pending.pop()!;
    const firstLeaf = pending.pop()!;
    if (lastLeaf - firstLeaf < 2) continue;
    const from = Math.floor((firstLeaf * triangles) / leaves);
    const to = Math.floor((lastLeaf * triangles) / leaves);
    const middleLeaf = (firstLeaf + lastLeaf) / 2;
    const middle = Math.floor((middleLeaf * triangles) / leaves);
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (let i = 4 * from; i < 4 * to; i += 4) {
      const x = items[i];
      const y = items[i + 1];
      const z = items[i + 2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    const sizeX = maxX - minX;
    const sizeY = maxY - minY;
    const sizeZ = maxZ - minZ;
    const axis = sizeX >= sizeY && sizeX >= sizeZ ? 0 : sizeY >= sizeZ ? 1 : 2;
    selectMiddle(items, axis, from, to - 1, middle);
    pending.push(firstLeaf, middleLeaf, middleLeaf, lastLeaf);
  }
  const numbers = new Uint32Array(items.buffer);
  const order = new Uint32Array(triangles);
  for (let i = 0; i < triangles; i++) order[i] = numbers[4 * i + 3];
  return order;
}

/** Reorders items low..high so that everything before `middle` lies below everything after it (quickselect) */
function selectMiddle(items: Float32Array, axis: number, low: number, high: number, middle: number): void {
  const numbers = new Uint32Array(items.buffer);
  while (low < high) {
    const a = items[4 * low + axis];
    const b = items[4 * ((low + high) >> 1) + axis];
    const c = items[4 * high + axis];
    const pivot = a < b ? (b < c ? b : a < c ? c : a) : a < c ? a : b < c ? c : b;
    let i = low;
    let j = high;
    while (i <= j) {
      while (items[4 * i + axis] < pivot) i++;
      while (items[4 * j + axis] > pivot) j--;
      if (i <= j) {
        // moved as integers, so that the bits of the number survive
        for (let k = 0; k < 4; k++) {
          const swap = numbers[4 * i + k];
          numbers[4 * i + k] = numbers[4 * j + k];
          numbers[4 * j + k] = swap;
        }
        i++;
        j--;
      }
    }
    if (middle <= j) high = j;
    else if (middle >= i) low = i;
    else return;
  }
}

const cache = new WeakMap<MeshData, TriangleTree>();

/** The tree of an immutable mesh, built on first use */
export function treeOf(mesh: MeshData): TriangleTree {
  let tree = cache.get(mesh);
  if (!tree) {
    tree = new TriangleTree(mesh);
    cache.set(mesh, tree);
  }
  return tree;
}
