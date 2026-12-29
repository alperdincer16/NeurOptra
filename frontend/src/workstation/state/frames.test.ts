import { describe, expect, it } from 'vitest';
import type { Series } from '@/lib/api/types';
import { describeFrame, firstFrame, frameLabel, windowOfFrame, windowOfValues } from './frames';

const series = (more: Partial<Series>) => ({ frames: 1, sequence: 'OTHER', metadata: {}, ...more }) as Series;
const diffusion = series({ frames: 3, sequence: 'DWI', metadata: { b_values: [0, 500, 1000] } });

describe('the volumes of a series', () => {
  it('begin with the strongest weighting for diffusion images, and with the first volume for others', () => {
    expect(firstFrame(diffusion)).toBe(2);
    expect(firstFrame(series({ frames: 4, sequence: 'DWI', metadata: { b_values: [0, 1000, 0, 1000] } }))).toBe(1);
    expect(firstFrame(series({ frames: 13, sequence: 'DTI', metadata: { b_values: [0, ...Array(12).fill(1000)] } }))).toBe(0);
    expect(firstFrame(series({ frames: 20, sequence: 'FMRI', metadata: { frame_spacing_s: 2 } }))).toBe(0);
    // Weightings that do not belong to the volumes one by one say nothing.
    expect(firstFrame(series({ frames: 3, sequence: 'DWI', metadata: { b_values: [0, 1000] } }))).toBe(0);
    // A volume of which the file does not say it is neither the unweighted nor the strongest one.
    expect(firstFrame(series({ frames: 3, sequence: 'DWI', metadata: { b_values: [null, 0, 1000] } }))).toBe(2);
    expect(firstFrame(series({ frames: 2, sequence: 'DWI', metadata: { b_values: [null, 0] } }))).toBe(1);
    expect(firstFrame(series({ frames: 2, sequence: 'DWI', metadata: { b_values: [null, null] } }))).toBe(0);
  });

  it('are named by their weighting or their time, or only counted', () => {
    expect(frameLabel(diffusion, 2)).toBe('b = 1,000 s/mm²');
    expect(describeFrame(diffusion, 0)).toBe('1 of 3, b = 0 s/mm²');
    expect(describeFrame(series({ frames: 20, metadata: { frame_spacing_s: 2 } }), 3)).toBe('4 of 20, 6.0 s');
    expect(describeFrame(series({ frames: 20, metadata: { frame_spacing_s: 0.72 } }), 3)).toBe('4 of 20, 2.16 s');
    expect(describeFrame(series({ frames: 2 }), 1)).toBe('2 of 2');
    // Not "b = 0", and not a time: the volumes of a diffusion series are weightings.
    expect(describeFrame(series({ frames: 3, sequence: 'DWI', metadata: { b_values: [0, null, 1000] } }), 1)).toBe('2 of 3, b not stated');
    for (const sequence of ['DWI', 'DTI'] as const) expect(describeFrame(series({ frames: 2, sequence, metadata: { frame_spacing_s: 5 } }), 1)).toBe('2 of 2');
  });
});

describe('the window of a single volume', () => {
  /** Air, tissue from 150 to 250, and a lesion at 1000 that takes the given share of the head */
  const weighted = (lesion: number) => Float32Array.from({ length: 40_000 }, (_, i) => (i < 20_000 ? 2 : i < 20_000 + 20_000 * lesion ? 1000 : 150 + (i % 100)));

  it.each([0, 0.005, 0.2])('fits a volume with another weighting than the first one, with a lesion of %f of the head', (lesion) => {
    const { center, width } = windowOfFrame(diffusion, 2, weighted(lesion))!;
    const gray = (value: number) => (value - (center - width / 2)) / width;
    expect(gray(200)).toBeGreaterThan(0.25);
    expect(gray(200)).toBeLessThan(0.45);
    expect(gray(1000)).toBeGreaterThan(1);
    expect(gray(2)).toBeLessThan(0.02);
  });

  it('is that of the series for the first weighting, for a series in time, and for an empty volume', () => {
    expect(windowOfFrame(diffusion, 0, weighted(0))).toBeNull();
    expect(windowOfFrame(series({ frames: 3, metadata: { frame_spacing_s: 2 } }), 2, weighted(0))).toBeNull();
    expect(windowOfFrame(diffusion, 2, new Float32Array(1000))).toBeNull();
    expect(windowOfFrame(diffusion, 2, new Float32Array(1000).fill(NaN))).toBeNull();
    expect(windowOfFrame(diffusion, 2, new Float32Array(0))).toBeNull();
  });

  it('goes from the darkest to the brightest hundredth when somebody asks for it', () => {
    const volume = Float32Array.from({ length: 10_000 }, (_, i) => (i === 5000 ? 1e6 : i % 100));
    expect(windowOfValues(volume)).toEqual({ center: 50, width: 98 });
    expect(windowOfValues(volume)).toBe(windowOfValues(volume));
    for (const empty of [new Float32Array(10), new Float32Array(0), new Float32Array(10).fill(NaN)]) expect(windowOfValues(empty)).toBeNull();
  });
});
