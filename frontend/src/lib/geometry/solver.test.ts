import { describe, expect, it } from 'vitest';
import type { Vec3 } from './mesh';
import { CholeskySolver, type SparseMatrix } from './sparse';
import { inspect } from './testing/inspect';
import { randomizer } from './testing/shapes';
import { triangulateLoop } from './triangulate';

/** Random weighted graph on points in the plane with a little added on the diagonal */
function randomSystem(size: number, seed: number): { matrix: SparseMatrix; points: Float64Array } {
  const random = randomizer(seed);
  const points = Float64Array.from({ length: 3 * size }, (_, i) => (i % 3 === 2 ? 0 : random()));
  const rows: Map<number, number>[] = Array.from({ length: size }, () => new Map());
  for (let i = 0; i < size; i++) rows[i].set(i, 0.01 + random());
  const reach = 2.2 / Math.sqrt(size);
  for (let i = 0; i < size; i++) {
    for (let j = 0; j < i; j++) {
      if (Math.hypot(points[3 * i] - points[3 * j], points[3 * i + 1] - points[3 * j + 1]) > reach) continue;
      const weight = random();
      rows[i].set(j, -weight).set(i, rows[i].get(i)! + weight);
      rows[j].set(i, -weight).set(j, rows[j].get(j)! + weight);
    }
  }
  const start = new Uint32Array(size + 1);
  rows.forEach((row, i) => (start[i + 1] = start[i] + row.size));
  const entries = rows.flatMap((row) => [...row]);
  return { points, matrix: { start, column: Uint32Array.from(entries, ([j]) => j), value: Float64Array.from(entries, ([, value]) => value) } };
}

describe('CholeskySolver', () => {
  it('solves random systems to nearly full precision', () => {
    for (const [seed, size] of [1, 2, 5, 40, 600].entries()) {
      const { matrix, points } = randomSystem(size, seed + 1);
      const random = randomizer(seed + 100);
      const solution = Float64Array.from({ length: size }, () => 10 * random() - 5);
      const right = new Float64Array(size);
      for (let i = 0; i < size; i++) for (let e = matrix.start[i]; e < matrix.start[i + 1]; e++) right[i] += matrix.value[e] * solution[matrix.column[e]];
      const found = new CholeskySolver(matrix, points).solve(right);
      for (let i = 0; i < size; i++) expect(Math.abs(found[i] - solution[i])).toBeLessThan(1e-9);
    }
  });
});

describe('triangulateLoop', () => {
  const always = (): boolean => true;
  const loopOf = (points: Vec3[]): Float64Array => Float64Array.from(points.flat());
  const mesh = (points: Float64Array, triangles: number[]): Parameters<typeof inspect>[0] => ({ positions: Float32Array.from(points), indices: Uint32Array.from(triangles) });

  it('fills polygons of any form without folds', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const random = randomizer(seed);
      const size = 3 + Math.floor(60 * random());
      // star-shaped with strongly varying radius
      const points = loopOf(Array.from({ length: size }, (_, i) => {
        const angle = (2 * Math.PI * i) / size;
        const radius = 2 + 8 * random();
        return [radius * Math.cos(angle), radius * Math.sin(angle), 0];
      }));
      const triangles = triangulateLoop({ points, normals: new Float64Array(3 * size), allowed: always })!;
      expect(triangles).toHaveLength(3 * (size - 2));
      let area = 0;
      for (let i = 0; i < size; i++) area += (points[3 * i] * points[3 * ((i + 1) % size) + 1] - points[3 * ((i + 1) % size)] * points[3 * i + 1]) / 2;
      const found = inspect(mesh(points, triangles));
      expect(found).toMatchObject({ boundaryEdges: size, crowdedEdges: 0, misorientedEdges: 0, euler: 1 });
      expect(found.area).toBeCloseTo(area, 3); // folds would add area
    }
  });
  it('handles very long loops quickly', () => {
    const size = 5000;
    const points = loopOf(Array.from({ length: size }, (_, i) => {
      const angle = (2 * Math.PI * i) / size;
      return [50 * Math.cos(angle), 40 * Math.sin(angle), 3 * Math.sin(3 * angle)];
    }));
    const started = performance.now();
    const triangles = triangulateLoop({ points, normals: new Float64Array(3 * size), allowed: always })!;
    expect(performance.now() - started).toBeLessThan(3000);
    expect(inspect(mesh(points, triangles))).toMatchObject({ boundaryEdges: size, crowdedEdges: 0, misorientedEdges: 0, euler: 1 });
  });
  it('avoids forbidden edges and reports when that is impossible', () => {
    const square = loopOf([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]]);
    const normals = new Float64Array(12);
    const without = (a: number, b: number) => (i: number, j: number): boolean => !((i === a && j === b) || (i === b && j === a));
    expect(triangulateLoop({ points: square, normals, allowed: without(0, 2) })!.length).toBe(6);
    expect(triangulateLoop({ points: square, normals, allowed: (i, j) => without(0, 2)(i, j) && without(1, 3)(i, j) })).toBeNull();
    expect(triangulateLoop({ points: square.slice(0, 6), normals, allowed: always })).toBeNull();
  });
});
