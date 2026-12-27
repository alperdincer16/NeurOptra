import { describe, expect, it } from 'vitest';
import { NearestPoint, TriangleTree, visitBox, visitOverlaps, visitSegment } from './bvh';
import { emptyMesh, type Vec3 } from './mesh';
import { countSelfIntersections, windingNumber } from './intersections';
import { mergeMeshes } from './parts';
import { bruteDistance } from './testing/inspect';
import { box, brainlike, flipped, icosphere, randomizer, soup, torus, translated } from './testing/shapes';

describe('TriangleTree', () => {
  it('finds the nearest point like an exhaustive search', () => {
    const random = randomizer(5);
    for (const mesh of [icosphere(10, 9), torus(10, 3, 24, 12), brainlike(12, 12), box([8, 3, 20]), soup(icosphere(6, 4))]) {
      const tree = new TriangleTree(mesh);
      const nearest = new NearestPoint();
      let hint = -1;
      for (let i = 0; i < 300; i++) {
        const p = [30 * random() - 15, 30 * random() - 15, 30 * random() - 15];
        tree.nearest(p[0], p[1], p[2], nearest, Infinity, i % 2 ? hint : -1);
        hint = nearest.triangle;
        const distance = Math.sqrt(nearest.squaredDistance);
        expect(distance).toBeCloseTo(bruteDistance(mesh, p), 5);
        expect(Math.hypot(p[0] - nearest.x, p[1] - nearest.y, p[2] - nearest.z)).toBeCloseTo(distance, 6);
      }
    }
  });
  it('respects the search radius and empty meshes', () => {
    const tree = new TriangleTree(icosphere(10, 5));
    expect(tree.nearest(0, 0, 0, new NearestPoint(), 5).triangle).toBe(-1);
    expect(tree.nearest(0, 0, 9, new NearestPoint(), 5).triangle).toBeGreaterThanOrEqual(0);
    const empty = new TriangleTree(emptyMesh());
    expect(empty.nearest(0, 0, 0, new NearestPoint()).triangle).toBe(-1);
    visitBox(empty, -1, -1, -1, 1, 1, 1, () => { throw new Error('nothing to visit'); });
    visitOverlaps(empty, tree, () => { throw new Error('nothing to visit'); });
  });
  it('visits every triangle that a box, a segment or another tree touches', () => {
    const random = randomizer(8);
    for (const mesh of [brainlike(10, 10), icosphere(10, 1), torus(10, 2, 30, 8)]) {
      const tree = new TriangleTree(mesh);
      const n = mesh.indices.length / 3;
      const range = (t: number, axis: number): [number, number] => {
        const values = [0, 1, 2].map((k) => tree.corners[9 * t + 3 * k + axis]);
        return [Math.min(...values), Math.max(...values)];
      };
      for (let round = 0; round < 20; round++) {
        const low = [0, 1, 2].map(() => 20 * random() - 12);
        const high = low.map((x) => x + 6 * random());
        const seen = new Uint8Array(n);
        visitBox(tree, low[0], low[1], low[2], high[0], high[1], high[2], (i) => { seen[i]++; });
        for (let t = 0; t < n; t++) {
          expect(seen[t]).toBeLessThanOrEqual(1);
          if ([0, 1, 2].every((axis) => range(t, axis)[0] <= high[axis] && range(t, axis)[1] >= low[axis])) expect(seen[t]).toBe(1);
        }
        // a segment to a random point of a triangle must visit that triangle
        const t = Math.floor(n * random());
        const [u, v] = [random() / 2, random() / 2];
        const target = [0, 1, 2].map((axis) => {
          const [a, b, c] = [0, 3, 6].map((k) => tree.corners[9 * t + k + axis]);
          return a + u * (b - a) + v * (c - a);
        });
        let found = false;
        visitSegment(tree, low[0], low[1], low[2], 2 * target[0] - low[0], 2 * target[1] - low[1], 2 * target[2] - low[2], (i) => { found ||= i === t; });
        expect(found).toBe(true);
      }
      const pairs = new Set<number>();
      visitOverlaps(tree, tree, (i, j) => {
        expect(i).not.toBe(j);
        const key = Math.min(i, j) * n + Math.max(i, j);
        expect(pairs.has(key)).toBe(false);
        pairs.add(key);
      });
      for (let i = 0; i < Math.min(n, 120); i++) {
        for (let j = i + 1; j < n; j++) {
          const overlap = [0, 1, 2].every((axis) => range(i, axis)[0] <= range(j, axis)[1] && range(i, axis)[1] >= range(j, axis)[0]);
          if (overlap) expect(pairs.has(i * n + j)).toBe(true);
        }
      }
    }
  });
});

