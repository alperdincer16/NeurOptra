import { describe, expect, it } from 'vitest';
import { checkSolidity, signedVolume } from './audit';
import { booleanMeshes } from './cut';
import { measureMesh } from './measure';
import { emptyMesh, type MeshData } from './mesh';
import { mergeMeshes } from './parts';
import { meshQuality } from './quality';
import { demonstrationHead } from './testing/head';
import { box, brainlike, flipped, gyroid, icosphere, sheet, soup, torus, translated, tube, warped } from './testing/shapes';

const cube = box([20, 20, 20]);
const halfway = mergeMeshes([cube, translated(cube, [10, 0, 0])]);
const twice = (mesh: MeshData): number => measureMesh(mesh).overlapMm3;

describe('volume that counts more than once', () => {
  it('is what overlapping parts share, whichever way they face', () => {
    expect(measureMesh(halfway).volumeMm3).toBeCloseTo(16_000, 3);
    expect(twice(halfway) / 4000).toBeCloseTo(1, 3);
    // both inside out, as after Flip normals
    expect(twice(flipped(halfway)) / 4000).toBeCloseTo(1, 3);
    expect(twice(soup(halfway)) / 4000).toBeCloseTo(1, 3);
    // turned against the grid, and far from the origin
    const tilted = warped(halfway, (x, y, z) => [0.8 * x - 0.6 * y + 200, 0.48 * x + 0.64 * y - 0.6 * z - 90, 0.36 * x + 0.48 * y + 0.8 * z + 60]);
    expect(measureMesh(tilted).volumeMm3).toBeCloseTo(16_000, 0);
    expect(twice(tilted) / 4000).toBeCloseTo(1, 3);
  });

  it('is found where no triangles cross', () => {
    const inner = icosphere(4, 12, [2, 1, -3]);
    const nested = mergeMeshes([icosphere(10, 16), inner]);
    expect(meshQuality(nested, true).selfIntersections).toBe(0);
    expect(twice(nested) / signedVolume(inner)).toBeCloseTo(1, 2);
    // there three times: twice too often
    expect(twice(mergeMeshes([inner, inner, inner])) / signedVolume(inner)).toBeCloseTo(2, 2);
  });

  it('is found where two walls share less than the distance between two points of the grid', () => {
    const plates = mergeMeshes([box([200, 200, 100]), translated(box([200, 200, 100]), [0, 0, 99])]);
    expect(Math.abs(twice(plates) / (200 * 200) - 1)).toBeLessThan(0.05);
  });

  it('is found in a single part that runs into itself', () => {
    // a vessel of radius 3 mm along a circle of radius 10 mm, 400 degrees long
    const degrees = Math.PI / 180;
    const loop = warped(tube(3, 4000 * degrees, 48, 200, true), (x, y, z) => [(10 + x) * Math.cos(z / 10), (10 + x) * Math.sin(z / 10), -y]);
    expect(meshQuality(loop)).toMatchObject({ components: 1, watertight: true, misorientedEdges: 0 });
    expect(twice(loop) / (Math.PI * 9 * 400 * degrees)).toBeCloseTo(1, 2);
  });

  it('is negative where cavities overlap or reach out of the surface, because the volume is too small then', async () => {
    const cavity = (x: number): MeshData => box([10, 10, 10], 1, [x, 0, 0]);
    // a thin wall whose sides were smoothed apart from each other
    const rough = warped(icosphere(19.7, 24), (x, y, z) => {
      const scale = 1 + (0.5 * (Math.sin(0.9 * x + 1) * Math.cos(1.1 * y) + Math.sin(1.3 * z))) / 20;
      return [x * scale, y * scale, z * scale];
    });
    const cases: [number, number, MeshData, ...MeshData[]][] = [[6000, 6500, cube, cavity(-2), cavity(3)], [7000, 7200, cube, cavity(7)], [1430, 1695, icosphere(20, 24), rough]];
    for (const [counted, there, solid, ...cavities] of cases) {
      const mesh = mergeMeshes([solid, ...cavities.map(flipped)]);
      const { volumeMm3, overlapMm3 } = measureMesh(mesh);
      expect(volumeMm3! / counted).toBeCloseTo(1, 1);
      let space = solid;
      for (const shape of cavities) space = await booleanMeshes(space, shape, 'subtract');
      expect(signedVolume(space) / there).toBeCloseTo(1, 1);
      expect(Math.abs(volumeMm3! - overlapMm3 - signedVolume(space))).toBeLessThan(0.02 * (there - counted));
      expect(measureMesh(flipped(mesh)).overlapMm3).toBeCloseTo(overlapMm3, 6);
      // the quality report has the amount
      expect(meshQuality(mesh, true).overlapMm3).toBeCloseTo(-overlapMm3, 6);
    }
    // what is there twice does not hide what is missing
    const both = mergeMeshes([halfway, ...[-2, 3].map((x) => flipped(translated(cavity(x), [-60, 0, 0]))), translated(cube, [-60, 0, 0])]);
    expect([twice(both) / 3500, meshQuality(both, true).overlapMm3! / 4500].map((ratio) => Math.round(100 * ratio))).toEqual([100, 100]);
  });

  it('is told apart from what parts that are inside out subtract', () => {
    const other = box([10, 10, 10], 1, [40, 0, 0]);
    const nested = [icosphere(20, 10), flipped(icosphere(15, 10)), icosphere(5, 6)];
    const cases: [MeshData, MeshData][] = [
      [mergeMeshes([cube, other]), mergeMeshes([cube, flipped(other)])],
      [mergeMeshes([cube, other]), mergeMeshes([flipped(cube), other])],
      [mergeMeshes(nested), mergeMeshes([nested[0], nested[1], flipped(nested[2])])],
      [mergeMeshes([halfway, other]), mergeMeshes([halfway, flipped(other)])],
    ];
    for (const [right, wrong] of cases) {
      const [was, is] = [measureMesh(right), measureMesh(wrong)];
      expect([was.insideOut, is.insideOut]).toEqual([false, true]);
      expect(is.volumeMm3!).toBeLessThan(was.volumeMm3! - 900);
      // without either defect both enclose the same
      expect(is.volumeMm3! - is.overlapMm3).toBeCloseTo(was.volumeMm3! - was.overlapMm3, 3);
      expect(meshQuality(wrong, true)).toMatchObject({ insideOutParts: 1, overlapMm3: meshQuality(right, true).overlapMm3 });
      // turned as a whole, the volume is right
      expect(measureMesh(flipped(right))).toEqual(was);
    }
  });

  it('is nothing for cavities, parts that touch, folds and open surfaces', () => {
    const shell = [icosphere(10, 12), flipped(icosphere(7, 10))];
    const none: Record<string, MeshData> = {
      box: cube,
      'solid with a cavity': mergeMeshes(shell),
      'turned as a whole': flipped(mergeMeshes(shell)),
      'solid in a cavity': mergeMeshes([...shell, icosphere(3, 8, [2, 0, 0])]),
      'parts that share a wall': mergeMeshes([box([10, 10, 10]), box([10, 10, 10], 3, [10, 0, 0]), box([4, 7, 9], 2, [0, 8.5, 0])]),
      'parts side by side': mergeMeshes([cube, translated(cube, [25, 3, 0])]),
      ring: torus(10, 3, 40, 20),
      folds: brainlike(40, 40),
      maze: gyroid(20, 40),
      'open surface': sheet(10, 10, 4, 4),
      'flat surface': { positions: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0), indices: Uint32Array.of(0, 1, 2, 0, 2, 1) },
      nothing: emptyMesh(),
    };
    for (const [name, mesh] of Object.entries(none)) expect(twice(mesh), name).toBe(0);
  });

  it('is nothing in the surfaces of the demonstration head, which are all solids', () => {
    const head = demonstrationHead();
    expect([...head.keys()]).toEqual(expect.arrayContaining(['skull', 'brain', 'arteries', 'tumor']));
    for (const [key, surface] of head) {
      expect(twice(surface), key).toBe(0);
      expect(checkSolidity(surface), key).toEqual({ solid: true, problem: null });
    }
  });

  it('is part of the quality report when the surface is checked against itself', () => {
    expect(meshQuality(halfway, true).overlapMm3! / 4000).toBeCloseTo(1, 3);
    expect(meshQuality(cube, true).overlapMm3).toBe(0);
    expect(meshQuality(halfway).overlapMm3).toBeNull();
    expect(meshQuality(sheet(10, 10, 4, 4), true).overlapMm3).toBeNull();
  });
});
