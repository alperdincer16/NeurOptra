import { describe, expect, it } from 'vitest';
import type { Warning } from '@/lib/api/types';
import { alignmentWarning, placeNote } from './alignment';

const apart: Warning = { code: 'unregistered', severity: 'warning', message: 'This series was acquired in another frame of reference than the reference series.' };
const unknown: Warning = { code: 'unregistered', severity: 'info', message: 'The files do not say whether this series is aligned with the reference series.' };
const other: Warning = { code: 'gantry_tilt', severity: 'warning', message: 'The gantry was tilted.' };
const series = [{ id: 't1', warnings: [other] }, { id: 'ct', warnings: [other, apart] }, { id: 't2', warnings: [unknown] }];
const segmentations = [{ id: 'tumor', series_id: 't1' }, { id: 'skull', series_id: 'ct' }, { id: 'edema', series_id: 't2' }, { id: 'lost', series_id: 'deleted' }];
const surface = (segmentation_id: string | null, outdated = false) => ({ id: `${segmentation_id}-mesh`, name: 'Skull', segmentation_id, outdated });
const note = (mesh: ReturnType<typeof surface>) => placeNote(mesh, mesh, segmentations, series);

describe('the place of a structure', () => {
  it('is in doubt when the series it was drawn on is not aligned, also when nobody knows', () => {
    expect(note(surface('tumor'))).toBeNull();
    expect(note(surface('skull'))).toEqual({ label: 'Not aligned', title: 'Not in the right place', description: `The structure was drawn on a series that is not aligned. ${apart.message}` });
    expect(note(surface('edema'))).toMatchObject({ label: 'Not aligned', title: 'May not be in the right place' });
  });
  it('is that of an earlier state when the series was moved or the mask was changed since', () => {
    // After a registration was accepted, the series is aligned, but the surface still stands where it was made.
    expect(note(surface('tumor', true))).toEqual({ label: 'Out of date', title: 'Out of date', description: 'The mask was changed, or its series was moved, after this surface was made. Create the surface again in Segment.' });
    expect(note(surface('skull', true))!.label).toBe('Not aligned');
  });
  it('is that of the structure it was cut from, for what a step has made', () => {
    const flap = { id: 'flap' };
    expect(placeNote(flap, surface('skull'), segmentations, series)!.label).toBe('Not aligned');
    expect(placeNote(flap, surface('tumor', true), segmentations, series)!.description).toContain('after the surface of “Skull” was made, from which this comes');
    expect(placeNote(flap, undefined, segmentations, series)).toBeNull();
  });
  it('says nothing about a surface without images behind it', () => {
    for (const id of [null, 'gone', 'lost']) expect(note(surface(id))).toBeNull();
  });
  it('takes no other remark about a series for one about its place', () => {
    expect(series.map(alignmentWarning)).toEqual([null, apart, unknown]);
  });
});
