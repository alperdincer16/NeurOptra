import { afterEach, describe, expect, it } from 'vitest';
import { setVolumeUnit } from '@/lib/format';
import { changeText, surfaceToleranceMm, voxelVolumeMl } from './measure';

describe('the volume of a voxel', () => {
  it('is the product of the spacings on a grid at right angles, however it is turned', () => {
    expect(voxelVolumeMl([[0.5, 0, 0, -90], [0, 0.5, 0, -120], [0, 0, 5, 30], [0, 0, 0, 1]])).toBeCloseTo(0.00125, 12);
    const c = Math.cos(0.3);
    const s = Math.sin(0.3);
    // Left-handed and turned about the left-right axis
    expect(voxelVolumeMl([[-0.9, 0, 0, 0], [0, 0.9 * c, -3 * s, 0], [0, 0.9 * s, 3 * c, 0], [0, 0, 0, 1]])).toBeCloseTo(0.00243, 12);
  });
  it('is smaller than that on a sheared grid, as the server measures it', () => {
    // A gantry tilted by 20 degrees: rows of 0.5 mm lean back, the table moves 2 mm per slice.
    const tilt = (20 * Math.PI) / 180;
    const affine = [[0.5, 0, 0, 0], [0, 0.5 * Math.cos(tilt), 0, 0], [0, -0.5 * Math.sin(tilt), 2, 0], [0, 0, 0, 1]];
    expect(voxelVolumeMl(affine)).toBeCloseTo((0.5 * 0.5 * 2 * Math.cos(tilt)) / 1000, 12);
    expect(voxelVolumeMl(affine)).toBeLessThan((0.5 * 0.5 * 2) / 1000);
  });
  it('is that in the case when the registration of the image changes its size', () => {
    const affine = [[0.5, 0, 0, -90], [0, 0.5, 0, -120], [0, 0, 3, 30], [0, 0, 0, 1]];
    // Turned by 0.2 about the axis of the body and larger by 4 %, 4 % and 2 %
    const [c, s] = [Math.cos(0.2), Math.sin(0.2)];
    const toWorld = [[1.04 * c, -1.04 * s, 0, 5], [1.04 * s, 1.04 * c, 0, -7], [0, 0, 1.02, 2], [0, 0, 0, 1]];
    expect(voxelVolumeMl(affine, toWorld)).toBeCloseTo(0.00075 * 1.04 * 1.04 * 1.02, 12);
    // Turned and moved only, the size stays.
    expect(voxelVolumeMl(affine, [[c, -s, 0, 5], [s, c, 0, -7], [0, 0, 1, 2], [0, 0, 0, 1]])).toBeCloseTo(0.00075, 12);
  });
});

describe('how far a surface may lie from the voxels', () => {
  const grid = (x: number, y: number, z: number) => [[x, 0, 0, -90], [0, y, 0, -120], [0, 0, z, 30], [0, 0, 0, 1]];
  it('is 0.6 of the longest voxel edge in the case', () => {
    expect(surfaceToleranceMm(grid(1, 1, 1))).toBe(0.6);
    expect(surfaceToleranceMm(grid(0.5, 0.5, 3))).toBe(1.8);
    expect(surfaceToleranceMm(grid(0.5, 0.5, 5))).toBe(3);
    // Slices along another axis, turned
    const [c, s] = [Math.cos(0.4), Math.sin(0.4)];
    expect(surfaceToleranceMm([[3 * c, -0.5 * s, 0, 0], [3 * s, 0.5 * c, 0, 0], [0, 0, 0.5, 0], [0, 0, 0, 1]])).toBe(1.8);
    expect(surfaceToleranceMm(grid(0.5, 0.5, 3), [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1.1, 0], [0, 0, 0, 1]])).toBe(2);
  });
  it('is never written smaller than it is', () => {
    expect(surfaceToleranceMm(grid(0.9, 0.9, 1.2))).toBe(0.8); // 0.72 mm
    expect(surfaceToleranceMm(grid(0.4, 0.4, 0.4))).toBe(0.3); // 0.24 mm
  });
});

describe('what an edit did', () => {
  afterEach(() => setVolumeUnit('mL'));

  it('names what was added and what was removed', () => {
    expect(changeText({ added: 1200, removed: 0 }, 0.001)).toBe('1.20 mL added');
    expect(changeText({ added: 0, removed: 450 }, 0.001)).toBe('0.45 mL removed');
    // The same amount lost and gained is a change, not "the volume did not change".
    expect(changeText({ added: 480, removed: 480 }, 0.001)).toBe('0.48 mL added, 0.48 mL removed');
    expect(changeText({ added: 0, removed: 0 }, 0.001)).toBe('nothing changed');
    // Too little for two decimals is not reported as nothing.
    expect(changeText({ added: 3, removed: 0 }, 0.001)).toBe('less than 0.01 mL added');
  });
  it('writes the unit that was chosen for volumes', () => {
    setVolumeUnit('cm³');
    expect(changeText({ added: 1200, removed: 3 }, 0.001)).toBe('1.20 cm³ added, less than 0.01 cm³ removed');
    expect(changeText({ added: 0, removed: 25_400 }, 0.001)).toBe('25.4 cm³ removed');
  });
});
