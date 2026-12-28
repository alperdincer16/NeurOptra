import { describe, expect, it } from 'vitest';
import { signedVolume } from './audit';
import { TriangleTree } from './bvh';
import type { VoxelGrid } from './contract';
import { countSelfIntersections } from './intersections';
import { extractSurface } from './isosurface';
import type { MeshData, Vec3 } from './mesh';
import { mergeMeshes } from './parts';
import { inspect, solidProblems } from './testing/inspect';
import { brainlike, flipped, icosphere, randomizer, translated, tube } from './testing/shapes';
import { maskFromMesh, meshFromMask, windingOnGrid } from './voxel';

const grid = (dims: Vec3, spacing: Vec3 = [1, 1, 1], origin: Vec3 = [0, 0, 0]): VoxelGrid => ({
  dims,
  worldFromVoxel: [0, 1, 2].map((r) => [0, 1, 2, 3].map((c) => (c === 3 ? origin[r] : r === c ? spacing[r] : 0))),
});
const marked = ({ dims: [nx, ny, nz], worldFromVoxel: m }: VoxelGrid, test: (x: number, y: number, z: number) => boolean): Uint8Array =>
  Uint8Array.from({ length: nx * ny * nz }, (_, at) => {
    const voxel = [at % nx, Math.floor(at / nx) % ny, Math.floor(at / nx / ny)];
    const [x, y, z] = m.map((row) => row[0] * voxel[0] + row[1] * voxel[1] + row[2] * voxel[2] + row[3]);
    return test(x, y, z) ? 1 : 0;
  });

describe('extractSurface', () => {
  it('is closed and manifold for any mask, also at the border of the image', () => {
    for (let seed = 1; seed <= 12; seed++) {
      const random = randomizer(seed);
      const dims: Vec3 = [2 + Math.floor(9 * random()), 1 + Math.floor(9 * random()), 1 + Math.floor(9 * random())];
      const share = random();
      const mask = Uint8Array.from({ length: dims[0] * dims[1] * dims[2] }, () => (random() < share ? 1 : 0));
      if (!mask.includes(1)) continue;
      const { points, indices } = extractSurface(mask, dims, () => random());
      expect(solidProblems({ positions: points.finish(), indices })).toEqual([]);
    }
  });
  it('never crosses itself, wherever the vertices lie on their edges', () => {
    const random = randomizer(5);
    const places = [() => 0.5, () => random(), () => Math.round(random())];
    // all ways to mark the corners of a cube, then larger pieces with every kind of neighborhood
    for (const place of places) {
      for (let corners = 1; corners < 256; corners++) {
        const { points, indices } = extractSurface(Uint8Array.from({ length: 8 }, (_, i) => (corners >> i) & 1), [2, 2, 2], place);
        expect(countSelfIntersections(new TriangleTree({ positions: points.finish(), indices })), corners.toString(2)).toBe(0);
      }
      const { points, indices } = extractSurface(Uint8Array.from({ length: 24 ** 3 }, () => (random() < 0.4 ? 1 : 0)), [24, 24, 24], place);
      expect(countSelfIntersections(new TriangleTree({ positions: points.finish(), indices }))).toBe(0);
    }
  });
});

