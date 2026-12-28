import { describe, expect, it } from 'vitest';
import { signedVolume } from './audit';
import { TriangleTree } from './bvh';
import { extrudeFaces, thickenSurface } from './extrude';
import { countSelfIntersections } from './intersections';
import { surfaceArea } from './measure';
import { emptyMesh, type MeshData } from './mesh';
import { mergeMeshes } from './parts';
import { inspect, sampledDistance, solidProblems } from './testing/inspect';
import { box, brainlike, icosphere, sheet, torus, tube, warped, withoutFaces } from './testing/shapes';

const facesWhere = (mesh: MeshData, test: (x: number, y: number, z: number) => boolean): Uint32Array =>
  Uint32Array.from({ length: mesh.indices.length / 3 }, (_, t) => t).filter((t) => {
    const [x, y, z] = [0, 1, 2].map((k) => [0, 1, 2].reduce((sum, c) => sum + mesh.positions[3 * mesh.indices[3 * t + c] + k], 0) / 3);
    return test(x, y, z);
  });

describe('extrudeFaces', () => {
  it('raises and lowers a face of a box by the exact volume', () => {
    const cube = box([10, 10, 10], 5);
    const top = facesWhere(cube, (x, y, z) => z > 4.99 && Math.abs(x) < 3 && Math.abs(y) < 3); // 6 by 6
    for (const distanceMm of [4, -4]) {
      const copy = { positions: cube.positions.slice(), indices: cube.indices.slice() };
      for (const direction of [undefined, [0, 0, 7] as [number, number, number]]) {
        const result = extrudeFaces(cube, { faces: top, distanceMm, direction });
        expect(solidProblems(result)).toEqual([]);
        expect(signedVolume(result)).toBeCloseTo(1000 + 36 * distanceMm, 2);
      }
      expect(cube).toEqual(copy);
    }
    // sideways: a sheared block has the same volume
    expect(signedVolume(extrudeFaces(cube, { faces: top, distanceMm: Math.SQRT2 * 4, direction: [1, 0, 1] }))).toBeCloseTo(1144, 2);
  });
  it('leaves no flat triangles where the outline runs along the direction', () => {
    const cube = box([8, 8, 8], 4);
    const corner = facesWhere(cube, (x, y, z) => z > 3.99 && x > 0 && Math.abs(y) < 2);
    for (const distanceMm of [0.7, -0.7, 3]) {
      const moved = extrudeFaces(cube, { faces: corner, distanceMm, direction: [1, 0, 0] });
      expect(solidProblems(moved)).toEqual([]);
      expect(signedVolume(moved)).toBeCloseTo(512, 3);
    }
  });
  it('moves every face by the full distance around corners', () => {
    const cube = box([10, 10, 10], 4);
    const grown = extrudeFaces(cube, { faces: Uint32Array.from({ length: cube.indices.length / 3 }, (_, t) => t), distanceMm: 1 });
    expect(signedVolume(grown)).toBeCloseTo(1728, 1);
  });
  it('builds up a patch of a curved surface', () => {
    const brain = brainlike(40, 24);
    const patch = facesWhere(brain, (x, y, z) => z > 30 && Math.hypot(x, y) < 15);
    const flap = extrudeFaces(brain, { faces: patch, distanceMm: 3 });
    expect(solidProblems(flap)).toEqual([]);
    const area = surfaceArea({ positions: brain.positions, indices: Uint32Array.from([...patch].flatMap((t) => [...brain.indices.subarray(3 * t, 3 * t + 3)])) });
    expect((signedVolume(flap) - signedVolume(brain)) / (3 * area)).toBeCloseTo(1, 0);
  });
  it('makes a plate of an open sheet', () => {
    const flat = sheet(20, 10, 6, 6);
    const plate = extrudeFaces(flat, { faces: Uint32Array.from({ length: 72 }, (_, t) => t), distanceMm: 2 });
    expect(solidProblems(plate)).toEqual([]);
    expect(signedVolume(plate)).toBeCloseTo(400, 2);
  });
  it('explains mistakes', () => {
    const cube = box([10, 10, 10], 2);
    expect(() => extrudeFaces(cube, { faces: new Uint32Array(0), distanceMm: 2 })).toThrow('Nothing is selected');
    expect(() => extrudeFaces(cube, { faces: Uint32Array.of(0), distanceMm: 0 })).toThrow('must not be zero');
    expect(() => extrudeFaces(cube, { faces: Uint32Array.of(0), distanceMm: 1, direction: [0, 0, 0] })).toThrow('no length');
  });
});

describe('thickenSurface', () => {
  it('has the exact thickness on flat and round shapes', () => {
    expect(signedVolume(thickenSurface(sheet(20, 10, 8, 8), { thicknessMm: 0.5 }))).toBeCloseTo(100, 3);
    const shell = thickenSurface(icosphere(30, 24), { thicknessMm: 2 });
    expect(solidProblems(shell)).toEqual([]);
    expect(signedVolume(shell) / ((4 / 3) * Math.PI * (30 ** 3 - 28 ** 3))).toBeCloseTo(1, 1);
    const wall = thickenSurface(tube(6, 20, 48, 20), { thicknessMm: 1 });
    expect(solidProblems(wall)).toEqual([]);
    expect(signedVolume(wall) / (Math.PI * (36 - 25) * 20)).toBeCloseTo(1, 1);
    expect(inspect(wall).euler).toBe(0);
  });
  it('keeps the surface as its outer side and never passes through itself', () => {
    const folded = withoutFaces(brainlike(40, 24, 3, 0.12), (t) => t < 5000);
    for (const thicknessMm of [0.6, 4]) {
      const dura = thickenSurface(folded, { thicknessMm });
      expect(solidProblems(dura)).toEqual([]);
      expect(countSelfIntersections(new TriangleTree(dura))).toBe(0);
      expect(sampledDistance(folded, dura)).toBeLessThan(1e-5);
    }
    // more than there is room for
    for (const [mesh, thicknessMm] of [[box([10, 10, 10], 6), 8], [torus(12, 3, 40, 20), 5]] as const) {
      const solid = thickenSurface(mesh, { thicknessMm });
      expect(solidProblems(solid)).toEqual([]);
      expect(countSelfIntersections(new TriangleTree(solid))).toBe(0);
    }
  });
  it('does not get thinner where the surface touches or crosses itself from the start', () => {
    const floor = sheet(20, 20, 8, 8);
    const wall = warped(floor, (x, y) => [0, y, -10 - x]); // hangs below the middle of the floor
    const slope = warped(floor, (x, y) => [x, y, 0.1 + x / 3]); // runs through it
    for (const [mesh, share] of [[mergeMeshes([floor, wall]), 0.9], [mergeMeshes([floor, slope]), 0.9]] as const) {
      const solid = thickenSurface(mesh, { thicknessMm: 0.5 });
      expect(solidProblems(solid)).toEqual([]);
      expect(signedVolume(solid) / (0.5 * surfaceArea(mesh))).toBeGreaterThan(share);
    }
  });
  it('explains surfaces without a clear side', () => {
    const cube = box([10, 10, 10], 2);
    const twisted = { positions: cube.positions, indices: cube.indices.slice() };
    [twisted.indices[0], twisted.indices[1]] = [twisted.indices[1], twisted.indices[0]];
    expect(() => thickenSurface(twisted, { thicknessMm: 1 })).toThrow('Use Repair first');
    expect(() => thickenSurface(emptyMesh(), { thicknessMm: 1 })).toThrow('empty');
    expect(() => thickenSurface(cube, { thicknessMm: -1 })).toThrow('thickness');
  });
});
