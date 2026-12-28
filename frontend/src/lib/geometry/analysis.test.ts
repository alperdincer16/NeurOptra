import { describe, expect, it } from 'vitest';
import { surfaceClearance } from './clearance';
import { booleanMeshes, subtractTools } from './cut';
import { surfaceDeviation } from './deviation';
import { emptyMesh, type MeshData, type Vec3 } from './mesh';
import { mergeMeshes } from './parts';
import { pathClearance, pathInside } from './path';
import { meshQuality } from './quality';
import { bruteDistance, inspect, sampledDistance } from './testing/inspect';
import { box, brainlike, flipped, icosphere, randomizer, sheet, soup, torus, translated, tube, warped, withoutFaces } from './testing/shapes';
import { weldExact } from './weld';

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

  it('counts parts that are inside out, but no cavities', () => {
    const ball = icosphere(10, 8);
    const far = icosphere(4, 6, [30, 0, 0]);
    const cavity = flipped(icosphere(5, 6));
    const turned = (...parts: MeshData[]): number => meshQuality(mergeMeshes(parts)).insideOutParts;
    expect([turned(ball, far), turned(ball, flipped(far)), turned(flipped(ball)), turned(flipped(ball), flipped(far))]).toEqual([0, 1, 1, 2]);
    expect([turned(ball, cavity), turned(flipped(mergeMeshes([ball, cavity]))), turned(ball, cavity, icosphere(2, 4))]).toEqual([0, 2, 0]);
    // in a cavity, and around another cavity
    expect([turned(ball, cavity, flipped(icosphere(2, 4))), turned(ball, cavity, flipped(icosphere(3, 5)), icosphere(1, 3))]).toEqual([1, 2]);
    // joined with their neighbors in one point
    const chain = [0, 1, 2].map((i) => box([10, 10, 10], 1, [10 * i, 10 * i, 10 * i]));
    expect(meshQuality(weldExact(mergeMeshes([chain[0], flipped(chain[1]), chain[2]])))).toMatchObject({ components: 1, insideOutParts: 1 });
    expect(meshQuality(weldExact(flipped(mergeMeshes(chain)))).insideOutParts).toBe(3);
    // corners that are not shared, and a head that ends at the neck
    expect(turned(soup(flipped(ball)))).toBe(1);
    expect(turned(flipped(withoutFaces(ball, (t) => t < 40)))).toBe(1);
    // flat pieces have no inside, whatever the rounding makes of their volume
    const flat = mergeMeshes([sheet(7, 5, 6, 4), flipped(sheet(7, 5, 6, 4))]);
    for (const angle of [0.1, 0.7, 1.9]) {
      const tilted = warped(flat, (x, y) => [x * Math.cos(angle) + 40, y + x * Math.sin(angle) / 3, x * Math.sin(angle) - y / 7]);
      expect([turned(ball, weldExact(tilted)), turned(ball, weldExact(flipped(tilted)))]).toEqual([0, 0]);
    }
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
    expect(inwards.maxMm).toBeCloseTo(outwards.maxMm, 2);
  });
  it('is zero for the same surface, whatever its triangles', () => {
    const mesh = brainlike(30, 12);
    const fine = box([10, 10, 10], 9);
    for (const [a, b] of [[mesh, mesh], [mesh, soup(mesh)], [box([10, 10, 10], 2), fine], [fine, box([10, 10, 10], 1)]]) {
      const { maxMm, meanMm, p95Mm } = surfaceDeviation(a, b);
      expect(Math.max(maxMm, meanMm, p95Mm)).toBeLessThan(2e-6);
    }
  });
  it('sees what was cut away, and the inside of the large triangles that close the cut', async () => {
    const cube = box([10, 10, 10], 1);
    const lower = await booleanMeshes(cube, box([20, 20, 20], 1, [0, 0, 10]), 'subtract');
    for (const [a, b] of [[lower, cube], [cube, lower]]) {
      const { maxMm, meanMm, p95Mm } = surfaceDeviation(a, b);
      // the top lies half an edge length above the cut, and so do bottom and sides from its middle
      expect(maxMm).toBeCloseTo(5, 3);
      // whole to half: 100 mm2 at 5 mm, 200 mm2 at 2.5 mm on average, 300 mm2 at 0; half to whole:
      // the cut is 5/3 mm from the sides on average, the other 300 mm2 are part of the cube
      expect(meanMm).toBeCloseTo((1000 / 600 + (100 * 5) / 3 / 400) / 2, 2);
      expect(p95Mm).toBeCloseTo(5, 3);
    }
    // all vertices of the lower half lie on the cube
    expect(Math.max(...surfaceDeviation(lower, cube).perVertex.map(Math.abs))).toBeLessThan(1e-6);
  });
  it('finds a dent far smaller than the triangles around it, on either side', async () => {
    const plate = box([200, 200, 20], 1);
    const { mesh: dented } = await subtractTools(plate, [{ kind: 'capsule', a: [31, -17, 10], b: [31, -17, 10], radius: 0.5 }]);
    const depth = 10 - Math.min(...dented.positions.filter((z, i) => i % 3 === 2 && z > 0));
    expect(depth).toBeCloseTo(0.5, 1);
    for (const [a, b] of [[plate, dented], [dented, plate]]) {
      const { maxMm, meanMm, p95Mm } = surfaceDeviation(a, b);
      expect(maxMm).toBeCloseTo(depth, 3);
      expect(meanMm).toBeLessThan(1e-4);
      expect(p95Mm).toBeLessThan(1e-6);
    }
  });
  it('never reports less than the largest distance, and little more', () => {
    const still = brainlike(30, 14);
    const random = randomizer(6);
    const moved = { positions: still.positions.map((x) => x + 0.6 * (random() - 0.5)), indices: still.indices };
    for (const [a, b] of [[still, moved], [still, brainlike(30, 5)], [withoutFaces(still, (t) => t < 300), still]]) {
      const { maxMm } = surfaceDeviation(a, b);
      const sampled = Math.max(sampledDistance(a, b, 30), sampledDistance(b, a, 30));
      expect(maxMm).toBeGreaterThanOrEqual(sampled - 1e-6);
      expect(maxMm).toBeLessThan(1.1 * sampled);
      expect(maxMm).toBeCloseTo(surfaceDeviation(b, a).maxMm, 1);
      expect(maxMm).toBeGreaterThanOrEqual(Math.max(...surfaceDeviation(a, b).perVertex.map(Math.abs)) - 1e-6);
    }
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
    // plates 10 mm wide; a tenth of the upper one is ten times finer and raised by 1 mm
    const flat = sheet(10, 10, 5, 5);
    const parts = (width: number): MeshData => mergeMeshes([translated(sheet(width, 10, 20, 200), [width / 2 - 5, 0, 1]), translated(sheet(10 - width, 10, 9, 10), [width / 2, 0, 0])]);
    const tenth = surfaceDeviation(parts(1), flat);
    expect(tenth.maxMm).toBeCloseTo(1, 5);
    // back from the flat plate: 1 mm from the raised strip or less, the way to the lower one
    expect(tenth.meanMm).toBeCloseTo((0.1 + 0.1 * 0.5) / 2, 3);
    expect(tenth.p95Mm).toBeCloseTo(1, 1);
    expect(surfaceDeviation(parts(0.4), flat).p95Mm).toBeLessThan(1e-6);
  });
  it('explains empty input', () => {
    expect(() => surfaceDeviation(icosphere(1, 1), emptyMesh())).toThrow('The reference is empty.');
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
