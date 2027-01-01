import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Series } from '@/lib/api/types';
import { startUpload } from '@/lib/uploads';
import { caseOf, signIn } from '../page.fixtures';
import { Review } from './upload-zone';

interface Choice { label: string; hint?: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void }
const shown = vi.hoisted(() => ({ choices: [] as Choice[], buttons: new Map<string, () => void>() }));
vi.mock('@/lib/uploads', async (original) => ({ ...(await original<object>()), startUpload: vi.fn() }));
vi.mock('@/components/ui', async (original) => ({
  ...(await original<object>()),
  SelectField: (choice: Choice) => void shown.choices.push(choice),
  Button: ({ children, onClick }: { children: string; onClick: () => void }) => { shown.buttons.set(children, onClick); return null; },
}));

const series = (id: string, description: string) => ({ id, description, sequence: 'T1', source_format: 'dicom', frames: 1, metadata: {}, derived_from: null, warnings: [] }) as unknown as Series;
const images = [series('t1', 'Ax T1'), series('t2', 'Ax T2')];

/** What is asked before files of these names are sent. */
async function review(names: string[], list = images): Promise<Record<string, Choice>> {
  shown.choices.length = 0;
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

  it('is nothing about a series when there is none, or when the files are images', async () => {
    expect(await review(['tract.trk'], [])).not.toHaveProperty('Belongs to series');
    shown.buttons.get('Start upload')!();
    expect(await review(['a.dcm', 'b.nii.gz'])).not.toHaveProperty('Belongs to series');
    shown.buttons.get('Start upload')!();
    for (const [, , options] of vi.mocked(startUpload).mock.calls) expect(options).not.toHaveProperty('reference_series_id');
  });
});
