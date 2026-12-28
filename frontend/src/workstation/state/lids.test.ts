import { describe, expect, it } from 'vitest';
import { measureMesh } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes as joined } from '@/lib/geometry/parts';
import { inspect, solidProblems } from '@/lib/geometry/testing/inspect';
import { box, flipped, icosphere, sheet, soup, translated, tube, withoutFaces } from '@/lib/geometry/testing/shapes';
import { withLids } from './lids';

/** A prism with 12 sides and a volume of 90 mm³ */
const wall = tube(1, 30, 12, 60);
const solid = tube(1, 30, 12, 60, true);
const volume = (mesh: MeshData): number => measureMesh(withLids(mesh).mesh).volumeMm3!;
const withTriangles = (mesh: MeshData, more: number[], points: number[] = []): MeshData => ({ positions: Float32Array.from([...mesh.positions, ...points]), indices: Uint32Array.from([...mesh.indices, ...more]) });

describe('lids over the openings of a surface', () => {
  it('close each opening by itself, and flat', () => {
    const { mesh, open } = withLids(wall);
    expect(open).toBe(true);
    expect(solidProblems(mesh)).toEqual([]);
    expect(inspect(mesh).volume).toBeCloseTo(90, 3);
    // One point in the middle of each end
    expect([...mesh.positions.subarray(wall.positions.length)].map((v) => Number(v.toFixed(5)) + 0)).toEqual([0, 0, 0, 0, 0, 30]);
    expect(mesh.indices.length - wall.indices.length).toBe(3 * 2 * 12);
  });

  it('do not change the surface', () => {
    const before = structuredClone(wall);
    const { mesh } = withLids(wall);
    expect(wall).toEqual(before);
    expect(mesh.positions.subarray(0, wall.positions.length)).toEqual(wall.positions);
    expect(mesh.indices.subarray(0, wall.indices.length)).toEqual(wall.indices);
  });

  it('are not needed on a closed surface', () => {
    for (const mesh of [solid, icosphere(10, 8), joined([box([4, 4, 4]), box([2, 2, 2], 1, [9, 0, 0])])]) expect(withLids(mesh)).toEqual({ mesh, open: false });
  });

  it.each<[string, MeshData, boolean]>([
    ['inside out', flipped(wall), true],
    ['with vertices of its own for every triangle', soup(wall), true],
    ['without one triangle', withoutFaces(solid, (t) => t === 700), true],
    ['with a triangle that sticks out of it', withTriangles(solid, [solid.indices[2100], solid.indices[2101], solid.positions.length / 3], [3, 0, 15]), true],
    ['with a triangle that is there twice', withTriangles(solid, [...solid.indices.subarray(2100, 2103)]), false],
    ['with a triangle that faces the wrong way', { positions: solid.positions, indices: solid.indices.map((v, c, all) => (c === 2101 ? all[2102] : c === 2102 ? all[2101] : v)) }, false],
    ['with a triangle without an area', withTriangles(solid, [5, 5, 17]), false],
    ['with a sheet beside it', joined([wall, translated(sheet(10, 10, 5, 5), [20, 0, 0])]), true],
  ])('give the volume of a surface %s', (_, mesh, open) => {
    expect(withLids(mesh).open).toBe(open);
    expect(volume(mesh)).toBeCloseTo(90, 2);
  });

  it('are as large as a sheet, which encloses nothing', () => {
    const flat = sheet(20, 10, 8, 4);
    const { areaMm2, volumeMm3 } = measureMesh(withLids(flat).mesh);
    expect(volumeMm3).toBeCloseTo(0, 6);
    expect(areaMm2).toBeCloseTo(2 * 200, 3);
  });
});
