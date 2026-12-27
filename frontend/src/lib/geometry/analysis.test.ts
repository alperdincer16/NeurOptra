import { describe, expect, it } from 'vitest';
import { surfaceClearance } from './clearance';
import { surfaceDeviation } from './deviation';
import { emptyMesh, type MeshData, type Vec3 } from './mesh';
import { mergeMeshes } from './parts';
import { pathClearance, pathInside } from './path';
import { meshQuality } from './quality';
import { bruteDistance, inspect } from './testing/inspect';
import { box, brainlike, flipped, icosphere, randomizer, sheet, soup, torus, translated, tube, withoutFaces } from './testing/shapes';

describe('meshQuality', () => {
  it('describes clean solids', () => {
    expect(meshQuality(icosphere(10, 10), true)).toMatchObject({
      vertices: 1002, triangles: 2000, components: 1, boundaryEdges: 0, boundaryLoops: 0, nonManifoldEdges: 0,
      nonManifoldVertices: 0, misorientedEdges: 0, degenerateTriangles: 0, duplicateVertices: 0, genus: 0,
      watertight: true, manifold: true, selfIntersections: 0, sliverFraction: 0,
    });
    expect(meshQuality(torus(10, 3, 24, 12)).genus).toBe(1);
    expect(meshQuality(mergeMeshes([torus(10, 3, 24, 12), icosphere(1, 2), torus(4, 1, 12, 8)]))).toMatchObject({ components: 3, genus: 2 });
    const cube = meshQuality(box([2, 2, 2]));
    expect(cube.areaMm2).toBeCloseTo(24, 6);
    expect(cube.volumeMm3).toBeCloseTo(8, 6);
    expect(cube.minAngleDeg).toBeCloseTo(45, 5);
    expect(cube.edgeLengthMm.min).toBeCloseTo(2, 6);
    expect(cube.edgeLengthMm.max).toBeCloseTo(Math.SQRT2 * 2, 6);
    expect(cube.edgeLengthMm.mean).toBeCloseTo((12 * 2 + 6 * Math.SQRT2 * 2) / 18, 6);
  });

  it('counts every kind of defect', () => {
    const open = tube(5, 20, 16, 4);
    expect(meshQuality(open)).toMatchObject({ boundaryEdges: 32, boundaryLoops: 2, watertight: false, manifold: true, genus: null, volumeMm3: null });
    // two cubes sharing an edge, and two sharing a corner
    const cube = box([1, 1, 1]);
    const weld = (offset: Vec3): MeshData => {
      const both = mergeMeshes([cube, translated(cube, offset)]);
      const { positions } = both;
      const first = (v: number): number => {
        for (let u = 0; u < v; u++) if ([0, 1, 2].every((k) => positions[3 * u + k] === positions[3 * v + k])) return u;
        return v;
      };
      return { positions, indices: both.indices.map(first) };
    };
    expect(meshQuality(weld([1, 1, 0]))).toMatchObject({ nonManifoldEdges: 1, nonManifoldVertices: 0, manifold: false, watertight: true, genus: null, volumeMm3: expect.closeTo(2, 9) as number });
    expect(meshQuality(weld([1, 1, 1]))).toMatchObject({ nonManifoldEdges: 0, nonManifoldVertices: 1, manifold: false, watertight: true, genus: null });
    const ball = icosphere(5, 3);
    const indices = ball.indices.slice();
    [indices[1], indices[2]] = [indices[2], indices[1]];
    expect(meshQuality({ positions: ball.positions, indices })).toMatchObject({ misorientedEdges: 3, watertight: true, genus: null, volumeMm3: null });
    const damaged = { positions: ball.positions, indices: Uint32Array.of(...ball.indices, 4, 4, 9, 7, 7, 7) };
    expect(meshQuality(damaged)).toMatchObject({ degenerateTriangles: 2, boundaryEdges: 0, minAngleDeg: 0 });
    expect(meshQuality(soup(ball))).toMatchObject({ duplicateVertices: 540 - 92, components: 180, boundaryEdges: 540 });
    expect(meshQuality(mergeMeshes([ball, translated(ball, [3, 0, 0])]), true).selfIntersections).toBeGreaterThan(10);
  });

  it('agrees with an independent inspection of irregular meshes', () => {
    for (const mesh of [brainlike(20, 12), withoutFaces(brainlike(20, 12), (t) => t % 97 < 3), sheet(5, 9, 7, 3)]) {
      const quality = meshQuality(mesh);
      const other = inspect(mesh);
      expect(quality.boundaryEdges).toBe(other.boundaryEdges);
      expect(quality.areaMm2).toBeCloseTo(other.area, 3);
    }
  });

  it('copes with nothing', () => {
    expect(meshQuality(emptyMesh(), true)).toMatchObject({ triangles: 0, components: 0, watertight: false, genus: null, areaMm2: 0, minAngleDeg: 0, sliverFraction: 0 });
  });
});

