import { describe, expect, it } from 'vitest';
import { signedVolume } from './audit';
import { TriangleTree } from './bvh';
import { subtractTools } from './cut';
import { thickenSurface } from './extrude';
import { countSelfIntersections } from './intersections';
import { emptyMesh, type MeshData, type Vec3 } from './mesh';
import { mergeMeshes } from './parts';
import { simplifyMesh } from './simplify';
import { inspect, sampledDistance, solidProblems } from './testing/inspect';
import { box, brainlike, flipped, gyroid, icosphere, sheet, soup, torus, translated, tube, withoutFaces } from './testing/shapes';

const snapshot = (mesh: MeshData): MeshData => ({ positions: mesh.positions.slice(), indices: mesh.indices.slice() });

describe('simplifyMesh', () => {
  it('reaches the size, keeps solids solid and reports a true bound of the change', () => {
    // the largest changes allowed are those of an independent simplifier that uses the same error measure
    const shapes: [MeshData, number, number][] = [
      [brainlike(40, 26, 5), 1300, 0.66], [brainlike(40, 26, 6), 6760, 0.19], [gyroid(20, 30), 2500, 1.12], [gyroid(20, 34), 3326, 1.9], [torus(20, 6, 80, 40), 500, 0.92],
    ];
    for (const [mesh, target, largest] of shapes) {
      const before = snapshot(mesh);
      const { mesh: result, errorMm } = simplifyMesh(mesh, { targetTriangles: target });
      expect(mesh).toEqual(before);
      expect(result.indices.length / 3).toBeLessThanOrEqual(target);
      expect(result.indices.length / 3).toBeGreaterThan(0.98 * target);
      expect(solidProblems(result)).toEqual([]);
      expect(countSelfIntersections(new TriangleTree(result))).toBe(0);
      expect(inspect(result).euler).toBe(inspect(mesh).euler);
      expect(errorMm).toBeGreaterThanOrEqual(Math.max(sampledDistance(mesh, result), sampledDistance(result, mesh, 20)) - 1e-6);
      expect(errorMm).toBeLessThan(largest);
      expect(Math.abs(signedVolume(result) / signedVolume(mesh) - 1)).toBeLessThan(0.008);
    }
  });
  it('never exceeds a tolerance', () => {
    const mesh = brainlike(40, 20, 9);
    let last = Infinity;
    for (const toleranceMm of [0.02, 0.1, 0.5]) {
      const { mesh: result, errorMm } = simplifyMesh(mesh, { toleranceMm });
      expect(errorMm).toBeLessThanOrEqual(toleranceMm);
      expect(Math.max(sampledDistance(mesh, result, 8), sampledDistance(result, mesh, 20))).toBeLessThanOrEqual(toleranceMm);
      expect(solidProblems(result)).toEqual([]);
      expect(result.indices.length).toBeLessThan(last);
      last = result.indices.length;
    }
    expect(last / 3).toBeLessThan(8000 / 8);
    // whichever limit is reached first
    expect(simplifyMesh(mesh, { toleranceMm: 0.5, targetTriangles: 6000 }).mesh.indices.length / 3).toBeGreaterThan(5900);
  });
  it('keeps thin walls from passing through each other, even if that takes more triangles', () => {
    for (const thicknessMm of [0.4, 0.25]) {
      const shell = thickenSurface(brainlike(40, 16, 3), { thicknessMm });
      const { mesh: result, errorMm } = simplifyMesh(shell, { targetTriangles: shell.indices.length / 30 });
      expect(solidProblems(result)).toEqual([]);
      expect(countSelfIntersections(new TriangleTree(result))).toBe(0);
      // no more triangles than it takes to stay within a quarter of the thickness everywhere
      expect(result.indices.length).toBeLessThan(simplifyMesh(shell, { toleranceMm: thicknessMm / 4 }).mesh.indices.length);
      expect(errorMm).toBeGreaterThanOrEqual(Math.max(sampledDistance(shell, result), sampledDistance(result, shell, 20)) - 1e-6);
    }
  });
  it('does not pay with the rest of the shape for triangles that parts need where they touch', () => {
    // cubes that share an edge, and a wall half and half: flat faces, so there is nothing to lose
    const cube = box([10, 10, 10], 4);
    for (const [first, second] of [[[0, 0, 0], [10, 10, 0]], [[0, 0, 0], [0, 10, 10]], [[5, 5, 5], [15, 15, 5]], [[0, 0, 0], [10, 5, 0]]] as [Vec3, Vec3][]) {
      const touching = mergeMeshes([translated(cube, first), translated(cube, second)]);
      for (const targetTriangles of [200, 60, 24]) {
        const { mesh: result, errorMm } = simplifyMesh(touching, { targetTriangles });
        expect(errorMm).toBeLessThan(0.01);
        expect(sampledDistance(touching, result)).toBeLessThan(0.01);
        expect(signedVolume(result)).toBeCloseTo(2000, 1);
        expect(result.indices.length).toBeLessThan(touching.indices.length);
      }
    }
    // the spot where two balls touch keeps its triangles, and the balls stay as round as they would be apart
    const ball = icosphere(10, 24);
    const pair = (distance: number) => simplifyMesh(mergeMeshes([ball, translated(ball, [distance, 0, 0])]), { targetTriangles: 80 }).errorMm;
    expect(pair(20)).toBeLessThan(1.05 * pair(100));
  });
  it('does not hide a lost detail far smaller than the new triangles', async () => {
    const { mesh: dented } = await subtractTools(box([200, 200, 20], 1), [{ kind: 'capsule', a: [31, -17, 10], b: [31, -17, 9.5], radius: 0.4 }]);
    const depth = 10 - Math.min(...dented.positions.filter((z, i) => i % 3 === 2 && z > 0));
    const { mesh, errorMm } = simplifyMesh(dented, { targetTriangles: 12 });
    expect(mesh.indices.length / 3).toBe(12);
    // all vertices of the new surface lie on the old one, but the dent is gone
    expect(errorMm).toBeGreaterThanOrEqual(0.99 * depth);
    expect(errorMm).toBeLessThan(1.05 * depth);
    expect(simplifyMesh(dented, { toleranceMm: 0.5 * depth }).errorMm).toBeLessThanOrEqual(0.5 * depth);
  });
  it('needs only twelve triangles for a cube', () => {
    const { mesh, errorMm } = simplifyMesh(box([20, 30, 10], 16), { toleranceMm: 0.01 });
    expect(mesh.indices.length / 3).toBe(12);
    expect(errorMm).toBeLessThan(1e-5);
    expect(signedVolume(mesh)).toBeCloseTo(6000, 1);
  });
  it('keeps the course of rims, and every part', () => {
    const open = tube(8, 50, 60, 40);
    const { mesh: result } = simplifyMesh(open, { toleranceMm: 0.1 });
    expect(inspect(result)).toMatchObject({ misorientedEdges: 0, crowdedEdges: 0, pinchedVertices: 0, unusedVertices: 0, euler: 0 });
    const heights = [...result.positions].filter((_, i) => i % 3 === 2);
    expect(Math.min(...heights)).toBeCloseTo(0, 5);
    expect(Math.max(...heights)).toBeCloseTo(50, 5);
    expect(simplifyMesh(sheet(20, 10, 20, 20), { toleranceMm: 0.01 }).mesh.indices.length / 3).toBe(2); // corners included
    const several = mergeMeshes([icosphere(10, 10), icosphere(1, 6, [20, 0, 0]), flipped(icosphere(3, 6))]);
    const few = simplifyMesh(several, { targetTriangles: 200 }).mesh;
    expect(inspect(few).euler).toBe(6);
    expect(solidProblems(few)).toEqual([]);
  });
  it('copes with broken surfaces', () => {
    const ball = icosphere(10, 12);
    const touching = mergeMeshes([box([10, 10, 10], 6), translated(box([10, 10, 10], 6), [10, 10, 0])]);
    const fin = { positions: Float32Array.of(...ball.positions, 0, 0, 20), indices: Uint32Array.of(...ball.indices, ball.indices[0], ball.indices[1], ball.positions.length / 3) };
    const flat = { positions: ball.positions, indices: Uint32Array.of(...ball.indices, 5, 5, 6, 7, 7, 7) };
    const holes = withoutFaces(ball, (t) => t % 97 < 3);
    for (const mesh of [soup(ball), touching, fin, flat, holes]) {
      const { mesh: result, errorMm } = simplifyMesh(mesh, { targetTriangles: 600 });
      const found = inspect(result);
      expect(found).toMatchObject({ notFinite: 0, degenerateTriangles: 0, duplicateTriangles: 0, unusedVertices: 0 });
      expect(errorMm).toBeGreaterThanOrEqual(sampledDistance(result, mesh, 10) - 1e-6);
    }
    expect(simplifyMesh(emptyMesh(), { targetTriangles: 100 }).mesh.indices).toHaveLength(0);
  });
  it('explains what is missing', () => {
    const ball = icosphere(10, 4);
    expect(() => simplifyMesh(ball, {})).toThrow('Set the number of triangles');
    expect(() => simplifyMesh(ball, { targetTriangles: -5 })).toThrow('number of triangles');
    expect(() => simplifyMesh(ball, { toleranceMm: NaN })).toThrow('deviation');
    expect(simplifyMesh(ball, { targetTriangles: 5000 })).toEqual({ mesh: ball, errorMm: 0 });
  });
});
