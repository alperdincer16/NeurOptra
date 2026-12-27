/** Solids standing on a drawing on the screen, extending along the line of sight. */
import { fromManifold, withManifold } from '@/lib/geometry/manifold';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import type { Point2 } from './chart';
import { region } from './cutter';

/** Line of sight of a screen point (x, y): each entry is [value at the origin, change per x, change per y]. */
export interface Sight { origin: [Vec3, Vec3, Vec3]; direction: [Vec3, Vec3, Vec3] }
export const sightRay = ({ origin: o, direction: d }: Sight, x: number, y: number): { origin: Vec3; direction: Vec3 } => ({
  origin: [0, 1, 2].map((c) => o[0][c] + o[1][c] * x + o[2][c] * y) as Vec3,
  direction: [0, 1, 2].map((c) => d[0][c] + d[1][c] * x + d[2][c] * y) as Vec3,
});

export async function sightPrism(outline: Point2[], sight: Sight, near: number, far: number): Promise<MeshData> {
  return withManifold((scope) => {
    const { wasm, keep } = scope;
    const block = keep(keep(new wasm.CrossSection(region(scope, outline.map(([x, y]) => [x, -y])))).extrude(1));
    return fromManifold(keep(block.warpBatch((v: Float64Array, count: number) => {
      for (let i = 0; i < count; i++) {
        const { origin, direction } = sightRay(sight, v[i * 3], -v[i * 3 + 1]);
        // The screen's y runs down, so the top of the block is the near end.
        const depth = far + (near - far) * v[i * 3 + 2];
        for (let c = 0; c < 3; c++) v[i * 3 + c] = origin[c] + direction[c] * depth;
      }
    })));
  });
}
