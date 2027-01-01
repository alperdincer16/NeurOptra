import { describe, expect, it } from 'vitest';
import { BufferAttribute, BufferGeometry } from 'three';
import { closedForm, isClosed, requireClosed, signedVolume } from './audit';
import { findBoundaryLoops } from './loops';
import { measureMesh, surfaceArea } from './measure';
import { emptyMesh, type MeshData } from './mesh';
import { computeNormals, normalsOf } from './normals';
import { compactMesh, mergeMeshes, subsetMesh } from './parts';
import { box, brainlike, flipped, icosphere, randomizer, sheet, soup, torus, tube, withoutFaces } from './testing/shapes';
import { topologyOf } from './topology';
import { mergeCloseVertices, mergeEqualVertices, weldExact } from './weld';

describe('measuring', () => {
  it('matches the formulas of known solids', () => {
    const expectClose = (value: number, exact: number, share: number): void => expect(Math.abs(value / exact - 1)).toBeLessThan(share);
    const cube = measureMesh(box([2, 3, 4], 5, [100, -200, 300]));
    expect(cube.areaMm2).toBeCloseTo(52, 3);
    expect(cube.volumeMm3).toBeCloseTo(24, 3);
    const ball = measureMesh(icosphere(50, 60));
    expectClose(ball.areaMm2, 4 * Math.PI * 2500, 5e-4);
    expectClose(ball.volumeMm3!, (4 / 3) * Math.PI * 125000, 5e-4);
    const ring = measureMesh(torus(20, 5, 300, 100));
    expectClose(ring.areaMm2, 4 * Math.PI ** 2 * 100, 1e-3);
    expectClose(ring.volumeMm3!, 2 * Math.PI ** 2 * 20 * 25, 2e-3);
  });
  it('subtracts cavities, ignores direction and knows no volume of open surfaces', () => {
    const ball = icosphere(10, 10);
    const hollow = mergeMeshes([ball, flipped(icosphere(5, 10))]);
    expect(measureMesh(hollow).volumeMm3!).toBeCloseTo((signedVolume(ball) * 7) / 8, 1);
    expect(measureMesh(flipped(ball)).volumeMm3).toBeCloseTo(signedVolume(ball), 3);
    expect(measureMesh(soup(ball)).volumeMm3).toBeCloseTo(signedVolume(ball), 3);
    expect(measureMesh(tube(5, 10, 20, 4)).volumeMm3).toBeNull();
    expect(measureMesh(emptyMesh())).toEqual({ areaMm2: 0, volumeMm3: 0, overlapMm3: 0, sharedMm3: 0, sharedCavityMm3: 0, insideOut: false });
  });
  it('tells what keeps a surface from being closed', () => {
    expect(isClosed(box([1, 1, 1]))).toBe(true);
    expect(closedForm(soup(box([1, 1, 1])))!.positions).toHaveLength(24);
    expect(() => requireClosed(tube(5, 10, 20, 4), 'The vessel')).toThrow(/^The vessel has 2 holes/);
  });
});

describe('welding', () => {
  it('merges equal corners only', () => {
    const ball = brainlike(20, 8);
    const joined = weldExact(soup(ball));
    expect(joined.positions).toHaveLength(ball.positions.length);
    expect(surfaceArea(joined)).toBeCloseTo(surfaceArea(ball), 3);
    expect(mergeEqualVertices(Float32Array.of(0, 1, 2, -0, 1, 2, 0, 1, 2.0000002)).remap).toEqual(Uint32Array.of(0, 0, 1));
  });
  it('moves no point farther than the tolerance', () => {
    const random = randomizer(5);
    const positions = Float32Array.from({ length: 9000 }, () => 10 * random());
    for (const tolerance of [0.01, 0.2, 0.7]) {
      const { remap, count } = mergeCloseVertices(positions, tolerance);
      const first = new Int32Array(count).fill(-1);
      remap.forEach((to, v) => {
        if (first[to] < 0) first[to] = v;
        const w = first[to];
        expect(Math.hypot(...[0, 1, 2].map((k) => positions[3 * v + k] - positions[3 * w + k]))).toBeLessThanOrEqual(tolerance * 1.000001);
      });
    }
  });
  it('compacts and selects parts', () => {
    const cube = box([1, 1, 1]);
    const partial = compactMesh(cube.positions, cube.indices.slice(0, 6));
    expect(partial.positions).toHaveLength(12);
    const flags = Uint8Array.from({ length: 12 }, (_, t) => (t < 2 ? 1 : 0));
    expect(subsetMesh(cube, flags, 1)).toEqual(partial);
    expect(subsetMesh(cube, flags, 0).indices).toHaveLength(30);
    expect(subsetMesh(cube, new Uint8Array(12), 1)).toEqual(emptyMesh());
  });
});

describe('findBoundaryLoops', () => {
  it('follows the rims along the surface', () => {
    const { loops, openChains } = findBoundaryLoops(topologyOf(tube(5, 10, 24, 6)));
    expect(loops.map((loop) => loop.length)).toEqual([24, 24]);
    expect(openChains).toHaveLength(0);
    expect(findBoundaryLoops(topologyOf(icosphere(3, 4))).loops).toHaveLength(0);
    expect(findBoundaryLoops(topologyOf(sheet(4, 4, 5, 3))).loops.map((loop) => loop.length)).toEqual([16]);
    const [hole] = findBoundaryLoops(topologyOf(withoutFaces(icosphere(3, 4), (t) => t === 7))).loops;
    expect(hole).toHaveLength(3);
  });
});

describe('normals', () => {
  const byThree = (mesh: MeshData): ArrayLike<number> => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
    geometry.setIndex(new BufferAttribute(mesh.indices, 1));
    geometry.computeVertexNormals();
    return geometry.getAttribute('normal').array;
  };
  it('equal those of the renderer', () => {
    const mesh = brainlike(40, 14);
    const expected = byThree(mesh);
    computeNormals(mesh.positions, mesh.indices).forEach((value, i) => expect(Math.abs(value - expected[i])).toBeLessThan(1e-5));
    expect(normalsOf(mesh)).toBe(normalsOf(mesh));
  });
  it('stay finite on collapsed triangles', () => {
    const normals = computeNormals(Float32Array.of(0, 0, 0, 0, 0, 0, 1, 1, 1), Uint32Array.of(0, 1, 2, 0, 0, 2));
    expect([...normals]).toEqual(new Array(9).fill(0));
  });
});
