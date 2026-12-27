import { describe, expect, it } from 'vitest';
import { lodIndices } from './lod';
import { mergeMeshes } from './parts';
import { bruteDistance } from './testing/inspect';
import { brainlike, icosphere, translated } from './testing/shapes';

describe('lodIndices', () => {
  it('reduces into the same vertices and stays close to the shape', async () => {
    const mesh = brainlike(60, 60);
    const indices = await lodIndices(mesh, 10_000);
    expect(indices.length / 3).toBeLessThan(12_000);
    expect(indices.length / 3).toBeGreaterThan(6_000);
    let farthest = 0;
    const coarse = { positions: mesh.positions, indices };
    for (let v = 0; v < mesh.positions.length / 3; v += 997) {
      farthest = Math.max(farthest, bruteDistance(coarse, mesh.positions.subarray(3 * v, 3 * v + 3)));
    }
    expect(farthest).toBeLessThan(0.5);
  });
  it('returns small meshes unchanged and does not modify the input', async () => {
    const mesh = icosphere(5, 5);
    const copy = mesh.indices.slice();
    const same = await lodIndices(mesh, 1000);
    expect(same).toEqual(mesh.indices);
    expect(same.buffer).not.toBe(mesh.indices.buffer);
    await lodIndices(mesh, 50);
    expect(mesh.indices).toEqual(copy);
  });
  it('also reduces meshes made of many small pieces', async () => {
    const pieces = mergeMeshes(Array.from({ length: 400 }, (_, i) => translated(icosphere(1, 1), [3 * (i % 20), 3 * Math.floor(i / 20), 0])));
    const indices = await lodIndices(pieces, 1000);
    expect(indices.length / 3).toBeLessThan(1600);
    expect(indices.length).toBeGreaterThan(0);
  });
});
