import { describe, expect, it } from 'vitest';
import { DistanceBound, surfaceChange } from './change';
import { subtractTools } from './cut';
import { emptyMesh, type MeshData } from './mesh';
import { mergeMeshes } from './parts';
import { sampledDistance } from './testing/inspect';
import { box, brainlike, flipped, gyroid, icosphere, sheet, soup, torus, translated, tube, warped, withoutFaces } from './testing/shapes';

describe('surfaceChange', () => {
  it('is an upper bound for every pair of surfaces, close to what dense sampling finds', () => {
    const pairs: [MeshData, MeshData, number][] = [
      [brainlike(40, 24, 3), brainlike(40, 7, 3), 1.15],
      [icosphere(30, 20), icosphere(30, 4), 1.05],
      [flipped(icosphere(30, 12)), icosphere(30, 4), 1.05],
      [torus(20, 6, 60, 30), torus(20, 6, 13, 7), 1.1],
      [gyroid(20, 24), translated(gyroid(20, 24), [0.3, -0.2, 0.1]), 1.15],
      [sheet(30, 30, 12, 12), warped(sheet(30, 30, 9, 9), (x, y) => [x, y, Math.sin(x / 4) * Math.cos(y / 5)]), 1.1],
      [withoutFaces(icosphere(20, 12), (t) => t % 200 < 40), icosphere(20, 12), 1.2],
      [soup(tube(5, 40, 30, 20)), tube(5.4, 41, 17, 3, true), 1.1],
    ];
    for (const [a, b, tightness] of pairs) {
      for (const [from, to] of [[a, b], [b, a]]) {
        const bound = new DistanceBound(to).of(from);
        const sampled = sampledDistance(from, to, 10);
        expect(bound).toBeGreaterThanOrEqual(sampled - 1e-6);
        expect(bound).toBeLessThan(tightness * sampled + 1e-3);
      }
    }
  });
  it('knows exact distances', () => {
    // from the corner of the larger cube to the corner of the smaller one
    expect(surfaceChange(box([10, 10, 10], 3), box([12, 12, 12], 5))).toBeCloseTo(Math.sqrt(3), 5);
    expect(surfaceChange(sheet(10, 10, 4, 4), translated(sheet(10, 10, 7, 3), [0, 0, 0.25]))).toBeCloseTo(0.25, 5);
    const half = withoutFaces(box([10, 10, 10], 1), (t) => t < 2); // without its bottom
    expect(surfaceChange(box([10, 10, 10], 1), half)).toBeCloseTo(5, 1);
  });
  it('finds a dent far smaller than the triangles around it, on either side', async () => {
    const plate = box([200, 200, 20], 1);
    const { mesh: dented } = await subtractTools(plate, [{ kind: 'capsule', a: [31, -17, 10], b: [31, -17, 10], radius: 0.5 }]);
    const depth = 10 - Math.min(...dented.positions.filter((z, i) => i % 3 === 2 && z > 0));
    for (const [from, to] of [[plate, dented], [dented, plate]]) expect(new DistanceBound(to).of(from)).toBeCloseTo(depth, 3);
  });
  it('is zero for the same shape in other triangles', () => {
    expect(surfaceChange(box([10, 10, 10], 4), box([10, 10, 10], 7))).toBeLessThan(1e-5);
    const mesh = brainlike(40, 12);
    expect(surfaceChange(mesh, flipped(mesh))).toBeLessThan(1e-5);
    expect(surfaceChange(mesh, soup(mesh))).toBeLessThan(1e-5);
  });
  it('counts parts that are missing', () => {
    const ball = icosphere(5, 6);
    expect(surfaceChange(mergeMeshes([ball, translated(ball, [40, 0, 0])]), ball)).toBeCloseTo(40, 1);
    expect(surfaceChange(emptyMesh(), emptyMesh())).toBe(0);
    expect(surfaceChange(ball, emptyMesh())).toBe(Infinity);
  });
});
