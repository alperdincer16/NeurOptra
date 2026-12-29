import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Series, Vec3 } from '@/lib/api/types';
import { along, dot, transformPoint } from '@/lib/vec';
import type { Gpu } from './gpu';
import { betweenSlices, gridCenter, gridMiddle, gridOf, parallelAxis, sliceDistance, sliceRange, slideByKey, stepSlices, textureFromWorld, toSlice, Volume, VolumeTexture, type Grid } from './volume';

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

describe('a slider over the slices', () => {
  /**
   * The positions that a browser offers for a range input. It works with the texts of the attributes: the first value
   * is `min`, the last one the highest `min + k * step` that is not above `max`.
   */
  function offered(grid: Grid, direction: Vec3): number[] {
    const { min, max, step } = sliceRange(grid, direction);
    const values: number[] = [];
    for (let k = 0; min + k * step <= max; k++) values.push(min + k * step);
    return values;
  }

  it('offers every acquired slice and nothing between two of them', () => {
    const cases: [Vec3, Vec3, Vec3][] = [
      [[256, 256, 24], [0.9, 0.9, 6], [-115, -115, -43]], // FLAIR
      [[256, 256, 30], [0.9, 0.9, 5], [-114.7, -113.2, -61.35]], // T2
      [[512, 512, 200], [0.488281, 0.488281, 0.625], [-124.7, -125.1, -33.4]], // CT
      [[176, 256, 256], [1, 1, 1], [-88, -128, -128]], // T1
      [[320, 320, 1], [0.6875, 0.6875, 3], [-110, -110, 12]], // one slice only
    ];
    for (const [dims, spacing, origin] of cases) {
      const grid = gridOf(series(dims, spacing, origin));
      for (const [axis, up] of ([[1, 0, 0], [0, 1, 0], [0, 0, 1]] as Vec3[]).entries()) {
        for (const direction of [up, up.map((v) => -v) as Vec3]) {
          const values = offered(grid, direction);
          expect(values, `${dims.join()}, axis ${axis}`).toHaveLength(dims[axis]);
          values.forEach((value, i) => {
            const index = transformPoint(grid.voxelFromWorld, along([0, 0, 0], direction, value))[axis];
            expect(index).toBeCloseTo(direction[axis] > 0 ? i : dims[axis] - 1 - i, 6);
          });
        }
      }
    }
  });

  it('puts the crosshair on the slice it is set to, and leads from there to each of its neighbors', () => {
    const grid = gridOf(series([256, 256, 24], [0.9, 0.9, 6], [-115, -115, -43]));
    const up: Vec3 = [0, 0, 1];
    const { min, step } = sliceRange(grid, up);
    const slice = (p: Vec3) => transformPoint(grid.voxelFromWorld, p)[2];
    // A drag to a place on the track: the values come as texts with a limited number of digits.
    const placed = toSlice(grid, transformPoint(grid.worldFromVoxel, [100.2, 90.7, 3.4]), up, Number((min + 11 * step).toPrecision(6)));
    expect(slice(placed)).toBeCloseTo(11, 9);
    expect(transformPoint(grid.voxelFromWorld, placed).slice(0, 2)).toEqual([expect.closeTo(100.2, 9), expect.closeTo(90.7, 9)]);
    // The arrow keys, all the way up and down again
    let at = transformPoint(grid.worldFromVoxel, [100, 90, 0]);
    for (const [way, last] of [[1, 23], [-1, 0]]) {
      for (let i = 0; i < 23; i++) {
        const before = slice(at);
        at = slideByKey(grid, at, up, way > 0 ? 'ArrowUp' : 'ArrowDown')!;
        expect(slice(at) - before).toBeCloseTo(way, 9);
      }
      expect(slice(at)).toBeCloseTo(last, 9);
    }
    // From between two slices, where a click in another pane has put it, a key press leads to the next one, as with the wheel.
    for (const k of [1.2, 11.02, 11.2, 11.4, 11.5, 11.6, 11.8, 11.98, 21.8]) {
      const start = transformPoint(grid.worldFromVoxel, [100, 90, k]);
      const pressed = (key: string) => slice(slideByKey(grid, start, up, key)!);
      for (const key of ['ArrowUp', 'ArrowRight']) expect(pressed(key), `${key} from ${k}`).toBeCloseTo(Math.ceil(k), 9);
      for (const key of ['ArrowDown', 'ArrowLeft']) expect(pressed(key), `${key} from ${k}`).toBeCloseTo(Math.floor(k), 9);
      expect(pressed('Home'), `from ${k}`).toBeCloseTo(0, 9);
      expect(pressed('End'), `from ${k}`).toBeCloseTo(23, 9);
      expect(slideByKey(grid, start, up, 'z')).toBeNull();
      // Set to a place on the track it goes exactly there, also when that is close.
      for (let to = 0; to < 24; to++) expect(slice(toSlice(grid, start, up, min + to * step)), `from ${k} to ${to}`).toBeCloseTo(to, 9);
    }
  });

  it('leads a crosshair that lies outside of the image, as in the second pane, to the slice that is nearest to it', () => {
    const grid = gridOf(series([256, 256, 24], [0.9, 0.9, 6], [-115, -115, -43]));
    const pressed = (from: number, key: string) => transformPoint(grid.voxelFromWorld, slideByKey(grid, transformPoint(grid.worldFromVoxel, [100, 90, from]), [0, 0, 1], key)!)[2];
    for (const from of [-0.4, -1, -7.3]) {
      expect(pressed(from, 'ArrowUp'), `up from ${from}`).toBeCloseTo(0, 9);
      expect(pressed(from, 'ArrowDown'), `down from ${from}`).toBeCloseTo(0, 9);
      expect(pressed(from, 'Home')).toBeCloseTo(0, 9);
      expect(pressed(from, 'End')).toBeCloseTo(23, 9);
    }
    for (const from of [23.4, 24, 31.7]) {
      expect(pressed(from, 'ArrowDown'), `down from ${from}`).toBeCloseTo(23, 9);
      expect(pressed(from, 'ArrowUp'), `up from ${from}`).toBeCloseTo(23, 9);
      expect(pressed(from, 'Home')).toBeCloseTo(0, 9);
    }
  });

  it('covers the slices of a tilted gantry in a pane that is tilted like them, and the whole image elsewhere', () => {
    const [c, s] = [Math.cos(0.2), Math.sin(0.2)];
    const tilted = gridOf({ ...series([64, 64, 20], [0.5, 0.5, 3]), affine: [[0.5, 0, 0, -16], [0, 0.5 * c, 0, -16], [0, 0.5 * s, 3, -30], [0, 0, 0, 1]] });
    const across: Vec3 = [0, -s, c];
    const values = offered(tilted, across);
    expect(values).toHaveLength(20);
    // The same position for every voxel of a layer
    for (const [i, value] of values.entries()) expect(dot(transformPoint(tilted.worldFromVoxel, [7, 50, i]), across)).toBeCloseTo(value, 6);
    // A straight pane has no acquired slices: the steps are one voxel long and lead from one end of the image to the other.
    const up: Vec3 = [0, 0, 1];
    const { min, max, step } = sliceRange(tilted, up);
    const heights = [0, 63].flatMap((j) => [0, 19].map((k) => transformPoint(tilted.worldFromVoxel, [0, j, k])[2]));
    expect(step).toBeCloseTo(sliceDistance(tilted, up), 9);
    expect(min).toBeLessThanOrEqual(Math.min(...heights));
    expect(max).toBeGreaterThanOrEqual(Math.max(...heights) - 1e-9);
  });
});

