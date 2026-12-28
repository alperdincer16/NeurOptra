import { describe, expect, it } from 'vitest';
import { changeText, voxelVolumeMl } from './measure';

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
});

describe('what an edit did', () => {
  it('names what was added and what was removed', () => {
    expect(changeText({ added: 1200, removed: 0 }, 0.001)).toBe('1.20 mL added');
    expect(changeText({ added: 0, removed: 450 }, 0.001)).toBe('0.45 mL removed');
    // The same amount lost and gained is a change, not "the volume did not change".
    expect(changeText({ added: 480, removed: 480 }, 0.001)).toBe('0.48 mL added, 0.48 mL removed');
    expect(changeText({ added: 0, removed: 0 }, 0.001)).toBe('nothing changed');
    // Too little for two decimals is not reported as nothing.
    expect(changeText({ added: 3, removed: 0 }, 0.001)).toBe('less than 0.01 mL added');
  });
});
