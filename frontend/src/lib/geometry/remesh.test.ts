import { describe, expect, it } from 'vitest';
import { signedVolume } from './audit';
import { TriangleTree } from './bvh';
import { countSelfIntersections } from './intersections';
import { emptyMesh, type MeshData } from './mesh';
import { mergeMeshes } from './parts';
import { meshQuality } from './quality';
import { remeshSurface } from './remesh';
import { inspect, sampledDistance, solidProblems } from './testing/inspect';
import { box, brainlike, gyroid, icosphere, sheet, soup, torus, translated, tube, warped, withoutFaces } from './testing/shapes';

const snapshot = (mesh: MeshData): MeshData => ({ positions: mesh.positions.slice(), indices: mesh.indices.slice() });
const lengths = ({ positions: p, indices }: MeshData): number[] =>
  Array.from(indices, (a, c) => {
    const b = indices[c - (c % 3) + ((c + 1) % 3)];
    return Math.hypot(p[3 * a] - p[3 * b], p[3 * a + 1] - p[3 * b + 1], p[3 * a + 2] - p[3 * b + 2]);
  });

describe('remeshSurface', () => {
  it('makes even, well shaped triangles on the same surface', () => {
    const shapes: [MeshData, number, number][] = [[brainlike(40, 18, 5), 2, 0.4], [brainlike(40, 18, 5), 4, 1.2], [torus(20, 6, 40, 20), 1.6, 0.2]];
    for (const [mesh, edgeLengthMm, largest] of shapes) {
      const before = snapshot(mesh);
      const { mesh: result, errorMm } = remeshSurface(mesh, { edgeLengthMm });
      expect(mesh).toEqual(before);
      expect(solidProblems(result)).toEqual([]);
      expect(inspect(result).euler).toBe(inspect(mesh).euler);
      expect(countSelfIntersections(new TriangleTree(result))).toBe(0);
      const all = lengths(result);
      const mean = all.reduce((sum, length) => sum + length, 0) / all.length;
      expect(Math.abs(mean / edgeLengthMm - 1)).toBeLessThan(0.15);
      expect(all.filter((length) => length > 1.5 * edgeLengthMm || length < 0.5 * edgeLengthMm).length / all.length).toBeLessThan(0.03);
      const quality = meshQuality(result);
      expect(quality.minAngleDeg).toBeGreaterThan(18);
      expect(quality.sliverFraction).toBe(0);
      expect(errorMm).toBeGreaterThanOrEqual(Math.max(sampledDistance(mesh, result), sampledDistance(result, mesh)) - 1e-6);
      expect(errorMm).toBeLessThan(largest);
    }
  });
  it('does not lose thin blades, and lets walls cross no more than they did', () => {
    const blade = warped(icosphere(20, 18), (x, y, z) => [x, y, 0.03 * z]);
    const { mesh: result, errorMm } = remeshSurface(blade, { edgeLengthMm: 1.5 });
    expect(solidProblems(result)).toEqual([]);
    expect(errorMm).toBeLessThan(0.6);
    expect(errorMm).toBeGreaterThanOrEqual(Math.max(sampledDistance(blade, result), sampledDistance(result, blade)) - 1e-6);
    // walls that taper to nothing where the ball cuts them
    const maze = gyroid(20, 26);
    const { mesh: walls } = remeshSurface(maze, { edgeLengthMm: 1.5 });
    expect(solidProblems(walls)).toEqual([]);
    expect(inspect(walls).euler).toBe(inspect(maze).euler);
    expect(countSelfIntersections(new TriangleTree(walls))).toBeLessThanOrEqual(countSelfIntersections(new TriangleTree(maze)));
  });
  it('puts back a few thin details that the new triangles cut off', () => {
    // a ball with four thorns that are much thinner than the new edges
    const thorns: [number, number, number][] = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [-0.6, -0.8, 0]];
    const mesh = warped(icosphere(30, 40), (x, y, z) => {
      const reach = Math.max(...thorns.map(([a, b, c]) => Math.max(0, 1 - Math.hypot(x / 30 - a, y / 30 - b, z / 30 - c) / 0.05)));
      return [x * (1 + 0.15 * reach), y * (1 + 0.15 * reach), z * (1 + 0.15 * reach)];
    });
    const { mesh: result, errorMm } = remeshSurface(mesh, { edgeLengthMm: 1.8 });
    expect(solidProblems(result)).toEqual([]);
    expect(countSelfIntersections(new TriangleTree(result))).toBe(0);
    expect(errorMm).toBeLessThan(0.75);
    expect(errorMm).toBeGreaterThanOrEqual(Math.max(sampledDistance(mesh, result), sampledDistance(result, mesh)) - 1e-6);
    const reaches = (m: MeshData): number[] => {
      const p = m.positions;
      return thorns.map(([a, b, c]) => Array.from({ length: p.length / 3 }, (_, v) => p[3 * v] * a + p[3 * v + 1] * b + p[3 * v + 2] * c).reduce((most, x) => Math.max(most, x)));
    };
    reaches(result).forEach((reach, i) => expect(reach).toBeGreaterThan(reaches(mesh)[i] - 0.5));
  });
  it('keeps edges and corners of cut surfaces', () => {
    for (const edgeLengthMm of [0.8, 2.3]) {
      const { mesh, errorMm } = remeshSurface(box([20, 12, 9], 7), { edgeLengthMm });
      expect(solidProblems(mesh)).toEqual([]);
      expect(signedVolume(mesh)).toBeCloseTo(20 * 12 * 9, 1);
      expect(errorMm).toBeLessThan(1e-4);
    }
  });
  it('keeps the course of rims', () => {
    const { mesh: flat } = remeshSurface(sheet(20, 10, 8, 8), { edgeLengthMm: 0.9 });
    expect(inspect(flat)).toMatchObject({ euler: 1, misorientedEdges: 0, crowdedEdges: 0, degenerateTriangles: 0 });
    expect(inspect(flat).area).toBeCloseTo(200, 2);
    const { mesh: open } = remeshSurface(tube(6, 30, 40, 30), { edgeLengthMm: 0.7 });
    expect(inspect(open)).toMatchObject({ euler: 0, misorientedEdges: 0, crowdedEdges: 0, pinchedVertices: 0 });
    const heights = Array.from(open.positions).filter((_, i) => i % 3 === 2);
    expect([Math.min(...heights), Math.max(...heights)].map((z) => Math.round(z * 1e4) / 1e4)).toEqual([0, 30]);
  });
  it('replaces only a selection and stays joined to its surroundings', () => {
    const mesh = brainlike(40, 20, 8);
    const centerX = (m: MeshData, t: number): number => (m.positions[3 * m.indices[3 * t]] + m.positions[3 * m.indices[3 * t + 1]] + m.positions[3 * m.indices[3 * t + 2]]) / 3;
    const faces = Uint32Array.from({ length: 8000 }, (_, t) => t).filter((t) => centerX(mesh, t) > 15);
    const { mesh: result, errorMm } = remeshSurface(mesh, { edgeLengthMm: 0.8, faces });
    expect(solidProblems(result)).toEqual([]);
    expect(errorMm).toBeLessThan(0.3);
    // every other triangle is still there, corner for corner
    const key = (m: MeshData, t: number): string => [0, 1, 2].map((k) => m.positions.subarray(3 * m.indices[3 * t + k], 3 * m.indices[3 * t + k] + 3).join()).sort().join('|');
    const present = new Set(Array.from({ length: result.indices.length / 3 }, (_, t) => key(result, t)));
    const chosen = new Set(faces);
    let kept = 0;
    for (let t = 0; t < 8000; t++) if (!chosen.has(t) && present.has(key(mesh, t))) kept++;
    expect(kept).toBe(8000 - faces.length);
    expect(result.indices.length / 3).toBeGreaterThan(kept + 3 * faces.length);
  });
  it('copes with broken surfaces', () => {
    const ball = icosphere(10, 8);
    const touching = mergeMeshes([box([10, 10, 10], 4), translated(box([10, 10, 10], 4), [10, 10, 0])]);
    const flat = { positions: ball.positions, indices: Uint32Array.of(...ball.indices, 5, 5, 6, 7, 7, 7) };
    for (const mesh of [soup(ball), touching, flat, withoutFaces(ball, (t) => t % 97 < 3)]) {
      const { mesh: result, errorMm } = remeshSurface(mesh, { edgeLengthMm: 1.1, iterations: 3 });
      expect(inspect(result)).toMatchObject({ notFinite: 0, degenerateTriangles: 0, duplicateTriangles: 0, unusedVertices: 0 });
      expect(errorMm).toBeGreaterThanOrEqual(sampledDistance(result, mesh) - 1e-6);
      expect(errorMm).toBeLessThan(0.5);
    }
    expect(remeshSurface(emptyMesh(), { edgeLengthMm: 1 }).mesh.indices).toHaveLength(0);
  });
  it('refuses sizes that a browser cannot handle and names one that works', () => {
    expect(() => remeshSurface(icosphere(80, 10), { edgeLengthMm: 0.05 })).toThrow(/Choose at least 0\.\d\d mm/);
    expect(() => remeshSurface(icosphere(80, 10), { edgeLengthMm: 0 })).toThrow('edge length');
  });
});
