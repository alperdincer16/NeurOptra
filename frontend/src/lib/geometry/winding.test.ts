import { describe, expect, it } from 'vitest';
import { TriangleTree } from './bvh';
import { windingNumber } from './intersections';
import type { MeshData, Vec3 } from './mesh';
import { mergeMeshes } from './parts';
import { bruteDistance } from './testing/inspect';
import { box, brainlike, flipped, icosphere, randomizer, torus, translated } from './testing/shapes';
import { meshFromMask } from './voxel';
import { Rows, windingOnGrid } from './winding';

describe('windingOnGrid', () => {
  it('counts overlapping, separate and inverted parts', () => {
    const parts = mergeMeshes([translated(icosphere(4, 6), [6, 10, 10]), translated(icosphere(4, 6), [10, 10, 10]), flipped(translated(icosphere(2, 4), [16, 10, 10]))]);
    const winding = windingOnGrid(parts.positions, parts.indices, [20, 20, 20]);
    const at = (x: number): number => winding[x + 20 * (10 + 20 * 10)];
    expect([at(0), at(4), at(8), at(12), at(16)]).toEqual([0, 1, 2, 1, -1]);
  });
});

describe('Rows', () => {
  it('agrees with a search tree, also on rows through corners, along edges and along faces', () => {
    const random = randomizer(8);
    // steps between voxels, with all corners on a grid
    const steps = meshFromMask(Uint8Array.from({ length: 512 }, () => (random() < 0.5 ? 1 : 0)), { dims: [8, 8, 8], worldFromVoxel: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] }, 0);
    const ball = icosphere(6, 8);
    const shapes: MeshData[] = [
      brainlike(20, 14), torus(10, 3, 40, 20), steps, box([4, 6, 8], 3),
      mergeMeshes([ball, translated(ball, [4, 1, 0]), flipped(translated(ball, [30, 0, 0])), flipped(icosphere(2, 4))]),
    ];
    const seen = new Set<number>();
    let agreed = 0;
    for (const mesh of shapes) {
      const [rows, tree] = [new Rows(mesh), new TriangleTree(mesh)];
      const { positions: p } = mesh;
      const any = (axis: number): number => p[3 * Math.floor((random() * p.length) / 3) + axis];
      for (let i = 0; i < 1000; i++) {
        // where some corners lie, or near it
        const point = [0, 1, 2].map((axis) => Math.fround(any(axis) + (random() < 0.5 ? 0 : 3 * random() - 1.5))) as Vec3;
        const winding = windingNumber(tree, ...point);
        // on the surface itself both neighboring values are right
        if (rows.windingAt(...point) !== winding) expect(bruteDistance(mesh, point)).toBeLessThan(1e-5);
        else agreed++;
        seen.add(winding);
      }
    }
    expect(agreed).toBeGreaterThan(4500);
    expect([...seen].sort()).toEqual([-1, 0, 1, 2]);
  });
  it('finds points within a surface, also in one that is inside out, and none in its cavities', () => {
    const hollow = mergeMeshes([box([20, 20, 20]), flipped(box([10, 10, 10]))]);
    for (const mesh of [hollow, flipped(hollow)]) {
      const rows = new Rows(mesh);
      const found = [0, 0.25, 0.49, 0.51, 0.75].map((share) => rows.within(0.3, 0.2, share));
      expect(found).toEqual([-10, -7.5, -5.1, 5.1, 7.5].map((x) => expect.closeTo(x, 9)));
      expect(rows.within(8, 0.2, 0.5)).toBeCloseTo(0, 9);
      expect(rows.within(12, 0.2, 0.5)).toBeNull();
    }
  });
  it('finds nothing in an empty or a flat surface', () => {
    const square: MeshData = { positions: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0), indices: Uint32Array.of(0, 1, 2, 0, 2, 1) };
    expect(new Rows(square).windingAt(0.2, 0.2, 0)).toBe(0);
    expect(new Rows({ positions: new Float32Array(0), indices: new Uint32Array(0) }).windingAt(0, 0, 0)).toBe(0);
  });
});