describe('windingNumber', () => {
  it('counts the solids around a point', () => {
    const ball = icosphere(10, 8);
    const random = randomizer(2);
    const cavity = flipped(icosphere(4, 6));
    const cases: [ReturnType<typeof icosphere>, (p: Vec3) => number | null][] = [
      [ball, (p) => sideOf(p, [0, 0, 0], 10)],
      [flipped(ball), (p) => negate(sideOf(p, [0, 0, 0], 10))],
      [mergeMeshes([ball, cavity]), (p) => add(sideOf(p, [0, 0, 0], 10), negate(sideOf(p, [0, 0, 0], 4)))],
      [mergeMeshes([ball, translated(ball, [8, 0, 0])]), (p) => add(sideOf(p, [0, 0, 0], 10), sideOf(p, [8, 0, 0], 10))],
    ];
    for (const [mesh, expected] of cases) {
      const tree = new TriangleTree(mesh);
      for (let i = 0; i < 200; i++) {
        const p: Vec3 = [30 * random() - 11, 24 * random() - 12, 24 * random() - 12];
        const value = expected(p);
        if (value !== null) expect(windingNumber(tree, ...p)).toBe(value);
      }
    }
  });
  it('is not confused by rays through edges and corners', () => {
    const cube = box([2, 2, 2], 4);
    const tree = new TriangleTree(cube);
    for (const x of [-0.5, 0, 0.5]) for (const y of [-0.5, 0, 0.5]) for (const z of [-0.5, 0, 0.5]) expect(windingNumber(tree, x, y, z)).toBe(1);
    for (const x of [-1.5, 1.5]) for (const y of [-0.5, 0, 0.5]) expect(windingNumber(tree, x, y, 0)).toBe(0);
  });
});

describe('countSelfIntersections', () => {
  it('finds none on clean surfaces, whatever their curvature', () => {
    for (const mesh of [icosphere(10, 10), torus(10, 3, 40, 20), brainlike(20, 30), box([2, 2, 2], 6)]) {
      expect(countSelfIntersections(new TriangleTree(mesh))).toBe(0);
      expect(countSelfIntersections(new TriangleTree(soup(mesh)))).toBe(0);
    }
  });
  it('finds exactly the pairs along the cut of two spheres', () => {
    const mesh = mergeMeshes([icosphere(10, 6), translated(icosphere(10, 5), [7.3, 0.4, 0.2])]);
    const pairs: [number, number][] = [];
    const count = countSelfIntersections(new TriangleTree(mesh), (a, b) => pairs.push([a, b]));
    expect(count).toBe(pairs.length);
    expect(count).toBeGreaterThan(30);
    const first = 20 * 6 * 6;
    for (const [a, b] of pairs) expect(a < first).toBe(b >= first);
    // every triangle with corners on both sides of the other sphere must be part of a pair
    const involved = new Set(pairs.flat());
    for (let t = 0; t < mesh.indices.length / 3; t++) {
      const center = t < first ? [7.3, 0.4, 0.2] : [0, 0, 0];
      const radii = [0, 1, 2].map((k) => {
        const v = 3 * mesh.indices[3 * t + k];
        return Math.hypot(mesh.positions[v] - center[0], mesh.positions[v + 1] - center[1], mesh.positions[v + 2] - center[2]);
      });
      if (Math.min(...radii) < 9.7 && Math.max(...radii) > 10) expect(involved.has(t)).toBe(true);
    }
  });
});

/** 1 inside the sphere, 0 outside, null too close to the faceted surface to tell */
const sideOf = (p: Vec3, center: Vec3, radius: number): number | null => {
  const distance = Math.hypot(p[0] - center[0], p[1] - center[1], p[2] - center[2]);
  return distance > radius ? 0 : distance < 0.95 * radius ? 1 : null;
};
const negate = (value: number | null): number | null => (value === null ? null : value === 0 ? 0 : -value);
const add = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);
