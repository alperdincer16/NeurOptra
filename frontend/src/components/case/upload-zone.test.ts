import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Series } from '@/lib/api/types';
import { startUpload } from '@/lib/uploads';
import { caseOf, signIn } from '../page.fixtures';
import { Review } from './upload-zone';

interface Choice { label: string; hint?: string; placeholder?: string; value: string; options: { value: string; label: string; description?: string }[]; onChange: (value: string) => void }
const shown = vi.hoisted(() => ({ choices: [] as Choice[], buttons: new Map<string, () => void>(), blocked: false as boolean | undefined, states: [] as unknown[] }));
// What the form starts with, in the order in which it asks: whether header fields are removed, what the files are read as, the sequence and the series
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return { ...react, useState: (initial: unknown) => react.useState(shown.states.length ? shown.states.shift() : initial) };
});
vi.mock('@/lib/uploads', async (original) => ({ ...(await original<object>()), startUpload: vi.fn() }));
vi.mock('@/components/ui', async (original) => ({
  ...(await original<object>()),
  SelectField: (choice: Choice) => void shown.choices.push(choice),
  Button: ({ children, onClick, disabled }: { children: string; onClick: () => void; disabled?: boolean }) => {
    shown.buttons.set(children, onClick);
    if (children === 'Start upload') shown.blocked = disabled;
    return null;
  },
}));

const series = (id: string, description: string) => ({ id, description, sequence: 'T1', source_format: 'dicom', frames: 1, metadata: {}, derived_from: null, warnings: [], to_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] }) as unknown as Series;
const images = [series('t1', 'Ax T1'), series('t2', 'Ax T2')];

/** What is asked before files of these names are sent. */
async function review(names: string[], list = images, kind = 'auto', chosen: string | null = null): Promise<Record<string, Choice>> {
  shown.choices.length = 0;
  shown.states = [true, kind, 'auto', chosen];
  const { textOf } = await import('../page.fixtures');
  const files = names.map((path) => ({ path, file: new File(['x'], path) }));
  textOf(createElement(Review, { item: caseOf({ reference_series_id: 't1' }), series: list, selection: { files, skipped: 0 }, onAdd: vi.fn(), onDone: vi.fn(), over: false }));
  return Object.fromEntries(shown.choices.map((choice) => [choice.label, choice]));
}

beforeEach(() => {
  signIn({ role: 'surgeon' });
  vi.clearAllMocks();
});

