import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Series, Vec3 } from '@/lib/api/types';
import { transformPoint } from '@/lib/vec';
import type { Gpu } from './gpu';
import { gridCenter, gridMiddle, gridOf, parallelAxis, sliceDistance, stepSlices, textureFromWorld, Volume, VolumeTexture, type Grid } from './volume';

const I4 = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
const series = (dims: Vec3, spacing: Vec3, origin: Vec3 = [-100, -90, -70]): Series => ({
  id: 'S', dims, spacing, frames: 1, dtype: 'int16', intensity: { min: 0, max: 1000, p01: 0, p50: 100, p99: 900 },
  affine: [[spacing[0], 0, 0, origin[0]], [0, spacing[1], 0, origin[1]], [0, 0, spacing[2], origin[2]], [0, 0, 0, 1]],
  to_world: I4,
}) as unknown as Series;

/** A graphics context that only records what is uploaded. `limit` is the largest texture it takes. */
function recordingGpu(limit: number, uploads: { width: number; data: Uint16Array }[]): Gpu {
  const gl = new Proxy({ MAX_3D_TEXTURE_SIZE: 0x8073, OUT_OF_MEMORY: 0x0505, NO_ERROR: 0 } as Record<string, unknown>, {
    get(target, key: string) {
      if (key in target) return target[key];
      if (key === 'getParameter') return (parameter: number) => (parameter === 0x8073 ? limit : 0);
      if (key === 'getError') return () => 0;
      if (key === 'texSubImage3D') return (...args: unknown[]) => uploads.push({ width: args[5] as number, data: (args[10] as Uint16Array).slice() });
      if (key === 'pixelStorei') return () => undefined;
      return key;
    },
  });
  const renderer = { initTexture() {}, properties: { get: () => ({ __webglTexture: {} }) }, state: { bindTexture() {}, unbindTexture() {} } };
  return { gl, renderer } as unknown as Gpu;
}

describe('where a view starts', () => {
  it('is the center of a voxel, also when a dimension is even', () => {
    for (const dims of [[256, 256, 24], [176, 256, 256], [197, 233, 189]] as Vec3[]) {
      const grid = gridOf(series(dims, [0.9, 0.9, 6]));
      const voxel = transformPoint(grid.voxelFromWorld, gridCenter(grid));
      voxel.forEach((v, axis) => {
        expect(Math.abs(v - Math.round(v))).toBeLessThan(1e-9);
        // One of the two middle voxels, or the middle one.
        expect(Math.abs(Math.round(v) - (dims[axis] - 1) / 2)).toBeLessThanOrEqual(0.5);
      });
    }
  });
});

describe('steps from slice to slice', () => {
  const straight = gridOf(series([256, 256, 24], [0.9, 0.9, 6]));
  const index = (grid: Grid, p: Vec3) => transformPoint(grid.voxelFromWorld, p);
  const at = (grid: Grid, voxel: Vec3) => transformPoint(grid.worldFromVoxel, voxel);

  it('knows which layers of voxels a plane is parallel to', () => {
    expect(parallelAxis(straight, [1, 0, 0])).toBe(0);
    expect(parallelAxis(straight, [0, -1, 0])).toBe(1);
    expect(parallelAxis(straight, [0, 0, 1])).toBe(2);
    // Rounding errors of a registration do not count; a tilt that leaves the layer by a millimeter across the head does.
    expect(parallelAxis(straight, [0, Math.sin(1e-6), Math.cos(1e-6)])).toBe(2);
    expect(parallelAxis(straight, [0, Math.sin(0.004), Math.cos(0.004)])).toBe(-1);
    expect(parallelAxis(straight, [Math.SQRT1_2, 0, Math.SQRT1_2])).toBe(-1);
  });

  it('arrives on voxel centers and passes none', () => {
    const up: Vec3 = [0, 0, 1];
    const from = (k: number, slices: number) => index(straight, stepSlices(straight, at(straight, [100.2, 90.7, k]), up, slices));
    // On a slice: to its neighbors.
    expect(from(11, 1)[2]).toBeCloseTo(12, 9);
    expect(from(11, -3)[2]).toBeCloseTo(8, 9);
    // Between two slices: to the next one in the direction of the step.
    for (const k of [11.02, 11.5, 11.98]) {
      expect(from(k, 1)[2]).toBeCloseTo(12, 9);
      expect(from(k, -1)[2]).toBeCloseTo(11, 9);
      expect(from(k, 2)[2]).toBeCloseTo(13, 9);
    }
    // As good as on a slice: rounding errors do not make a step that shows nothing new.
    expect(from(11.0004, -1)[2]).toBeCloseTo(10, 9);
    expect(from(10.9996, 1)[2]).toBeCloseTo(12, 9);
    // No step: the nearest slice, for a control that lets go of the position anywhere.
    expect(from(11.3, 0)[2]).toBeCloseTo(11, 9);
    expect(from(11.7, 0)[2]).toBeCloseTo(12, 9);
    // Only the position across the slices changes.
    expect(from(11.3, 4)[0]).toBeCloseTo(100.2, 9);
    expect(from(11.3, 4)[1]).toBeCloseTo(90.7, 9);
    expect(sliceDistance(straight, up)).toBeCloseTo(6, 12);
  });

  it('counts along the direction of the step, however the voxels are numbered', () => {
    const down: Vec3 = [0, 0, -1];
    // Against the numbering: one slice along the direction is one number less.
    expect(index(straight, stepSlices(straight, at(straight, [5, 5, 11.3]), down, 1))[2]).toBeCloseTo(11, 9);
    expect(index(straight, stepSlices(straight, at(straight, [5, 5, 11.3]), down, -1))[2]).toBeCloseTo(12, 9);
  });

  it('follows the slices of a tilted gantry in a pane that is tilted like them', () => {
    // The slices lean back by 0.2 rad and follow each other every 3 mm along the table.
    const [c, s] = [Math.cos(0.2), Math.sin(0.2)];
    const tilted = gridOf({ ...series([64, 64, 20], [0.5, 0.5, 3]), affine: [[0.5, 0, 0, -16], [0, 0.5 * c, 0, -16], [0, 0.5 * s, 3, -30], [0, 0, 0, 1]] });
    const across: Vec3 = [0, -s, c];
    expect(parallelAxis(tilted, across)).toBe(2);
    expect(sliceDistance(tilted, across)).toBeCloseTo(3 * c, 9);
    expect(index(tilted, stepSlices(tilted, at(tilted, [10, 20, 7.4]), across, 1))[2]).toBeCloseTo(8, 9);
    // A straight axial pane cuts through these slices: its steps are free.
    expect(parallelAxis(tilted, [0, 0, 1])).toBe(-1);
    const start: Vec3 = [1, 2, 3.3];
    const moved = stepSlices(tilted, start, [0, 0, 1], 2);
    expect(moved[2] - start[2]).toBeCloseTo(2 * sliceDistance(tilted, [0, 0, 1]), 9);
    expect(stepSlices(tilted, start, [0, 0, 1], 0)).toEqual(start);
  });

  it('keeps the middle of the image apart from where a view starts', () => {
    // 24 slices: the middle lies between slice 11 and 12, and the pane is fitted around it.
    expect(index(straight, gridMiddle(straight))).toEqual([127.5, 127.5, 11.5].map((v) => expect.closeTo(v, 9)));
    expect(index(straight, gridCenter(straight))).toEqual([127, 127, 11].map((v) => expect.closeTo(v, 9)));
  });
});

