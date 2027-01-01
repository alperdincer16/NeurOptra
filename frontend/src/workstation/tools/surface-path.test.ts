import { describe, expect, it, vi } from 'vitest';
import type { Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { normalize, scale } from '@/lib/vec';
import { openBench } from '../state/edit.fixtures';
import { patch } from './surface-path';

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
});