describe('meshFromMask', () => {
  it('surrounds the marked voxels in their place in the world', () => {
    const image = grid([40, 30, 20], [0.8, 1, 2], [-16, -15, -20]);
    const mesh = meshFromMask(marked(image, (x, y, z) => Math.hypot(x, y, z) < 11), image);
    expect(solidProblems(mesh)).toEqual([]);
    expect(signedVolume(mesh) / ((4 / 3) * Math.PI * 1331)).toBeCloseTo(1, 1);
    for (let v = 0; v < mesh.positions.length; v += 3) expect(Math.abs(Math.hypot(...mesh.positions.subarray(v, v + 3)) - 11)).toBeLessThan(1.4);
  });
  it('faces outwards in mirrored images, too', () => {
    const mirrored = grid([20, 20, 20], [-1, 1, 1], [10, -10, -10]);
    const mesh = meshFromMask(marked(mirrored, (x, y, z) => Math.hypot(x - 0.4, y, z) < 7), mirrored);
    expect(solidProblems(mesh)).toEqual([]);
    expect(signedVolume(mesh)).toBeGreaterThan(1300);
  });
  it('keeps structures that are one voxel thin and step diagonally, however long it smooths', () => {
    const image = grid([24, 24, 24]);
    // a vessel whose voxels touch only at their edges
    const vessel = meshFromMask(marked(image, (x, y, z) => x === y && z === 5 && x > 2), image, 60);
    expect(solidProblems(vessel)).toEqual([]);
    expect(inspect(vessel).euler).toBe(2);
    const wall = meshFromMask(marked(image, (x, y, z) => Math.round(z + x / 6) === 12 && x > 1 && y > 1), image, 60);
    expect(solidProblems(wall)).toEqual([]);
    expect(inspect(wall).euler).toBe(2);
    expect(signedVolume(wall)).toBeGreaterThan(200);
  });
  it('returns nothing for an empty mask and explains a wrong one', () => {
    expect(meshFromMask(new Uint8Array(1000), grid([10, 10, 10])).indices).toHaveLength(0);
    expect(() => meshFromMask(new Uint8Array(999), grid([10, 10, 10]))).toThrow('does not belong to this image');
    expect(() => meshFromMask(new Uint8Array(1000), grid([10, 10, 10], [1, 0, 1]))).toThrow('position of the image');
  });
});

describe('maskFromMesh', () => {
  it('marks exactly the voxels whose centers lie inside', () => {
    const image = grid([40, 40, 40], [1, 0.9, 1.1], [-20.3, -18.2, -21.7]);
    const ball = icosphere(15, 40);
    const mask = maskFromMesh(ball, image);
    const [certain, possible] = [marked(image, (x, y, z) => Math.hypot(x, y, z) < 14.98), marked(image, (x, y, z) => Math.hypot(x, y, z) < 15.001)];
    expect(mask.every((inside, i) => (inside ? possible[i] === 1 : certain[i] === 0))).toBe(true);
    const cavity = maskFromMesh(mergeMeshes([ball, flipped(icosphere(8, 20))]), image);
    expect(cavity[20 + 40 * (20 + 40 * 20)]).toBe(0);
  });
  it('is not confused by rows that run through vertices, edges and along faces', () => {
    // all faces and many vertices lie exactly on voxel centers
    const image = grid([12, 12, 12]);
    const block: MeshData = translated(meshFromMask(marked(grid([6, 6, 6]), () => true), grid([6, 6, 6]), 0), [2.5, 2.5, 2.5]);
    const count = maskFromMesh(block, image).reduce((sum, value) => sum + value, 0);
    expect(count).toBeGreaterThanOrEqual(5 ** 3);
    expect(count).toBeLessThanOrEqual(7 ** 3);
  });
  it('returns to nearly the same voxels', () => {
    const image = grid([60, 60, 60], [1, 1, 1], [-30, -30, -30]);
    const mask = maskFromMesh(brainlike(24, 20), image);
    const again = maskFromMesh(meshFromMask(mask, image), image);
    const different = mask.reduce((sum, value, i) => sum + (value === again[i] ? 0 : 1), 0);
    expect(different / mask.reduce((sum, value) => sum + value, 0)).toBeLessThan(0.002);
  });
  it('explains open surfaces', () => {
    expect(() => maskFromMesh(tube(5, 10, 12, 4), grid([10, 10, 10]))).toThrow(/hole/);
  });
});

describe('windingOnGrid', () => {
  it('counts overlapping, separate and inverted parts', () => {
    const parts = mergeMeshes([translated(icosphere(4, 6), [6, 10, 10]), translated(icosphere(4, 6), [10, 10, 10]), flipped(translated(icosphere(2, 4), [16, 10, 10]))]);
    const winding = windingOnGrid(parts.positions, parts.indices, [20, 20, 20]);
    const at = (x: number): number => winding[x + 20 * (10 + 20 * 10)];
    expect([at(0), at(4), at(8), at(12), at(16)]).toEqual([0, 1, 2, 1, -1]);
  });
});
