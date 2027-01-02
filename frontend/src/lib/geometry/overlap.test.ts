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
const twice = (mesh: MeshData): number => measureMesh(mesh).sharedMm3;

describe('the volume of a surface', () => {
  const cavity = (x: number): MeshData => flipped(box([10, 10, 10], 1, [x, 0, 0]));

  // backend/tests/imaging/test_followup_models_library.py has the same shapes and figures: both count in one way
  it.each<[string, number, MeshData]>([
    ['solids that overlap by half', 12_000, halfway],
    ['a solid in a solid', 8000, mergeMeshes([cube, box([10, 10, 10])])],
    ['cavities that overlap', 6500, mergeMeshes([cube, cavity(-2), cavity(3)])],
    ['a cavity that reaches out', 7200, mergeMeshes([cube, cavity(7)])],
    ['solids that overlap beside cavities that do', 18_500, mergeMeshes([halfway, translated(mergeMeshes([cube, cavity(-2), cavity(3)]), [60, 0, 0])])],
  ])('is the space inside: %s', (_name, space, mesh) => {
    for (const surface of [mesh, flipped(mesh), soup(mesh)]) {
      const measured = measureMesh(surface);
      expect(measured.volumeMm3! / space).toBeCloseTo(1, 3);
      expect(measured).toMatchObject({ overlapMm3: 0, insideOut: false });
      expect(meshQuality(surface)).toMatchObject({ volumeMm3: measured.volumeMm3, overlapMm3: 0 });
    }
  });

  /** A cube of 20 mm with a square shaft of 10 mm from its top, which can be deeper than the cube. */
  const pushedIn = (depth: number): MeshData => {
    const square = (low: number, high: number, z: number) => [[low, low, z], [high, low, z], [high, high, z], [low, high, z]];
    const faces = [[0, 2, 1], [0, 3, 2], [12, 13, 14], [12, 14, 15]];
    for (const k of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
      const next = k % 4 === 3 ? k - 3 : k + 1;
      faces.push([k, next, next + 4], [k, next + 4, k + 4]);
    }
    return {
      positions: Float32Array.from([...square(0, 20, 0), ...square(0, 20, 20), ...square(5, 15, 20), ...square(5, 15, 20 - depth)].flat()),
      indices: Uint32Array.from(faces.flat()),
    };
  };
  it.each([[30, 6000, 5000], [120, 10_000, 4000]])('is the space inside one part that runs into itself: a shaft %i mm deep', (depth, space, total) => {
    const mesh = pushedIn(depth);
    expect(Math.abs(signedVolume(mesh))).toBeCloseTo(total, 3);
    expect(meshQuality(mesh)).toMatchObject({ components: 1, watertight: true, misorientedEdges: 0 });
    for (const surface of [mesh, flipped(mesh)]) expect(measureMesh(surface).volumeMm3! / space).toBeCloseTo(1, 2);
  });

  it('lacks a part that is inside out twice, and says so', () => {
    const turned = mergeMeshes([cube, translated(cube, [60, 0, 0]), flipped(translated(cube, [30, 0, 0]))]);
    const wrong = { volumeMm3: expect.closeTo(8000, 6) as number, overlapMm3: expect.closeTo(-16_000, 6) as number };
    expect(measureMesh(turned)).toMatchObject({ ...wrong, insideOut: true });
    expect(meshQuality(turned)).toMatchObject({ ...wrong, insideOutParts: 1 });
  });
});

describe('space that parts of a surface share', () => {
  it('is known, whichever way the parts face', () => {
    expect(twice(halfway) / 4000).toBeCloseTo(1, 3);
    // both inside out, as after Flip normals
    expect(twice(flipped(halfway)) / 4000).toBeCloseTo(1, 3);
    expect(twice(soup(halfway)) / 4000).toBeCloseTo(1, 3);
    // turned against the grid, and far from the origin
    const tilted = warped(halfway, (x, y, z) => [0.8 * x - 0.6 * y + 200, 0.48 * x + 0.64 * y - 0.6 * z - 90, 0.36 * x + 0.48 * y + 0.8 * z + 60]);
    expect(measureMesh(tilted).volumeMm3! / 12_000).toBeCloseTo(1, 3);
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

  it('is told apart from what cavities share or have outside of the surface', async () => {
    const cavity = (x: number): MeshData => box([10, 10, 10], 1, [x, 0, 0]);
    // a thin wall whose sides were smoothed apart from each other
    const rough = warped(icosphere(19.7, 24), (x, y, z) => {
      const scale = 1 + (0.5 * (Math.sin(0.9 * x + 1) * Math.cos(1.1 * y) + Math.sin(1.3 * z))) / 20;
      return [x * scale, y * scale, z * scale];
    });
    const cases: [number, number, MeshData, ...MeshData[]][] = [[6000, 6500, cube, cavity(-2), cavity(3)], [7000, 7200, cube, cavity(7)], [1430, 1695, icosphere(20, 24), rough]];
    for (const [counted, there, solid, ...cavities] of cases) {
      const mesh = mergeMeshes([solid, ...cavities.map(flipped)]);
      const { volumeMm3, sharedMm3, sharedCavityMm3 } = measureMesh(mesh);
      expect(Math.abs(signedVolume(mesh)) / counted).toBeCloseTo(1, 1);
      let space = solid;
      for (const shape of cavities) space = await booleanMeshes(space, shape, 'subtract');
      expect(signedVolume(space) / there).toBeCloseTo(1, 1);
      expect(Math.abs(volumeMm3! - signedVolume(space))).toBeLessThan(0.02 * (there - counted));
      expect(Math.abs(volumeMm3! - signedVolume(mesh) - sharedCavityMm3)).toBeLessThan(0.001);
      expect(sharedMm3).toBe(0);
      expect(measureMesh(flipped(mesh)).sharedCavityMm3).toBeCloseTo(sharedCavityMm3, 6);
      expect(meshQuality(mesh).sharedCavityMm3).toBe(sharedCavityMm3);
    }
    // neither hides the other
    const { sharedMm3, sharedCavityMm3 } = measureMesh(mergeMeshes([halfway, ...[-2, 3].map((x) => flipped(translated(cavity(x), [-60, 0, 0]))), translated(cube, [-60, 0, 0])]));
    expect([sharedMm3 / 4000, sharedCavityMm3 / 500].map((ratio) => Math.round(100 * ratio))).toEqual([100, 100]);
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
      // what is still wrong, taken off, leaves the space inside
      expect(was.overlapMm3).toBe(0);
      expect(is.volumeMm3! - is.overlapMm3).toBeCloseTo(was.volumeMm3!, 3);
      expect([is.sharedMm3, is.sharedCavityMm3]).toEqual([expect.closeTo(was.sharedMm3, 3), 0]);
      expect(meshQuality(wrong)).toMatchObject({ insideOutParts: 1, overlapMm3: is.overlapMm3, sharedMm3: is.sharedMm3 });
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
    for (const [name, mesh] of Object.entries(none)) expect(measureMesh(mesh), name).toMatchObject({ overlapMm3: 0, sharedMm3: 0, sharedCavityMm3: 0 });
  });

  it('is nothing in the surfaces of the demonstration head, which are all solids', () => {
    const head = demonstrationHead();
    expect([...head.keys()]).toEqual(expect.arrayContaining(['skull', 'brain', 'arteries', 'tumor']));
    for (const [key, surface] of head) {
      expect(measureMesh(surface), key).toMatchObject({ overlapMm3: 0, sharedMm3: 0, sharedCavityMm3: 0 });
      expect(checkSolidity(surface), key).toEqual({ solid: true, problem: null });
    }
  });
});
