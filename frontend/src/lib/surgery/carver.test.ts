import { afterEach, describe, expect, it } from 'vitest';
import { checkSolidity } from '@/lib/geometry/audit';
import type { ToolSolid } from '@/lib/geometry/contract';
import { measureMesh } from '@/lib/geometry/measure';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { sphereMesh } from '@/workstation/engine/shapes';
import { carver } from './carver';

/** A cube of 20 mm around the origin. */
function cube(half = 10): MeshData {
  const corners = [-1, 1].flatMap((z) => [-1, 1].flatMap((y) => [-1, 1].map((x) => [x * half, y * half, z * half])));
  const quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
  return { positions: Float32Array.from(corners.flat()), indices: Uint32Array.from(quads.flatMap(([a, b, c, d]) => [a, b, c, a, c, d])) };
}
const ball = (center: Vec3, radius: number): ToolSolid => ({ kind: 'capsule', a: center, b: center, radius });
const volume = (mesh: MeshData) => measureMesh(mesh).volumeMm3!;

describe('drill and aspirator', () => {
  const open: number[] = [];
  const start = async (mesh: MeshData) => {
    const { id, volumeMm3 } = await carver.carverOpen(mesh);
    open.push(id);
    return { id, volumeMm3 };
  };
  afterEach(async () => {
    for (const id of open.splice(0)) await carver.carverClose(id);
  });

  it('shows in the block exactly what the whole structure will look like there', async () => {
    const { id, volumeMm3 } = await start(cube());
    expect(volumeMm3).toBeCloseTo(8000, 3);
    // The upper right quarter of the cube, bounded inside by the box
    const block = await carver.carverFocus(id, [0, -12, 0], [12, 12, 12]);
    expect(volume(block.mesh)).toBeCloseTo(10 * 20 * 10, 2);
    const tool = ball([10, 0, 10], 4);
    const during = await carver.carverStep(id, [tool]);
    expect(checkSolidity(during.mesh).solid).toBe(true);
    const lost = volume(block.mesh) - volume(during.mesh);
    // A quarter of a ball centered on an edge of the cube
    expect(lost / ((4 / 3) * Math.PI * 64 / 4)).toBeCloseTo(1, 1);
    const { mesh, volumeMm3: left } = await carver.carverCommit(id, [tool]);
    expect(8000 - left).toBeCloseTo(lost, 1);
    expect(checkSolidity(mesh).solid).toBe(true);
    expect(volume(mesh)).toBeCloseTo(left, 1);
  });

  it('takes several positions at once and adds up strokes', async () => {
    const { id } = await start(cube());
    const apart = [ball([10, 0, 0], 3), ball([-10, 0, 0], 3)];
    const first = await carver.carverCommit(id, apart);
    expect((8000 - first.volumeMm3) / ((4 / 3) * Math.PI * 27)).toBeCloseTo(1, 1);
    const second = await carver.carverCommit(id, [ball([0, 0, 10], 3)]);
    expect((first.volumeMm3 - second.volumeMm3) / ((2 / 3) * Math.PI * 27)).toBeCloseTo(1, 1);
    // Where nothing is left, nothing more can be removed.
    const again = await carver.carverCommit(id, [ball([0, 0, 10], 2.5)]);
    expect(again.volumeMm3).toBeCloseTo(second.volumeMm3, 3);
  });

  it('can remove everything', async () => {
    const { id } = await start(sphereMesh([0, 0, 0], 3));
    const { mesh, volumeMm3 } = await carver.carverCommit(id, [ball([0, 0, 0], 5)]);
    expect(volumeMm3).toBe(0);
    expect(mesh.indices.length).toBe(0);
  });

  it('refuses open surfaces and tools that were put away', async () => {
    const box = cube();
    await expect(carver.carverOpen({ positions: box.positions, indices: box.indices.slice(3) }, 'Skull')).rejects.toThrow(/Skull/);
    const { id } = await start(box);
    await carver.carverClose(id);
    await expect(carver.carverStep(id, [ball([0, 0, 0], 1)])).rejects.toThrow(/connection/);
  });
});
