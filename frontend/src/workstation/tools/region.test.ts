import { describe, expect, it } from 'vitest';
import type { MeshData } from '@/lib/geometry/mesh';
import { measureMesh } from '@/lib/geometry/measure';
import { rotationAbout, translation } from '@/lib/vec';
import { regionWeights, transformRegion } from './region';

/** A flat square of 21 x 21 vertices, 1 mm apart. */
function sheet(n = 21): MeshData {
  const positions = new Float32Array(n * n * 3);
  const indices: number[] = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const v = y * n + x;
      positions.set([x, y, 0], v * 3);
      if (x < n - 1 && y < n - 1) indices.push(v, v + 1, v + n + 1, v, v + n + 1, v + n);
    }
  }
  return { positions, indices: Uint32Array.from(indices) };
}
const MIDDLE = 10 * 21 + 10;

describe('moving a region', () => {
  it('lets the movement fade along the surface and reach exactly as far as asked', () => {
    const weight = regionWeights(sheet(), Uint32Array.of(MIDDLE), 5);
    expect(weight[MIDDLE]).toBe(1);
    const along = [1, 2, 3, 4, 5, 6].map((d) => weight[MIDDLE + d]);
    expect(along).toEqual(along.toSorted((a, b) => b - a));
    expect(along[0]).toBeLessThan(1);
    expect(along[3]).toBeGreaterThan(0);
    expect(along[4]).toBe(0);
    expect(along[5]).toBe(0);
    // The same distance to every side
    expect(weight[MIDDLE - 3]).toBeCloseTo(weight[MIDDLE + 3]);
    expect(weight[MIDDLE - 3 * 21]).toBeCloseTo(weight[MIDDLE + 3]);
  });

  it('moves only the selection without a soft edge and leaves the given surface alone', () => {
    const before = sheet();
    const copy = before.positions.slice();
    const after = transformRegion(before, Uint32Array.of(MIDDLE), translation([0, 0, 3]), 0);
    expect(before.positions).toEqual(copy);
    const moved = [...after.positions].filter((v, i) => v !== copy[i]);
    expect(moved).toEqual([3]);
    // A pyramid of six triangles around the vertex
    expect(measureMesh(after).areaMm2).toBeGreaterThan(measureMesh(before).areaMm2);
  });

  it('turns about the pivot it is given', () => {
    const all = Uint32Array.from({ length: 441 }, (_, i) => i);
    const after = transformRegion(sheet(), all, rotationAbout([10, 10, 0], [0, 0, 1], Math.PI / 2), 0);
    expect([...after.positions.slice(0, 3)].map((v) => Math.round(v * 1000) / 1000)).toEqual([20, 0, 0]);
    expect(measureMesh(after).areaMm2).toBeCloseTo(400, 2);
  });
});