describe('texture of a volume', () => {
  /** A ramp along x: every voxel holds its own index, so a shift of the picture shows as a wrong value. */
  function ramp(nx: number, limit: number) {
    const uploads: { width: number; data: Uint16Array }[] = [];
    const data = new Int16Array(nx * 4);
    for (let i = 0; i < data.length; i++) data[i] = i % nx;
    const volume = new Volume(series([nx, 2, 2], [0.5, 0.5, 0.5]), 0, data);
    const texture = new VolumeTexture(recordingGpu(limit, uploads), volume);
    const { width } = uploads[0];
    const texels = Array.from({ length: width }, (_, i) => THREE.DataUtils.fromHalfFloat(uploads[0].data[i]));
    /** What a linear filter returns at a texture coordinate; texel i has its center at (i + 0.5) / width. */
    const sample = (t: number) => {
      const u = Math.min(width - 1, Math.max(0, t * width - 0.5));
      const i = Math.min(width - 2, Math.floor(u));
      return texels[i] * (1 - (u - i)) + texels[i + 1] * (u - i);
    };
    const shownAt = (voxel: number) => sample(new THREE.Vector3(...transformPoint(volume.grid.worldFromVoxel, [voxel, 0, 0])).applyMatrix4(texture.fromWorld).x);
    return { volume, texture, width, shownAt };
  }

  it('shows every voxel at its own place when it holds all of them', () => {
    const { texture, shownAt, volume } = ramp(64, 256);
    expect(texture.reduction).toBe(1);
    for (const voxel of [0, 10, 31.5, 63]) expect(shownAt(voxel)).toBeCloseTo(voxel, 2);
    expect(texture.fromWorld.elements).toEqual(textureFromWorld(volume.grid));
    expect(texture.low.toArray()).toEqual([0, 0, 0]);
    expect(texture.high.toArray()).toEqual([1, 1, 1]);
  });

  it('shows every voxel at its own place when the graphics card only takes a reduced texture', () => {
    // Width, largest texture, expected reduction: an even split, one that does not divide, and one voxel more than fits.
    for (const [nx, limit, reduction] of [[512, 256, 2], [512, 200, 3], [500, 256, 2], [513, 256, 3]]) {
      const { texture, width, shownAt } = ramp(nx, limit);
      expect(texture.reduction).toBe(reduction);
      expect(width).toBe(Math.ceil(nx / reduction));
      // Between the first and the last voxel that the texture holds, the ramp must read as the voxel index.
      const last = (width - 1) * reduction;
      for (const voxel of [0, 10, 299.5, 300, last]) expect(Math.abs(shownAt(voxel) - voxel), `voxel ${voxel} of ${nx} at 1/${reduction}`).toBeLessThan(0.01);
    }
  });

  it('knows which part of a reduced texture is the image', () => {
    for (const [nx, limit] of [[512, 256], [513, 256], [500, 200]]) {
      const { texture, volume } = ramp(nx, limit);
      const at = (voxel: Vec3) => new THREE.Vector3(...transformPoint(volume.grid.worldFromVoxel, voxel)).applyMatrix4(texture.fromWorld);
      // The outer faces of the first and the last voxel, as for masks, outlines and the value read-out.
      const low = at([-0.5, -0.5, -0.5]);
      const high = at([nx - 0.5, 1.5, 1.5]);
      expect(texture.low.distanceTo(low)).toBeLessThan(1e-9);
      expect(texture.high.distanceTo(high)).toBeLessThan(1e-9);
    }
  });
});