describe('a position between two slices', () => {
  const grid = gridOf(series([256, 256, 24], [0.9, 0.9, 6]));
  const at = (k: number) => transformPoint(grid.worldFromVoxel, [100.2, 90.7, k]);

  it('is known where the plane is parallel to the slices', () => {
    for (const direction of [[0, 0, 1], [0, 0, -1]] as Vec3[]) {
      for (const k of [11.002, 11.3, 11.5, 11.998, 0.4, 22.6]) expect(betweenSlices(grid, at(k), direction), `slice ${k}`).toBe(true);
      // On a slice, up to rounding errors
      for (const k of [0, 11, 11.0005, 10.9995, 23]) expect(betweenSlices(grid, at(k), direction), `slice ${k}`).toBe(false);
      // Before the first and after the last slice there is one slice at most, not two.
      for (const k of [-3, -0.5, -0.4, 23.4, 23.5, 40]) expect(betweenSlices(grid, at(k), direction), `slice ${k}`).toBe(false);
    }
    // The other two directions have slices of their own.
    expect(betweenSlices(grid, at(11), [1, 0, 0])).toBe(true);
    expect(betweenSlices(grid, transformPoint(grid.worldFromVoxel, [100, 90.7, 11.5]), [1, 0, 0])).toBe(false);
  });

  it('is not claimed for a tilted plane, which cuts through many slices', () => {
    expect(betweenSlices(grid, at(11.5), [0, Math.sin(0.1), Math.cos(0.1)])).toBe(false);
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
