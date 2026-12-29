import { describe, expect, it } from 'vitest';
import type { Series, Vec3 } from '@/lib/api/types';
import type { VolumeRendering } from './scene-renderer';
import { transferTexture, veilAlong, type TransferKey } from './transfer';
import { Volume } from './volume';

/** A CT of 60 mm around the middle with a plate from y = -10 to y = 10 */
const [SIZE, MM] = [60, 1];
const edge = -(SIZE - 1) / 2;
const series = { id: 'ct', dims: [SIZE, SIZE, SIZE], spacing: [MM, MM, MM], affine: [[MM, 0, 0, edge], [0, MM, 0, edge], [0, 0, MM, edge], [0, 0, 0, 1]], to_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]], frames: 1, intensity: { min: -1000, max: 1000, p01: -1000, p50: 0, p99: 900 }, window: { center: 40, width: 400 } } as unknown as Series;
const plate = (value: number) => new Volume(series, 0, Int16Array.from({ length: SIZE ** 3 }, (_, i) => (Math.abs((Math.floor(i / SIZE) % SIZE) + edge) < 10 ? value : -1000)));
function drawn(value: number, density: number, preset: Exclude<TransferKey, 'auto'> = 'ct-bone', clips: VolumeRendering['clips'] = []): VolumeRendering {
  const { texture, lower, upper, mip } = transferTexture(preset, series);
  return { image: { volume: plate(value) } as VolumeRendering['image'], transfer: texture, lower, upper, mip, density, clips };
}
const toBack: Vec3 = [0, -1, 0];

describe('what the images drawn in the scene hide', () => {
  it('is what the thickness and the density of the tissue say', () => {
    // 450 HU has an opacity of 0.35 per millimeter in the preset for bone.
    for (const density of [0.05, 0.1, 0.4]) {
      const { passing } = veilAlong(drawn(450, density), [0, 100, 0], toBack);
      expect(passing).toBeCloseTo(0.65 ** (20 * density), 1);
    }
    expect(veilAlong(drawn(450, 1.6), [0, 100, 0], toBack).passing).toBeLessThan(0.02);
    expect(veilAlong(drawn(40, 1.6), [0, 100, 0], toBack)).toEqual({ passing: 1, half: null }); // no bone
  });

  it('counts only what lies in front of the point, and names the depth where half of the view is covered', () => {
    const bone = drawn(450, 0.1); // half of it is covered after 16 mm of the 20
    expect(veilAlong(bone, [0, 100, 0], toBack, 89).passing).toBe(1);
    expect(veilAlong(bone, [0, 100, 0], toBack, 100).passing).toBeCloseTo(0.65, 1);
    const { half } = veilAlong(bone, [0, 100, 0], toBack);
    expect(half).toBeGreaterThan(104);
    expect(half).toBeLessThan(108);
    expect(veilAlong(bone, [0, 100, 0], toBack, 100).half).toBeNull();
  });

  it('is nothing beside the images, behind the eye, or where a clip plane has cut them away', () => {
    expect(veilAlong(drawn(450, 1.6), [40, 100, 0], toBack).passing).toBe(1);
    expect(veilAlong(drawn(450, 1.6), [0, -20, 0], toBack).passing).toBe(1);
    expect(veilAlong(drawn(450, 1.6), [0, 100, 0], [1, 0, 0]).passing).toBe(1);
    expect(veilAlong(drawn(450, 1.6, 'ct-bone', [{ normal: [0, -1, 0], constant: -11 }]), [0, 100, 0], toBack).passing).toBe(1);
    expect(veilAlong(drawn(450, 1.6, 'ct-bone', [{ normal: [0, 0, 1], constant: -5 }]), [0, 100, 0], toBack).passing).toBe(1);
  });

  it('is the brightest value on the way for the maximum intensity', () => {
    // The window from -160 to 240 HU: 140 HU is three quarters of the way up.
    expect(veilAlong(drawn(140, 1.6, 'mip'), [0, 100, 0], toBack).passing).toBeCloseTo(0.25, 1);
  });
});
