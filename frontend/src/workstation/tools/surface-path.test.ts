import { describe, expect, it, vi } from 'vitest';
import type { Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { lerp, norm, normalize, scale } from '@/lib/vec';
import { openBench } from '../state/edit.fixtures';
import { follow, patch } from './surface-path';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const areaOf = async (surface: MeshData, outline: Vec3[]): Promise<number | undefined> => {
  await openBench({ part: surface });
  const found = patch('part', outline);
  return found ? found.areaMm2 / 100 : undefined;
};

describe('the area inside of an outline', () => {
  /** The corners of a square on the upper face of the box, which lies in z = 20 */
  const square = (size: number, [x, y]: number[]): Vec3[] => [[x, y, 20], [x + size, y, 20], [x + size, y + size, 20], [x, y + size, 20]];

  it('is right on a surface of large triangles, wherever the outline lies in them', async () => {
    const coarse = box([100, 60, 40], 1);
    expect(coarse.indices).toHaveLength(12 * 3);
    for (const at of [[-10, -10], [3.3, -17.2], [-38, 4.6]]) {
      expect((await areaOf(coarse, square(20, at)))! / 4, String(at)).toBeGreaterThan(0.97);
      expect((await areaOf(coarse, square(20, at)))! / 4, String(at)).toBeLessThan(1.03);
    }
    expect((await areaOf(coarse, square(5, [11, 2])))! / 0.25).toBeCloseTo(1, 1);
    // Around an edge of the box: 10 mm on each of two faces
    expect((await areaOf(coarse, [[40, -10, 20], [50, -10, 20], [50, -10, 10], [50, 10, 10], [50, 10, 20], [40, 10, 20]]))! / 4).toBeCloseTo(1, 1);
  });

  it('is found where the middle of the outline lies outside of it', async () => {
    // A horseshoe: 30 x 20 mm without a notch of 20 x 15 mm from one side
    const horseshoe: Vec3[] = [[-15, -10, 20], [15, -10, 20], [15, 10, 20], [10, 10, 20], [10, -5, 20], [-10, -5, 20], [-10, 10, 20], [-15, 10, 20]];
    expect((await areaOf(box([100, 60, 40], 1), horseshoe))! / 3).toBeCloseTo(1, 1);
    // Triangles with edges of 2 mm are not divided: right to about half an edge along the outline
    const fine = (await areaOf(box([100, 60, 40], 50), horseshoe))! / 3;
    expect(fine).toBeGreaterThan(0.85);
    expect(fine).toBeLessThan(1.15);
  });

  it('is that of the curved surface', async () => {
    // A cap of 30 degrees on a ball of 50 mm, whose triangles have edges of about 2 and of about 12 mm
    const ring = Array.from({ length: 24 }, (_, i): Vec3 => scale(normalize([Math.sin((i * Math.PI) / 12) * 0.5, Math.cos((i * Math.PI) / 12) * 0.5, Math.sqrt(0.75)]), 50));
    const cap = (2 * Math.PI * 2500 * (1 - Math.sqrt(0.75))) / 100;
    for (const n of [30, 5]) expect((await areaOf(icosphere(50, n), ring))! / cap, `${n}`).toBeCloseTo(1, 1);
  });

  it('is that of the side it was drawn on, where the other side of the wall is nearer to the middle', async () => {
    // A skull of 6 mm, and caps of it drawn from outside and from inside
    const inside = icosphere(69, 30);
    const shell = mergeMeshes([icosphere(75, 30), { positions: inside.positions, indices: inside.indices.toReversed() }]);
    const ring = (radius: number, degrees: number, clicks: number): Vec3[] =>
      Array.from({ length: clicks }, (_, i) => { const [turn, tilt] = [(i * 2 * Math.PI) / clicks, (degrees * Math.PI) / 180]; return scale([Math.sin(turn) * Math.sin(tilt), Math.cos(turn) * Math.sin(tilt), Math.cos(tilt)], radius); });
    const cap = (radius: number, degrees: number): number => (2 * Math.PI * radius ** 2 * (1 - Math.cos((degrees * Math.PI) / 180))) / 100;
    expect(cap(75, 25)).toBeCloseTo(33.1, 1);
    for (const degrees of [12, 25, 40]) {
      expect((await areaOf(shell, ring(75, degrees, 24)))! / cap(75, degrees), `outside, ${degrees}`).toBeCloseTo(1, 1);
      expect((await areaOf(shell, ring(69, degrees, 24)))! / cap(69, degrees), `inside, ${degrees}`).toBeCloseTo(1, 1);
    }
    // Four clicks 50 mm apart: halfway between them the straight line lies nearer to the inner side.
    const corners = ring(75, 28, 4);
    expect(75 - norm(lerp(corners[0], corners[1], 0.5))).toBeGreaterThan(3.5);
    for (const p of follow('part', corners, true)) expect(norm(p)).toBeGreaterThan(74.8);
    for (const p of follow('part', ring(69, 28, 4), true)) expect(norm(p)).toBeLessThan(69.01);
  });
});
