import { describe, expect, it } from 'vitest';
import { closedForm, signedVolume } from './audit';
import { findComponents } from './connectivity';
import { createGeometryEngine } from './engine';
import { emptyMesh, type MeshData } from './mesh';
import { mergeMeshes } from './parts';
import { joinSeams } from './seams';
import { inspect, solidProblems } from './testing/inspect';
import { box, brainlike, flipped, icosphere, sheet, soup, translated, tube, warped, withoutFaces } from './testing/shapes';

const parts = (mesh: MeshData): number => findComponents(mesh.indices, mesh.positions.length / 3).count;
const cut = (mesh: MeshData, isUpper: (z: number) => boolean): MeshData =>
  mergeMeshes([true, false].map((upper) => withoutFaces(mesh, (t) => isUpper(mesh.positions[3 * mesh.indices[3 * t] + 2]) !== upper)));

describe('joinSeams', () => {
  it('joins loose triangles and patches along their common edges', () => {
    const ball = icosphere(10, 6);
    for (const parted of [soup(ball), cut(ball, (z) => z >= 0)]) {
      const before = { positions: parted.positions.slice(), indices: parted.indices.slice() };
      const joined = joinSeams(parted);
      expect(solidProblems(joined)).toEqual([]);
      expect(joined.positions).toHaveLength(ball.positions.length);
      // every triangle is still where it was
      const corners = (mesh: MeshData): number[] => Array.from(mesh.indices).flatMap((v) => [...mesh.positions.subarray(3 * v, 3 * v + 3)]);
      expect(corners(joined)).toEqual(corners(parted));
      expect(parted).toEqual(before);
    }
  });
  it('returns the surface itself when there is nothing to join', () => {
    for (const mesh of [icosphere(10, 4), tube(3, 10, 12, 4), emptyMesh(), mergeMeshes([sheet(10, 10, 3, 3), translated(sheet(10, 10, 3, 3), [10.01, 0, 0])])]) {
      expect(joinSeams(mesh)).toBe(mesh);
    }
  });
  it('keeps apart what only touches', () => {
    const cube = box([8, 8, 8], 2);
    // solids that share a face, an edge or a corner, given as loose triangles
    for (const offset of [[8, 0, 0], [8, 8, 0], [8, 8, 8]] as const) {
      const joined = joinSeams(soup(mergeMeshes([cube, translated(cube, [...offset])])));
      expect(solidProblems(joined)).toEqual([]);
      expect(parts(joined)).toBe(2);
    }
    // halves that face opposite ways have no common inside
    const ball = icosphere(10, 4);
    const [upper, lower] = [true, false].map((above) => withoutFaces(ball, (t) => ball.positions[3 * ball.indices[3 * t] + 2] >= 0 !== above));
    expect(joinSeams(mergeMeshes([upper, flipped(lower)])).positions).toHaveLength(upper.positions.length + lower.positions.length);
  });
  it('continues a surface smoothly where a third one is attached to it', () => {
    const [left, right] = [translated(sheet(10, 10, 4, 4), [-5, 0, 0]), translated(sheet(10, 10, 4, 4), [5, 0, 0])];
    const membrane = warped(right, (x, y) => [0, y, x]);
    const joined = joinSeams(mergeMeshes([left, membrane, right]));
    expect(parts(joined)).toBe(2);
    expect(inspect(joined)).toMatchObject({ crowdedEdges: 0, misorientedEdges: 0 });
    // the two flat halves share the five points of the seam now
    expect(joined.positions).toHaveLength(3 * (3 * 25 - 5));
  });
});

describe('operations on surfaces whose triangles do not share their points', () => {
  it('do the same as on connected ones', async () => {
    const engine = createGeometryEngine();
    const whole = brainlike(20, 10);
    const faces = Uint32Array.from({ length: 300 }, (_, i) => i);
    const operations: Record<string, (mesh: MeshData) => Promise<MeshData>> = {
      smooth: (mesh) => engine.smooth(mesh, { method: 'taubin', iterations: 10, strength: 1 }),
      'smooth a region': (mesh) => engine.smooth(mesh, { method: 'laplacian', iterations: 5, strength: 1, faces }),
      simplify: async (mesh) => (await engine.simplify(mesh, { targetTriangles: 800 })).mesh,
      remesh: async (mesh) => (await engine.remesh(mesh, { edgeLengthMm: 2 })).mesh,
      'remesh a region': async (mesh) => (await engine.remesh(mesh, { edgeLengthMm: 1, faces })).mesh,
      midpoint: (mesh) => engine.subdivide(mesh, { method: 'midpoint' }),
      loop: (mesh) => engine.subdivide(mesh, { method: 'loop', faces }),
      extrude: (mesh) => engine.extrude(mesh, { faces, distanceMm: 1 }),
      thicken: (mesh) => engine.thicken(mesh, { thicknessMm: 0.5 }),
      fillHoles: async (mesh) => (await engine.fillHoles(mesh)).mesh,
      repair: async (mesh) => (await engine.repair(mesh)).mesh,
      makeWatertight: async (mesh) => (await engine.makeWatertight(mesh, { voxelMm: 1.5 })).mesh,
      boolean: (mesh) => engine.boolean(mesh, icosphere(6, 4, [20, 0, 0]), 'subtract'),
    };
    for (const [name, run] of Object.entries(operations)) {
      const expected = await run(whole);
      const result = closedForm(await run(soup(whole)))!;
      expect(solidProblems(result), name).toEqual([]);
      expect(signedVolume(result) / signedVolume(expected), name).toBeCloseTo(1, 2);
      expect(result.indices.length / expected.indices.length, name).toBeCloseTo(1, 1);
    }
  });
});
