import { afterEach, describe, expect, it } from 'vitest';
import { checkSolidity } from '@/lib/geometry/audit';
import type { ToolSolid } from '@/lib/geometry/contract';
import { booleanMeshes } from '@/lib/geometry/cut';
import { measureMesh } from '@/lib/geometry/measure';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box as boxOf, flipped, icosphere, tube, warped } from '@/lib/geometry/testing/shapes';
import { sphereMesh } from '@/workstation/engine/shapes';
import { carver } from './carver';
import { areaOn } from './removal';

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

  it('leaves a solid that measures right where a cavity reaches out of the structure', async () => {
    const cells = ([x, y, z]: Vec3, [a, b, c]: Vec3): MeshData => boxOf([2 * a, 2 * b, 2 * c], 1, [2 * x + a, 2 * y + b, 2 * z + c]);
    // 1 mm deep, of which 0.3 mm are outside
    const recess = warped(mergeMeshes([boxOf([40, 40, 40]), flipped(boxOf([20, 20, 1], 1, [0, 0, -19.8]))]), (x, y, z) => [Math.cos(0.3) * x - Math.sin(0.3) * y, Math.sin(0.3) * x + Math.cos(0.3) * y, z]);
    const edge: Vec3 = [10 * Math.cos(0.3), 10 * Math.sin(0.3), -20];
    const structures: [MeshData, number, Vec3][] = [
      [recess, 64_000 - 280, [0, 0, 20]],
      [recess, 64_000 - 280, edge],
      [mergeMeshes([cells([1, 1, 3], [7, 2, 2]), cells([3, 0, 2], [5, 4, 6]), flipped(cells([6, 0, 3], [3, 3, 1]))]), 126 * 8, [10, 4, 16]],
    ];
    for (const [structure, mm3, at] of structures) {
      const { id, volumeMm3 } = await start(structure);
      expect(volumeMm3).toBeCloseTo(mm3, 1);
      for (const radius of [2, 3]) {
        const { mesh, volumeMm3: left, removed } = await carver.carverCommit(id, [ball(at, radius)], true);
        if (at !== edge) expect((mm3 - left) / ((2 / 3) * Math.PI * radius ** 3)).toBeCloseTo(1, 1);
        // The next stroke begins with what this one has left
        expect((await start(mesh)).volumeMm3).toBeCloseTo(left, 1);
        expect(checkSolidity(mesh).problem).toBeNull();
        expect(Math.abs(volume(mesh) - left)).toBeLessThan(Math.max(1, left * 3e-4));
        expect(volume(mesh) + volume(removed!)).toBeCloseTo(mm3, -1);
      }
    }
  });

  it('can remove everything', async () => {
    const { id } = await start(sphereMesh([0, 0, 0], 3));
    const { mesh, volumeMm3 } = await carver.carverCommit(id, [ball([0, 0, 0], 5)]);
    expect(volumeMm3).toBe(0);
    expect(mesh.indices.length).toBe(0);
  });

  it('gives what was removed since the structure was opened as a solid of its own', async () => {
    const { id } = await start(cube());
    // Half a ball on a face while the tool moves, then a ball that stays inside the cube
    await carver.carverStep(id, [ball([0, 0, 10], 4)]);
    const during = await carver.carverCommit(id, [ball([0, 0, -2], 3)]);
    expect(during.removed).toBeNull();
    const { mesh, volumeMm3, removed } = await carver.carverCommit(id, [], true);
    expect(checkSolidity(removed!).solid).toBe(true);
    expect(volume(removed!)).toBeCloseTo(8000 - volumeMm3, 3);
    expect(volume(removed!) / ((2 / 3) * Math.PI * 64 + (4 / 3) * Math.PI * 27)).toBeCloseTo(1, 1);
    expect(volume(removed!) + volume(mesh)).toBeCloseTo(8000, 2);
    // Of the surface of the cube, the disc under the first ball is gone. The second ball touched none of it.
    const onCube = (p: Vec3) => Math.max(...p.map(Math.abs)) > 10 - 1e-3;
    const disc = areaOn(removed!, onCube) / (Math.PI * 16);
    expect(disc).toBeGreaterThan(0.98);
    expect(disc).toBeLessThan(1.02);
    // Everything else of its surface was made by the tools.
    expect(measureMesh(removed!).areaMm2 - areaOn(removed!, onCube)).toBeGreaterThan(2 * Math.PI * 16);
  });

  it('gives the removed part of a structure that is worked on through a block', async () => {
    const { id } = await start(cube());
    await carver.carverFocus(id, [0, -12, 0], [12, 12, 12]);
    const tool = ball([10, 0, 10], 4);
    await carver.carverStep(id, [tool]);
    const { volumeMm3, removed } = await carver.carverCommit(id, [tool], true);
    expect(volume(removed!)).toBeCloseTo(8000 - volumeMm3, 3);
    // A quarter of the ball lies in the cube; it took a half disc from each of two faces.
    const onCube = (p: Vec3) => Math.max(...p.map(Math.abs)) > 10 - 1e-3;
    expect(areaOn(removed!, onCube) / (Math.PI * 16)).toBeCloseTo(1, 1);
  });

  it('gives no removed part when the tools found nothing, and the whole structure when they took it all', async () => {
    const untouched = await start(cube());
    expect((await carver.carverCommit(untouched.id, [], true)).removed).toBeNull();
    expect((await carver.carverCommit(untouched.id, [ball([40, 0, 0], 3)], true)).removed).toBeNull();
    const gone = await start(sphereMesh([0, 0, 0], 3));
    const { removed, volumeMm3 } = await carver.carverCommit(gone.id, [ball([0, 0, 0], 5)], true);
    expect(volumeMm3).toBe(0);
    expect(volume(removed!)).toBeCloseTo(gone.volumeMm3, 3);
  });

  describe('on a structure whose own parts share space', () => {
    /** 12,000 mm³, of which the two share 4,000 between x = 0 and x = 10 */
    const halfway = mergeMeshes([boxOf([20, 20, 20]), boxOf([20, 20, 20], 1, [10, 0, 0])]);
    const halfBall = (radius: number) => (2 / 3) * Math.PI * radius ** 3;

    it('removes the space once, and gives it as a solid', async () => {
      // A pass of the drill across the top, and a pit, both where the two share space and beside it
      const pass: ToolSolid = { kind: 'capsule', a: [-6, 0, 10], b: [16, 0, 10], radius: 2 };
      for (const [tool, mm3] of [[pass, (Math.PI * 4 * 22) / 2 + halfBall(2)], [ball([5, 0, 10], 3), halfBall(3)], [ball([0, 0, 10], 3), halfBall(3)]] as const) {
        const { id, volumeMm3 } = await start(halfway);
        expect(volumeMm3).toBeCloseTo(12_000, 2);
        const left = await carver.carverCommit(id, [tool], true);
        expect((volumeMm3 - left.volumeMm3) / mm3).toBeCloseTo(1, 1);
        expect(volume(left.removed!)).toBeCloseTo(volumeMm3 - left.volumeMm3, 1);
        expect(checkSolidity(left.removed!)).toEqual({ solid: true, problem: null });
        expect(checkSolidity(left.mesh)).toEqual({ solid: true, problem: null });
      }
    });

    it('takes its surface once as well, and not the walls inside', async () => {
      const { id } = await start(halfway);
      const { removed } = await carver.carverCommit(id, [ball([5, 0, 10], 4)], true);
      const onTop = ([, , z]: Vec3) => z > 10 - 1e-3;
      expect(areaOn(removed!, onTop) / (Math.PI * 16)).toBeCloseTo(1, 1);
      const inside = ([x, , z]: Vec3) => z < 10 - 1e-3 && (Math.abs(x) < 1e-3 || Math.abs(x - 10) < 1e-3);
      expect(areaOn(removed!, inside)).toBe(0);
    });

    it('removes a solid that lies in another one together with it', async () => {
      // A tumor left in the surface of the brain around it, without a cavity for it
      const { id, volumeMm3 } = await start(mergeMeshes([icosphere(25, 16), icosphere(8, 10, [10, 0, 0])]));
      expect(volumeMm3).toBeCloseTo(volume(icosphere(25, 16)), 0);
      for (const tool of [ball([10, 0, 0], 4), ball([17, 0, 0], 4)]) {
        const { volumeMm3: left, mesh, removed } = await carver.carverCommit(id, [tool], true);
        expect(volume(removed!)).toBeCloseTo(volumeMm3 - left, 1);
        expect(checkSolidity(removed!)).toEqual({ solid: true, problem: null });
        expect(checkSolidity(mesh)).toEqual({ solid: true, problem: null });
      }
    });

    it('loses no stroke where skull and skull base share a place', async () => {
      // A vault of 6 mm and a plate that reaches into it, each with the corners of its own
      const vault = [icosphere(60, 24), flipped(icosphere(54, 22))];
      const plate = boxOf([104, 30, 8], 6, [0, 0, -20]);
      const head = mergeMeshes([...vault, plate]);
      const united = await booleanMeshes(mergeMeshes(vault), plate, 'union');
      const { id, volumeMm3 } = await start(head);
      expect(volumeMm3 / volume(united)).toBeCloseTo(1, 4);
      const strokes = [ball([-54, 0, -20], 5), ball([-50, 6, -18], 4), ball([30, 0, -16], 3), ball([0, 0, 60], 5), ball([53, -8, -22], 4)];
      let before = volumeMm3;
      for (const stroke of strokes) {
        const { volumeMm3: left, removed } = await carver.carverCommit(id, [stroke], true);
        expect(left).toBeLessThan(before - 20);
        before = left;
        expect(volume(removed!)).toBeCloseTo(volumeMm3 - left, 0);
        expect(checkSolidity(removed!)).toEqual({ solid: true, problem: null });
      }
    });
  });

  it('loses no stroke where a single part runs into itself', async () => {
    // A vessel of 3 mm along a circle of 10 mm, 400 degrees long: the last 40 are in the first ones
    const degrees = Math.PI / 180;
    const loop = warped(tube(3, 4000 * degrees, 48, 200, true), (x, y, z) => [(10 + x) * Math.cos(z / 10), (10 + x) * Math.sin(z / 10), -y]);
    const on = (angle: number): ToolSolid => ball([10 * Math.cos(angle * degrees), 10 * Math.sin(angle * degrees), 3], 2.5);
    const { id } = await start(loop);
    const once = (await carver.carverCommit(id, [on(180)], true)).removed!;
    for (const angle of [20, 350, 0]) {
      const { removed } = await carver.carverCommit(id, [on(angle)], true);
      expect(checkSolidity(removed!)).toEqual({ solid: true, problem: null });
    }
    const again = await start(loop);
    const { removed } = await carver.carverCommit(again.id, [on(20)], true);
    expect(volume(removed!) / volume(once)).toBeCloseTo(1, 1);
  });

  it('counts only what was inside where a cavity reaches out of the structure', async () => {
    const [outer, inner] = [icosphere(40, 20), icosphere(33, 20, [7.3, 0, 0])];
    const reaching = mergeMeshes([outer, flipped(inner)]);
    const inside = volume(await booleanMeshes(outer, inner, 'subtract'));
    const { id, volumeMm3 } = await start(reaching);
    expect(volumeMm3 / inside).toBeCloseTo(1, 5);
    // In front, and then through the thin place on the other side
    const front = ball([-40, 0, 0], 5);
    const first = await carver.carverCommit(id, [front], true);
    const alone = volume(reaching) - volume(first.mesh);
    expect((volumeMm3 - first.volumeMm3) / volume(first.removed!)).toBeCloseTo(1, 5);
    expect(alone / volume(first.removed!)).toBeCloseTo(1, 1);
    expect(checkSolidity(first.mesh).solid).toBe(true);
    const back = ball([40, 0, 0], 12);
    const second = await carver.carverCommit(id, [back], true);
    const wall = await booleanMeshes(await booleanMeshes(outer, inner, 'subtract'), sphereMesh([40, 0, 0], 12, 16), 'intersect');
    expect((first.volumeMm3 - second.volumeMm3) / volume(wall)).toBeCloseTo(1, 1);
    expect((volumeMm3 - second.volumeMm3) / volume(second.removed!)).toBeCloseTo(1, 5);
  });

  it('takes nothing between the walls of a skull that have passed each other, also after a hole has joined them', async () => {
    for (const out of [0.3, 2]) {
      const [outer, inner] = [icosphere(85, 24), icosphere(75, 24, [0, 0, 10 + out])];
      const bored = async (skull: MeshData): Promise<MeshData> => (await carver.carverCommit((await start(skull)).id, [{ kind: 'capsule', a: [95, 0, 0], b: [60, 0, 0], radius: 7 }])).mesh;
      const [passed, asItIs] = [await bored(mergeMeshes([outer, flipped(inner)])), await bored(await booleanMeshes(outer, inner, 'subtract'))];
      // Where the walls pass each other, and a ball of 60 mm that holds all of that place
      const edge = Math.acos((85 ** 2 + (10 + out) ** 2 - 75 ** 2) / (2 * 85 * (10 + out)));
      const ballAt = (angle: number, radius: number) => ball([85 * Math.sin(angle), 0, 85 * Math.cos(angle)], radius);
      for (const [tool, isBone] of [[ballAt(edge, 3), true], [ballAt(edge + 0.1, 6), true], [ballAt(0, 30), edge < 0.3], [ballAt(0, 5), false]] as const) {
        const what = `${out} mm out, ${JSON.stringify(tool)}`;
        const [before, truly] = [await start(passed), await start(asItIs)];
        const [{ mesh, volumeMm3, removed }, exact] = [await carver.carverCommit(before.id, [tool], true), await carver.carverCommit(truly.id, [tool], true)];
        expect(exact.removed !== null, what).toBe(isBone);
        expect(checkSolidity(mesh).problem, what).toBeNull();
        expect(before.volumeMm3 - volumeMm3, what).toBeCloseTo(truly.volumeMm3 - exact.volumeMm3, 1);
        if (!isBone) {
          expect(removed, what).toBeNull();
          continue;
        }
        expect(checkSolidity(removed!).problem, what).toBeNull();
        expect(volume(removed!), what).toBeCloseTo(volume(exact.removed!), 1);
      }
    }
  });

  it('refuses open surfaces and tools that were put away', async () => {
    const box = cube();
    await expect(carver.carverOpen({ positions: box.positions, indices: box.indices.slice(3) }, 'Skull')).rejects.toThrow(/Skull/);
    const { id } = await start(box);
    await carver.carverClose(id);
    await expect(carver.carverStep(id, [ball([0, 0, 0], 1)])).rejects.toThrow(/connection/);
  });
});
