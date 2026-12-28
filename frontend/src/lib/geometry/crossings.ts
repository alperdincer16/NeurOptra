/** Keeps the walls of a surface from passing through each other when its triangles are replaced. */
import { visitBox, visitSegment, type TriangleTree } from './bvh';
import { countSelfIntersections } from './intersections';
import type { MeshData } from './mesh';
import { normalsOf } from './normals';
import { IN_PLANE, MISSES, segmentCrossing } from './predicates';
import { planeParameter } from './segments';

/**
 * Larger triangles on both sides of a thin wall can cross although all their corners lie close
 * to the original surface. This finds such places, so that another attempt can be more careful
 * there.
 */
export class CrossingGuard {
  private readonly original: TriangleTree;
  /** Crossings that the original has itself, counted when needed */
  private tolerated = -1;

  constructor(original: TriangleTree) {
    this.original = original;
  }

  get mesh(): MeshData {
    return this.original.mesh;
  }

  /**
   * If the new surface crosses itself more often than the original, visits all original triangles
   * near those places. Returns the extent of the largest triangle that crosses another, or 0.
   */
  visitOriginals(changed: TriangleTree, margin: number, visit: (triangle: number) => void): number {
    const crossing = new Set<number>();
    const count = countSelfIntersections(changed, (s, t) => crossing.add(s).add(t));
    if (count === 0) return 0;
    if (this.tolerated < 0) this.tolerated = countSelfIntersections(this.original);
    if (count <= this.tolerated) return 0;
    const { positions: p, indices } = changed.mesh;
    const { original } = this;
    let extent = 0;
    for (const t of crossing) {
      const [a, b, c] = [3 * indices[3 * t], 3 * indices[3 * t + 1], 3 * indices[3 * t + 2]];
      const [x0, y0, z0] = [0, 1, 2].map((k) => Math.min(p[a + k], p[b + k], p[c + k]) - margin);
      const [x1, y1, z1] = [0, 1, 2].map((k) => Math.max(p[a + k], p[b + k], p[c + k]) + margin);
      extent = Math.max(extent, x1 - x0, y1 - y0, z1 - z0);
      visitBox(original, x0, y0, z0, x1, y1, z1, (i) => visit(original.order[i]));
    }
    return extent;
  }

  /**
   * Distance from an original vertex to the next part of the surface straight behind or in front
   * of it, whichever is closer: the thickness of the wall or the width of the gap; at most `reach`
   */
  gapAt(vertex: number, reach: number): number {
    const { mesh, corners, order } = this.original;
    const { positions: p, indices } = mesh;
    const normals = normalsOf(mesh);
    const [x, y, z] = [p[3 * vertex], p[3 * vertex + 1], p[3 * vertex + 2]];
    let gap = reach;
    for (const length of [reach, -reach]) {
      const ex = Math.fround(x + length * normals[3 * vertex]);
      const ey = Math.fround(y + length * normals[3 * vertex + 1]);
      const ez = Math.fround(z + length * normals[3 * vertex + 2]);
      visitSegment(this.original, x, y, z, ex, ey, ez, (i) => {
        const c = 3 * order[i];
        if (indices[c] === vertex || indices[c + 1] === vertex || indices[c + 2] === vertex) return;
        const crossing = segmentCrossing(corners, 9 * i, x, y, z, ex, ey, ez);
        if (crossing !== MISSES && crossing !== IN_PLANE) gap = Math.min(gap, reach * planeParameter(corners, 9 * i, x, y, z, ex, ey, ez));
      });
    }
    return gap;
  }
}
