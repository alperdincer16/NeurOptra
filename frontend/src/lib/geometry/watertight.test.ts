import { describe, expect, it } from 'vitest';
import { signedVolume } from './audit';
import { TriangleTree } from './bvh';
import { countSelfIntersections } from './intersections';
import { emptyMesh, type MeshData } from './mesh';
import { mergeMeshes } from './parts';
import { sampledDistance, solidProblems } from './testing/inspect';
import { box, brainlike, flipped, icosphere, randomizer, sheet, soup, translated, tube, withoutFaces } from './testing/shapes';
import { makeWatertight } from './watertight';

const above = (mesh: MeshData, height: number): ((t: number) => boolean) => (t) =>
  [0, 1, 2].reduce((sum, k) => sum + mesh.positions[3 * mesh.indices[3 * t + k] + 2], 0) / 3 > height;

describe('makeWatertight', () => {
  it('reproduces closed surfaces and bounds the difference', () => {
    const cavity = mergeMeshes([icosphere(12, 10), flipped(icosphere(6, 8))]);
    for (const [mesh, voxelMm, largest] of [[brainlike(30, 16), 1, 0.25], [cavity, 0.8, 0.1], [box([12, 9, 7], 2), 0.8, 0.7]] as const) {
      const copy = { positions: mesh.positions.slice(), indices: mesh.indices.slice() };
      const { mesh: result, errorMm } = makeWatertight(mesh, { voxelMm });
      expect(mesh).toEqual(copy);
      expect(solidProblems(result)).toEqual([]);
      expect(errorMm).toBeGreaterThanOrEqual(Math.max(sampledDistance(mesh, result, 10), sampledDistance(result, mesh)) - 1e-6);
      expect(errorMm).toBeLessThan(largest);
      expect(signedVolume(result) / signedVolume(mesh)).toBeCloseTo(1, 1);
    }
  });
  it('closes holes with nearly flat lids, whichever way the surface faces', () => {
    const ball = icosphere(12, 12);
    const holed = withoutFaces(ball, above(ball, 8));
    const cap = (Math.PI * 16 * (3 * 12 - 4)) / 3;
    for (const mesh of [holed, flipped(holed), soup(holed)]) {
      const { mesh: result, errorMm } = makeWatertight(mesh, { voxelMm: 0.6 });
      expect(solidProblems(result)).toEqual([]);
      expect(signedVolume(result) / (signedVolume(ball) - cap)).toBeCloseTo(1, 1);
      expect(sampledDistance(mesh, result)).toBeLessThanOrEqual(errorMm + 1e-6);
      expect(errorMm).toBeLessThan(0.6); // the sharp edge between ball and lid is blunted
    }
    const vessel = makeWatertight(tube(4, 20, 30, 20), { voxelMm: 0.5 });
    expect(solidProblems(vessel.mesh)).toEqual([]);
    expect(signedVolume(vessel.mesh) / (Math.PI * 16 * 20)).toBeCloseTo(1, 1);
  });
  it('unites parts that run into each other', () => {
    const ball = icosphere(10, 10);
    const pair = mergeMeshes([ball, translated(ball, [10, 0, 0])]);
    const { mesh, errorMm } = makeWatertight(pair, { voxelMm: 0.6 });
    expect(solidProblems(mesh)).toEqual([]);
    expect(countSelfIntersections(new TriangleTree(mesh))).toBe(0);
    // two balls without the lens they share
    expect(signedVolume(mesh) / ((4 / 3) * Math.PI * 1000 * 2 - (5 * Math.PI * 1000) / 12)).toBeCloseTo(1, 1);
    // the walls inside do not count as deviation
    expect(errorMm).toBeLessThan(0.6);
  });
  it('makes a solid of loose triangles with gaps between them', () => {
    const loose = soup(icosphere(12, 10));
    const random = randomizer(2);
    for (let t = 0; t < loose.positions.length; t += 9) {
      const shift = [0, 1, 2].map(() => 0.1 * (random() - 0.5));
      for (let i = 0; i < 9; i++) loose.positions[t + i] += shift[i % 3];
    }
    const { mesh } = makeWatertight(loose, { voxelMm: 0.8 });
    expect(solidProblems(mesh)).toEqual([]);
    expect(signedVolume(mesh) / signedVolume(icosphere(12, 10))).toBeCloseTo(1, 1);
  });
  it('explains when it cannot help', () => {
    expect(() => makeWatertight(sheet(20, 20, 4, 4), { voxelMm: 1 })).toThrow('encloses no volume');
    expect(() => makeWatertight(emptyMesh(), { voxelMm: 1 })).toThrow('empty');
    expect(() => makeWatertight(icosphere(80, 4), { voxelMm: 0.1 })).toThrow(/Choose at least 0\.\d\d mm/);
    expect(() => makeWatertight(icosphere(8, 4), { voxelMm: 0 })).toThrow('voxel size');
  });
});