describe('surfaceDeviation', () => {
  it('is signed and exact between spheres', () => {
    const inner = icosphere(10, 24);
    const outer = icosphere(10.5, 24);
    const outwards = surfaceDeviation(outer, inner);
    expect(outwards.maxMm).toBeCloseTo(0.5, 1);
    expect(outwards.meanMm).toBeCloseTo(0.5, 1);
    expect(Math.min(...outwards.perVertex)).toBeGreaterThan(0.49);
    const inwards = surfaceDeviation(inner, outer);
    expect(Math.max(...inwards.perVertex)).toBeLessThan(-0.45);
    const same = surfaceDeviation(inner, inner);
    expect(same).toMatchObject({ maxMm: 0, meanMm: 0, p95Mm: 0 });
  });
  it('has the right sign around sharp edges and corners and matches an exhaustive search', () => {
    const random = randomizer(9);
    const cube = box([10, 6, 2], 2);
    for (const reference of [cube, soup(cube)]) {
      const positions = Float32Array.from({ length: 900 }, () => 16 * random() - 8);
      const points: MeshData = { positions, indices: Uint32Array.from({ length: 300 }, (_, i) => i) };
      const { perVertex } = surfaceDeviation(points, reference);
      for (let v = 0; v < 300; v++) {
        const p = [...positions.subarray(3 * v, 3 * v + 3)];
        const inside = Math.abs(p[0]) < 5 && Math.abs(p[1]) < 3 && Math.abs(p[2]) < 1;
        expect(perVertex[v]).toBeCloseTo((inside ? -1 : 1) * bruteDistance(reference, p), 4);
      }
    }
  });
  it('weights the statistics by area, not by the number of vertices', () => {
    // a sheet whose left tenth is ten times finer and 1 mm away from the reference
    const fine = translated(sheet(1, 10, 20, 200), [0.5, 0, 1]);
    const coarse = translated(sheet(9, 10, 9, 10), [5.5, 0, 0]);
    const reference = sheet(40, 40, 1, 1);
    const result = surfaceDeviation(mergeMeshes([fine, coarse]), reference);
    expect(result.meanMm).toBeCloseTo(0.1, 5);
    expect(result.maxMm).toBeCloseTo(1, 5);
    expect(result.p95Mm).toBeCloseTo(1, 5);
    const less = surfaceDeviation(mergeMeshes([translated(sheet(0.4, 10, 20, 200), [0.2, 0, 1]), coarse]), reference);
    expect(less.p95Mm).toBeLessThan(1e-9);
  });
  it('explains empty input', () => {
    expect(() => surfaceDeviation(icosphere(1, 1), emptyMesh())).toThrow('The reference has no surface.');
  });
});

describe('surfaceClearance', () => {
  it('measures the gap between solids', () => {
    const result = surfaceClearance(icosphere(10, 12), icosphere(5, 8, [20, 0, 0]));
    expect(result.distanceMm).toBeGreaterThanOrEqual(5);
    expect(result.distanceMm).toBeLessThan(5.1);
    expect(Math.hypot(...result.pointA.map((x, k) => x - result.pointB[k]))).toBeCloseTo(result.distanceMm, 9);
    expect(Math.hypot(...result.pointA)).toBeGreaterThan(9.7);
    expect(Math.hypot(result.pointB[0] - 20, result.pointB[1], result.pointB[2])).toBeGreaterThan(4.7);
  });
  it('finds edge-to-edge distances that no vertex shows', () => {
    const a: MeshData = { positions: Float32Array.of(-5, 0, 0, 5, 0, 0, 0, 0, -9), indices: Uint32Array.of(0, 1, 2) };
    const b: MeshData = { positions: Float32Array.of(0, -5, 0.5, 0, 5, 0.5, 0, 0, 9), indices: Uint32Array.of(0, 1, 2) };
    const result = surfaceClearance(a, b);
    expect(result.distanceMm).toBeCloseTo(0.5, 6);
    expect(result.pointA[0]).toBeCloseTo(0, 6);
    expect(result.pointB[2]).toBeCloseTo(0.5, 6);
  });
  it('is zero at an intersection and reports a point of it', () => {
    const [a, b] = [icosphere(10, 9), icosphere(6, 7, [12, 1, 0.5])];
    const result = surfaceClearance(a, b);
    expect(result.distanceMm).toBe(0);
    expect(bruteDistance(a, result.pointA)).toBeLessThan(1e-5);
    expect(bruteDistance(b, result.pointB)).toBeLessThan(1e-5);
  });
  it('measures to the enclosing surface from inside', () => {
    const result = surfaceClearance(icosphere(2, 6, [5, 0, 0]), icosphere(10, 20));
    expect(result.distanceMm).toBeGreaterThan(2.8);
    expect(result.distanceMm).toBeLessThan(3.05);
  });
  it('equals an exhaustive search between random triangles', () => {
    const random = randomizer(4);
    for (let round = 0; round < 40; round++) {
      const pieces = (n: number, dx: number): MeshData => ({
        positions: Float32Array.from({ length: 9 * n }, (_, i) => 4 * random() + (i % 3 === 0 ? dx : 0)),
        indices: Uint32Array.from({ length: 3 * n }, (_, i) => i),
      });
      const [a, b] = [pieces(9, 0), pieces(7, 5)];
      const { distanceMm } = surfaceClearance(a, b);
      // sampling the triangles densely can only find larger or equal distances
      let sampled = Infinity;
      for (let t = 0; t < 9; t++) {
        for (let i = 0; i <= 12; i++) {
          for (let j = 0; j <= 12 - i; j++) {
            const p = [0, 1, 2].map((k) => ((12 - i - j) * a.positions[9 * t + k] + i * a.positions[9 * t + 3 + k] + j * a.positions[9 * t + 6 + k]) / 12);
            sampled = Math.min(sampled, bruteDistance(b, p));
          }
        }
      }
      expect(distanceMm).toBeLessThanOrEqual(sampled + 1e-6);
      expect(distanceMm).toBeGreaterThan(sampled - 0.25);
    }
  });
});

