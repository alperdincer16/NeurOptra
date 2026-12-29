import { describe, expect, it } from 'vitest';
import type { Matrix4Rows, Series } from './api/types';
import { describeFrames, describeRange, describeSeries, isMoved, seriesName, seriesOrigin } from './series';

const series = (part: Partial<Series>) => ({ id: 'a', description: '', sequence: 'T1', source_format: 'dicom', frames: 1, metadata: {}, derived_from: null, ...part }) as Series;

describe('naming a series', () => {
  it('does not repeat what the description says', () => {
    expect(describeSeries(series({ sequence: 'CT', description: 'CT head' }))).toBe('CT head');
    expect(describeSeries(series({ sequence: 'CT', description: 'CTA head' }))).toBe('CT, CTA head');
    expect(describeSeries(series({ sequence: 'T2' }))).toBe('T2');
  });

  it('says what an image shows that is not of a common sequence', () => {
    expect(describeSeries(series({ sequence: 'OTHER', description: 'Ax SWI (phase)', metadata: { role: 'phase' } }))).toBe('Phase image, Ax SWI (phase)');
    expect(describeSeries(series({ sequence: 'OTHER', description: 'x' }))).toBe('Other or unknown, x');
    expect(describeSeries(series({ sequence: 'T1C', description: 'Cor T1 mpr', metadata: { role: 'reformat' } }))).toBe('T1 with contrast, Cor T1 mpr');
  });

  it('names the original of calculated images', () => {
    const acquired = series({ id: 'original', sequence: 'T2', description: 'Ax T2' });
    const origin = (part: Partial<Series>) => seriesOrigin(series(part), [acquired]);
    expect(origin({ metadata: { role: 'reformat', derived_from: 'Sag T1 3D' } })).toBe('Reformat of Sag T1 3D');
    expect(origin({ metadata: { role: 'projection', derived_from: 'Ax SWI' } })).toBe('Projection of Ax SWI');
    expect(origin({ metadata: { role: 'map', derived_from: 'Ax DWI' } })).toBe('Calculated from Ax DWI');
    expect(origin({ derived_from: 'original', source_format: 'derived' })).toBe('Deformed copy of T2, Ax T2');
    expect(origin({ metadata: { role: 'reformat' } })).toBeNull(); // the original is not known
    expect(origin({})).toBeNull();
  });

  it('calls several volumes a time series only if they are one', () => {
    expect(describeFrames(series({}))).toBeNull();
    expect(describeFrames(series({ frames: 40, metadata: { frame_spacing_s: 2 } }))).toBe('40 time points');
    expect(describeFrames(series({ frames: 65, metadata: { b_values: [0, 1000] } }))).toBe('65 diffusion volumes');
    expect(describeFrames(series({ frames: 2 }))).toBe('2 volumes');
    // Diffusion volumes are not points in time, also when the file gives a time and no weightings.
    expect(describeFrames(series({ frames: 3, sequence: 'DWI', metadata: { frame_spacing_s: 5 } }))).toBe('3 diffusion volumes');
  });

  it('shows small values with decimals and separates numbers from powers of ten', () => {
    const range = (min: number, max: number, unit: string) => describeRange({ intensity: { min, max, p01: 0, p50: 0, p99: 0 }, unit });
    expect(range(-1024, 3071.4, 'HU')).toBe('-1,024 to 3,071 HU');
    expect(range(0, 2143, '10⁻⁶ mm²/s')).toBe('0 to 2,143 × 10⁻⁶ mm²/s');
    expect(range(0, 0.874, '')).toBe('0 to 0.87');
  });
});

describe('where a series lies', () => {
  const at = (x: number, scale = 1): Matrix4Rows => [[scale, 0, 0, x], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];

  it('is where it was scanned until a registration moves it', () => {
    expect(isMoved({ to_world: at(0) })).toBe(false);
    expect(isMoved({ to_world: at(0.4) })).toBe(true);
    expect(isMoved({ to_world: at(0, 1.01) })).toBe(true);
  });

  it('follows the server in what is only rounding', () => {
    expect(isMoved({ to_world: at(5e-7) })).toBe(false);
    expect(isMoved({ to_world: at(2e-6) })).toBe(true);
  });
});

describe('the short name of a series', () => {
  it('is never empty', () => {
    expect(seriesName(series({ sequence: 'T1C', description: 'Ax T1 post' }))).toBe('T1C');
    expect(seriesName(series({ sequence: 'OTHER', description: 'Localizer' }))).toBe('Localizer');
    expect(seriesName(series({ sequence: 'OTHER', description: '', metadata: { role: 'activation' } }))).toBe('Activation map');
    expect(seriesName(series({ sequence: 'OTHER', description: '', metadata: { series_number: 7 } }))).toBe('Series 7');
    expect(seriesName(series({ sequence: 'OTHER', description: '' }))).toBe('Unnamed series');
  });
});
