/**
 * What tools take out of structures: what is left of each, the part that was taken out as a solid
 * of its own, and how much was taken out of all of them together.
 */
import { GeometryError, type ToolSolid } from '@/lib/geometry/contract';
import { cutOut } from '@/lib/geometry/cut-out';
import { fromManifold, volumeOf, withManifold, type Manifold } from '@/lib/geometry/manifold';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { assertMesh } from '@/lib/geometry/validate';

/** Volumes below this are rounding noise, not tissue; the same limit as for a single cut (lib/geometry/cut.ts). */
const NOISE_MM3 = 1e-7;

export interface Removal {
  /** What is left of the structure */
  mesh: MeshData;
  /** What was taken out of it, a closed solid */
  removed: MeshData;
  removedMm3: number;
}
export interface Removals {
  /** In the order of the structures. A structure the tools do not touch, or of which they would leave nothing, stays as it is */
  parts: (Removal | 'untouched' | 'nothing-left')[];
  /** Volume of all removed parts together. Structures can overlap; what several of them lost in the same place counts once */
  totalMm3: number;
}

/** Subtracts the tools from every structure. */
export async function removeTools(targets: MeshData[], tools: ToolSolid[]): Promise<Removals> {
  if (tools.length === 0) throw new GeometryError('no_selection', 'No tool was placed.');
  for (const target of targets) assertMesh(target);
  return withManifold((scope) => {
    const { wasm, body, space, apply, meshOf, tool, keep } = scope;
    const solids = tools.map((shape) => tool(shape));
    const cutter = solids.length === 1 ? solids[0] : keep(wasm.Manifold.union(solids));
    const taken: Manifold[] = [];
    const parts = targets.map((target): Removals['parts'][number] => {
      const overlap = cutOut(scope, space(target), cutter);
      // Measured on the overlap itself: the difference of the volumes before and after is noise for a small cut in a large structure.
      const removedMm3 = volumeOf(overlap);
      if (removedMm3 < NOISE_MM3) return 'untouched';
      const [after] = apply([body(target)], (solid) => [solid.subtract(cutter)]);
      if (after.inside.isEmpty()) return 'nothing-left';
      taken.push(overlap);
      return { mesh: meshOf(after), removed: fromManifold(overlap), removedMm3 };
    });
    const totalMm3 = taken.length === 0 ? 0 : taken.length === 1 ? taken[0].volume() : keep(wasm.Manifold.union(taken)).volume();
    return { parts, totalMm3 };
  });
}

/**
 * Area of the triangles of a solid that lie on a surface, in mm². With the part a tool removed and
 * the surface of the structure as it was before, this is how much of that surface was removed:
 * the faces the tool itself made are inside the structure, not on its surface.
 * `on` tells whether a point lies on the surface.
 */
export function areaOn({ positions: p, indices }: MeshData, on: (point: Vec3) => boolean): number {
  let doubled = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [3 * indices[t], 3 * indices[t + 1], 3 * indices[t + 2]];
    if (!on([(p[a] + p[b] + p[c]) / 3, (p[a + 1] + p[b + 1] + p[c + 1]) / 3, (p[a + 2] + p[b + 2] + p[c + 2]) / 3])) continue;
    const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    doubled += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }
  return doubled / 2;
}