describe('what is asked before an upload starts', () => {
  it.each(['tract.trk', 'tract.TCK', 'tumor.stl', 'tumor.glb'])('is the series that %s belongs to, because nothing in the file says it', async (name) => {
    const { 'Belongs to series': choice, ...others } = await review([name, 'more.nii.gz']);
    expect(choice.options).toEqual([{ value: 't1', label: expect.stringContaining('Ax T1') }, { value: 't2', label: expect.stringContaining('Ax T2') }]);
    expect(choice.value).toBe('t1'); // the reference series
    expect(choice.hint).toMatch(/moved with it/);
    expect(others.Sequence).toBeDefined(); // the volume among them still can be named
    shown.buttons.get('Start upload')!();
    expect(vi.mocked(startUpload).mock.calls[0][2]).toMatchObject({ kind: 'auto', reference_series_id: 't1' });
  });

  it.each(['tract.trk', 'tumor.stl'])('says that %s stays where it is when its series is aligned later', async (name) => {
    const { 'Belongs to series': choice } = await review([name]);
    expect(choice.hint).toMatch(/aligned later, the file stays where it is\. Upload it again then\./);
  });

  it('is the series of an activation map, and none is suggested, because a wrong one would place the map wrongly', async () => {
    const { 'Belongs to series': choice } = await review(['zstat1.nii.gz'], images, 'activation');
    expect(choice.value).toBe('');
    expect(choice.hint).toMatch(/calculated from.*Leave this open if the series is not in the case/);
    expect(choice.hint).toContain('A map in DICOM format lies where its header says instead.');
    expect(shown.blocked).toBeFalsy(); // without a series, the server finds the place or says that nothing tells it
    shown.buttons.get('Start upload')!();
    expect(vi.mocked(startUpload).mock.calls[0][2]).toMatchObject({ kind: 'activation' });
    expect(vi.mocked(startUpload).mock.calls[0][2]).not.toHaveProperty('reference_series_id');
    await review(['zstat1.nii.gz'], [], 'activation');
    expect(shown.blocked).toBe(true);
  });

  it.each(['tract.trk', 'tumor.stl'])('is the series of %s without a suggestion, as soon as one does not lie where the reference series does', async (name) => {
    const [t1, t2] = images;
    const unknown = { ...t2, warnings: [{ code: 'unregistered', severity: 'info', message: 'The files do not say it.' }] } as Series;
    const moved = { ...t2, to_world: [[1, 0, 0, -4.9], ...t2.to_world.slice(1)] } as Series;
    for (const other of [unknown, moved]) {
      const { 'Belongs to series': choice } = await review([name], [t1, other]);
      expect(choice.value).toBe('');
      expect(choice.hint).toMatch(/Leave this open if the series is not in the case\. Nothing tells then whether the file lies in the right place\.$/);
      // The person can leave it open, as for a map
      expect(shown.blocked).toBeFalsy();
      shown.buttons.get('Start upload')!();
      expect(vi.mocked(startUpload).mock.lastCall![2]).not.toHaveProperty('reference_series_id');
      // A mask has the voxels of its series, so the import finds that
      expect((await review(['mask.nii.gz'], [t1, other], 'mask'))['Drawn on series'].value).toBe('');
    }
    // With a single series, or all in one place, there is nothing to choose
    for (const list of [[t1], images]) {
      const { 'Belongs to series': choice } = await review([name], list);
      expect(choice.value).toBe('t1');
      expect(choice.hint).not.toMatch(/Leave this open/);
    }
  });

  it('is the series of a mask, and the import finds it unless a person names one', async () => {
    const { 'Drawn on series': choice } = await review(['mask.nii.gz'], images, 'mask');
    expect(choice.options.map(({ value, label }) => [value, label])).toEqual([['', 'Found by its grid'], ['t1', expect.stringContaining('Ax T1')], ['t2', expect.stringContaining('Ax T2')]]);
    expect([choice.value, choice.placeholder]).toEqual(['', 'Found by its grid']); // the closed list shows the placeholder for an empty value
    expect(shown.blocked).toBe(false);
    shown.buttons.get('Start upload')!();
    expect((await review(['mask.nii.gz'], images, 'mask', 't2'))['Drawn on series'].value).toBe('t2');
    shown.buttons.get('Start upload')!();
    const [found, named] = vi.mocked(startUpload).mock.calls.map(([, , options]) => options);
    expect(found).toMatchObject({ kind: 'mask' });
    expect(found).not.toHaveProperty('reference_series_id');
    expect(named).toMatchObject({ kind: 'mask', reference_series_id: 't2' });
  });

  it.each([['mask', 'Drawn on series'], ['activation', 'Belongs to series']])('tells two series with the same name apart for a file read as %s', async (kind, field) => {
    const head = (id: string, day: number) => ({ ...series(id, 'Head'), created_at: `2026-12-0${day}T12:00:00Z` });
    const { [field]: choice } = await review(['brain.nii.gz'], [head('t1', 1), images[1], head('t3', 8)], kind);
    const about = Object.fromEntries(choice.options.filter(({ value }) => value).map(({ value, label, description }) => [value, [label, description]]));
    expect(about.t1[0]).toBe(about.t3[0]);
    expect(about.t1[1]).toMatch(/^Reference series, imported 1 Dec 2026, /);
    expect(about.t3[1]).toMatch(/^Number 3 in the list, imported 8 Dec 2026, /);
    expect(about.t2[1]).toBeUndefined(); // its name says enough
  });

  it('is no question for a mask when the case has one series, and not possible without any', async () => {
    const { 'Drawn on series': choice } = await review(['mask.nii.gz'], images.slice(0, 1), 'mask');
    expect([choice.value, choice.options.map(({ value }) => value)]).toEqual(['t1', ['t1']]);
    shown.buttons.get('Start upload')!();
    expect(vi.mocked(startUpload).mock.calls[0][2]).toMatchObject({ kind: 'mask', reference_series_id: 't1' });
    await review(['mask.nii.gz'], [], 'mask');
    expect(shown.blocked).toBe(true);
  });

  it('suggests a series again for a tract after the one of a mask was left to the import', async () => {
    expect((await review(['tract.trk'], images, 'auto', ''))['Belongs to series'].value).toBe('t1');
  });

  it('is nothing about a series when there is none, or when the files are images', async () => {
    expect(await review(['tract.trk'], [])).not.toHaveProperty('Belongs to series');
    shown.buttons.get('Start upload')!();
    expect(await review(['a.dcm', 'b.nii.gz'])).not.toHaveProperty('Belongs to series');
    shown.buttons.get('Start upload')!();
    for (const [, , options] of vi.mocked(startUpload).mock.calls) expect(options).not.toHaveProperty('reference_series_id');
  });
});