describe('paths', () => {
  const ball = icosphere(10, 20);
  it('reports the first crossing', () => {
    const result = pathClearance([[-30, 0.1, 0.2], [0, 0.1, 0.2], [30, 0.1, 0.2]], ball);
    expect(result.distanceMm).toBe(0);
    expect(result.alongMm).toBeGreaterThan(19.9);
    expect(result.alongMm).toBeLessThan(20.1);
    expect(result.pointA[0]).toBeCloseTo(-30 + result.alongMm, 6);
  });
  it('measures a passing trajectory between its points', () => {
    const result = pathClearance([[-40, 0, 14], [40, 0, 14]], ball);
    expect(result.distanceMm).toBeGreaterThanOrEqual(4);
    expect(result.distanceMm).toBeLessThan(4.05);
    expect(result.alongMm).toBeCloseTo(40, 0);
    const inside = pathClearance([[0, 0, 0], [0, 0, 5]], ball);
    expect(inside.distanceMm).toBeCloseTo(5, 1);
    expect(inside.alongMm).toBeCloseTo(5, 6);
    expect(pathClearance([[0, 0, 12]], ball)).toMatchObject({ alongMm: 0, pointA: [0, 0, 12] });
  });
  it('agrees with dense sampling on random polylines', () => {
    const random = randomizer(21);
    const mesh = torus(12, 3, 30, 14);
    for (let round = 0; round < 25; round++) {
      const path = Array.from({ length: 4 }, () => [40 * random() - 20, 40 * random() - 20, 30 * random() - 15] as Vec3);
      const result = pathClearance(path, mesh);
      let sampled = Infinity;
      for (let i = 1; i < path.length; i++) {
        for (let k = 0; k <= 60; k++) sampled = Math.min(sampled, bruteDistance(mesh, path[i].map((x, axis) => path[i - 1][axis] + (k / 60) * (x - path[i - 1][axis]))));
      }
      expect(result.distanceMm).toBeLessThanOrEqual(sampled + 1e-5);
      expect(result.distanceMm).toBeGreaterThan(sampled - 0.4);
      expect(bruteDistance(mesh, result.pointB)).toBeLessThan(1e-5);
    }
  });
  it('lists the stretches inside', () => {
    const hollow = mergeMeshes([ball, flipped(icosphere(5, 12))]);
    const stretches = pathInside([[-30, 0.1, 0.2], [3, 0.1, 0.2], [30, 0.1, 0.2]], hollow);
    expect(stretches.map((s) => [s.fromMm, s.toMm].map(Math.round))).toEqual([[20, 25], [35, 40]]);
    expect(pathInside([[-1, 0, 0], [0, 1, 0], [1, 1, 1]], ball)).toHaveLength(1);
    expect(pathInside([[-1, 0, 0], [0, 1, 0]], ball)[0]).toMatchObject({ fromMm: 0, toMm: Math.SQRT2 });
    expect(pathInside([[20, 0, 0], [20, 5, 0]], ball)).toEqual([]);
    expect(pathInside([[0, 0, 0]], ball)).toEqual([]);
  });
  it('is exact through edges, corners and along faces of a box', () => {
    const cube = box([2, 2, 2], 2);
    expect(pathInside([[-5, 0, 0], [5, 0, 0]], cube)).toEqual([{ fromMm: 4, toMm: 6 }]);
    const [diagonal] = pathInside([[-3, -3, -3], [3, 3, 3]], cube);
    expect(diagonal.fromMm).toBeCloseTo(2 * Math.sqrt(3), 5);
    expect(diagonal.toMm).toBeCloseTo(4 * Math.sqrt(3), 5);
    expect(pathInside([[-5, 3, 0], [5, 3, 0]], cube)).toEqual([]);
    const overlapping = mergeMeshes([cube, translated(cube, [1, 0, 0])]);
    expect(pathInside([[-5, 0.1, 0.2], [5, 0.1, 0.2]], overlapping)).toEqual([{ fromMm: 4, toMm: 7 }]);
  });
  it('explains surfaces without an inside', () => {
    expect(() => pathInside([[0, 0, 0], [1, 1, 1]], tube(5, 10, 12, 3))).toThrow('has 2 holes. Use Repair > Fill holes first.');
    expect(() => pathClearance([], ball)).toThrow('The path has no points.');
  });
});
