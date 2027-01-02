import { describe, expect, it } from 'vitest';
import type { Warning } from '@/lib/api/types';
import { alignmentWarning, placeNote, tractNote } from './alignment';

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
    expect(note(surface('edema'))).toEqual({ label: 'Not aligned', title: 'May not be in the right place', description: `The structure was drawn on a series that may not be aligned with the reference series. ${unknown.message}` });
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
  it('is said by a piece itself once the structure it was cut from was built again at another place', () => {
    const piece = (kept: object, more: object = {}) => ({ ...surface(null), id: 'flap', name: 'Flap', original_version: { quality: { cut_from: { series_id: 't1', ...kept } } }, ...more }) as never;
    const noteOf = (mesh: never, source: object) => placeNote(mesh, source as never, segmentations, series);
    const there = { to_world: [] };
    const left = { outdated: true, left_behind: true };
    expect(noteOf(piece(there, left), surface('tumor'))).toEqual({ label: 'Out of date', title: 'Not in the right place', description: 'Its series was moved after it was made or imported, so it lies where the series lay before.' });
    expect(noteOf(piece({ unnamed: true }), surface('tumor'))!.label).toBe('Not aligned');
    expect(noteOf(piece(there), surface('tumor'))).toBeNull();
    // The other way round as well, but a mask that was changed since is also that of the piece
    expect(noteOf(piece(there), { ...surface('tumor'), ...left })).toBeNull();
    expect(noteOf(piece(there), surface('tumor', true))!.description).toContain('after the surface of “Skull” was made, from which this comes');
    // It does not say so where the structure had been built in several places before
    expect(noteOf(piece({}, left), surface('tumor'))).toBeNull();
    // Nor does it name one of them. It says so once its series has left them all, and until then it is in doubt with the structure
    const several = { places: [[], []] };
    expect(noteOf(piece(several, left), surface('tumor'))!.label).toBe('Out of date');
    expect(noteOf(piece(several), { ...surface('tumor'), ...left })!.description).toMatch(/where the series lay before\. This comes from “Skull”\.$/);
    expect(noteOf(piece(several), surface('tumor'))).toBeNull();
  });
  it('says nothing about a surface without images behind it', () => {
    for (const id of [null, 'gone', 'lost']) expect(note(surface(id))).toBeNull();
  });
  it('is looked up in the series that the surface names itself, when no segmentation stands behind it', () => {
    const built = (series_id: string, outdated = false) => ({ ...surface(null, outdated), current_version: { quality: { built_from: { series_id } } } }) as never;
    const imported = (series_id: string, outdated = false) => ({ ...surface(null, outdated), original_version: { quality: { placed_with: { series_id } } } }) as never;
    for (const make of [built, imported]) {
      expect(placeNote({ id: 'x' }, make('t1'), segmentations, series)).toBeNull();
      expect(placeNote({ id: 'x' }, make('ct'), segmentations, series)!.label).toBe('Not aligned');
      // Nothing can be made again in Segment, so this is not said
      expect(placeNote({ id: 'null-mesh' }, make('t1', true), segmentations, series)).toEqual({ label: 'Out of date', title: 'Not in the right place', description: 'Its series was moved after it was made or imported, so it lies where the series lay before.' });
      expect(placeNote({ id: 'x' }, make('t1', true), segmentations, series)!.description).toMatch(/This comes from “Skull”\.$/);
    }
    expect(placeNote({ id: 'x' }, imported('ct'), segmentations, series)!.description).toMatch(/^The structure belongs to a series that is not aligned\./);
  });
  it('stays in doubt when the series was not aligned and was deleted since', () => {
    const last = (aligned: boolean) => ({ series_id: 'gone', deleted: { to_world: [], aligned } });
    for (const [key, words] of [['built_from', 'was drawn on'], ['placed_with', 'belongs to'], ['cut_from', 'belongs to']]) {
      const left = (aligned: boolean) => ({ ...surface(null), original_version: { quality: { [key]: last(aligned) } } }) as never;
      expect(placeNote({ id: 'x' }, left(false), segmentations, series)).toEqual({ label: 'Not aligned', title: 'May not be in the right place', description: `The structure ${words} a series that was deleted, and nothing tells how that was aligned with the reference series. So nothing confirms where it lies.` });
      expect(placeNote({ id: 'x' }, left(true), segmentations, series)).toBeNull();
    }
  });
  it('is not where the images are once their series was moved, which a mask that was changed does not do', () => {
    const left = { ...surface('tumor', true), left_behind: true };
    expect(note(left)).toEqual({ label: 'Out of date', title: 'Not in the right place', description: 'Its series was moved after it was made or imported, so it lies where the series lay before. Create the surface again in Segment.' });
    expect(placeNote({ id: 'flap' }, left, segmentations, series)!.description).toMatch(/where the series lay before\. This comes from “Skull”\.$/);
  });
  it('is not confirmed for a file that came without a word about its series', () => {
    const words = { label: 'Not aligned', title: 'May not be in the right place', description: 'No series was named for it when it was imported, so nothing confirms where it lies. Import it again and choose its series.' };
    for (const key of ['placed_with', 'cut_from']) expect(note({ ...surface(null), original_version: { quality: { [key]: { unnamed: true } } } } as never)).toEqual(words);
    expect(tractNote({ unaligned: true, outdated: false, series_id: null })).toEqual(words);
  });
  it('is said of a tract as of a surface', () => {
    expect(tractNote({ unaligned: false, outdated: false })).toBeNull();
    expect(tractNote({ unaligned: true, outdated: false })).toEqual({ label: 'Not aligned', title: 'May not be in the right place', description: 'It was imported for images that are not aligned with the reference series, so nothing confirms where it lies.' });
    expect(tractNote({ unaligned: false, outdated: true })).toMatchObject({ label: 'Out of date', title: 'Not in the right place', description: expect.stringMatching(/^Its series was moved.* Import it again\.$/) });
    expect(tractNote({ unaligned: true, outdated: true })).toMatchObject({ label: 'Not aligned', title: 'Not in the right place', description: expect.stringMatching(/^Its series was moved.* nothing confirms where it lies\.$/) });
  });
  it('takes no other remark about a series for one about its place', () => {
    expect(series.map(alignmentWarning)).toEqual([null, apart, unknown]);
  });
});
