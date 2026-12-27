/** How much of the view around a point a surface covers. */
import { TriangleTree } from './bvh';
import type { MeshData } from './mesh';

/**
 * The part of the view that a surface covers, seen from any point: 1 all around, negative from
 * its front. Distant groups of triangles are taken together as dipoles (Barill et al. 2018).
 */
export class SolidAngle {
  readonly tree: TriangleTree;
  /** Middle, summed area vector and radius per node */
  private readonly groups: Float64Array;
  /** Summed area per node */
  private readonly area: Float64Array;
  /** Middle, radius and area of each triangle, in the order of the leaves */
  private readonly single: Float64Array;
  private readonly stack = new Int32Array(128);

  constructor(mesh: MeshData) {
    const tree = new TriangleTree(mesh);
    this.tree = tree;
    const { firstLeaf, leafCount, corners } = tree;
    const groups = new Float64Array(7 * (firstLeaf + leafCount));
    const weight = new Float64Array(firstLeaf + leafCount);
    const single = new Float64Array(5 * tree.triangleCount);
    for (let node = firstLeaf + leafCount - 1; node >= 0; node--) {
      const g = 7 * node;
      const parts: [number, number, number, number][] = []; // weight and middle
      if (node >= firstLeaf) {
        for (let i = 9 * tree.leafStart(node - firstLeaf); i < 9 * tree.leafStart(node - firstLeaf + 1); i += 9) {
          const [ux, uy, uz] = [corners[i + 3] - corners[i], corners[i + 4] - corners[i + 1], corners[i + 5] - corners[i + 2]];
          const [vx, vy, vz] = [corners[i + 6] - corners[i], corners[i + 7] - corners[i + 1], corners[i + 8] - corners[i + 2]];
          const area = [(uy * vz - uz * vy) / 2, (uz * vx - ux * vz) / 2, (ux * vy - uy * vx) / 2];
          for (let k = 0; k < 3; k++) groups[g + 3 + k] += area[k];
          const middle = [0, 1, 2].map((k) => (corners[i + k] + corners[i + 3 + k] + corners[i + 6 + k]) / 3);
          const size = Math.hypot(area[0], area[1], area[2]);
          parts.push([size, middle[0], middle[1], middle[2]]);
          const radius = Math.max(...[0, 3, 6].map((o) => Math.hypot(corners[i + o] - middle[0], corners[i + o + 1] - middle[1], corners[i + o + 2] - middle[2])));
          single.set([...middle, radius, size], (5 * i) / 9);
        }
      } else {
        for (const child of [2 * node + 1, 2 * node + 2]) {
          for (let k = 0; k < 3; k++) groups[g + 3 + k] += groups[7 * child + 3 + k];
          parts.push([weight[child], groups[7 * child], groups[7 * child + 1], groups[7 * child + 2]]);
        }
      }
      for (const [size, x, y, z] of parts) {
        weight[node] += size;
        groups[g] += size * x;
        groups[g + 1] += size * y;
        groups[g + 2] += size * z;
      }
      const { bounds } = tree;
      for (let k = 0; k < 3; k++) groups[g + k] = weight[node] > 0 ? groups[g + k] / weight[node] : bounds[6 * node + k];
      // the farthest corner of the box is at least as far as any point of the triangles
      groups[g + 6] = Math.hypot(...[0, 1, 2].map((k) => Math.max(groups[g + k] - bounds[6 * node + k], bounds[6 * node + 3 + k] - groups[g + k])));
    }
    this.groups = groups;
    this.area = weight;
    this.single = single;
  }

  /** Upper bound for how much the covered part changes on the way from a point to any other within `radius` */
  variation(x: number, y: number, z: number, radius: number): number {
    const { groups, stack, area, tree } = this;
    let total = 0;
    let depth = 0;
    stack[depth++] = 0;
    while (depth > 0) {
      const node = stack[--depth];
      const g = 7 * node;
      const reach = groups[g + 6];
      const nearest = Math.sqrt((groups[g] - x) ** 2 + (groups[g + 1] - y) ** 2 + (groups[g + 2] - z) ** 2) - radius - reach;
      if (nearest > reach) {
        // the view of an area A from the distance d changes by at most 2 A / d^3 per unit of length
        total += (2 * radius * area[node]) / (nearest * nearest * nearest);
      } else if (node < tree.firstLeaf) {
        stack[depth++] = 2 * node + 1;
        stack[depth++] = 2 * node + 2;
      } else {
        const { single } = this;
        const end = tree.leafStart(node - tree.firstLeaf + 1);
        for (let i = tree.leafStart(node - tree.firstLeaf); i < end; i++) {
          const t = 5 * i;
          const gap = Math.sqrt((single[t] - x) ** 2 + (single[t + 1] - y) ** 2 + (single[t + 2] - z) ** 2) - radius - single[t + 3];
          if (gap <= 0) return Infinity;
          total += (2 * radius * single[t + 4]) / (gap * gap * gap);
        }
      }
      if (total > 4 * Math.PI) return Infinity;
    }
    return total / (4 * Math.PI);
  }

  at(x: number, y: number, z: number): number {
    const { groups, stack, tree } = this;
    const { corners, firstLeaf } = tree;
    if (tree.triangleCount === 0) return 0;
    let total = 0;
    let depth = 0;
    stack[depth++] = 0;
    while (depth > 0) {
      const node = stack[--depth];
      const g = 7 * node;
      const dx = groups[g] - x;
      const dy = groups[g + 1] - y;
      const dz = groups[g + 2] - z;
      const squared = dx * dx + dy * dy + dz * dz;
      const reach = 3 * groups[g + 6];
      if (squared > reach * reach) {
        total += (groups[g + 3] * dx + groups[g + 4] * dy + groups[g + 5] * dz) / (squared * Math.sqrt(squared));
      } else if (node < firstLeaf) {
        stack[depth++] = 2 * node + 1;
        stack[depth++] = 2 * node + 2;
      } else {
        const end = 9 * tree.leafStart(node - firstLeaf + 1);
        for (let i = 9 * tree.leafStart(node - firstLeaf); i < end; i += 9) total += solidAngle(corners, i, x, y, z);
      }
    }
    return total / (4 * Math.PI);
  }
}

/** Solid angle of a triangle after van Oosterom and Strackee (1983), positive when its back is seen */
function solidAngle(p: Float32Array, i: number, x: number, y: number, z: number): number {
  const ax = p[i] - x;
  const ay = p[i + 1] - y;
  const az = p[i + 2] - z;
  const bx = p[i + 3] - x;
  const by = p[i + 4] - y;
  const bz = p[i + 5] - z;
  const cx = p[i + 6] - x;
  const cy = p[i + 7] - y;
  const cz = p[i + 8] - z;
  const a = Math.sqrt(ax * ax + ay * ay + az * az);
  const b = Math.sqrt(bx * bx + by * by + bz * bz);
  const c = Math.sqrt(cx * cx + cy * cy + cz * cz);
  const volume = ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  const spread = a * b * c + (ax * bx + ay * by + az * bz) * c + (bx * cx + by * cy + bz * cz) * a + (cx * ax + cy * ay + cz * az) * b;
  return 2 * Math.atan2(volume, spread);
}
