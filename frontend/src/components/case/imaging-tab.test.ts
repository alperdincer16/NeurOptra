import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confirm } from '@/components/ui';
import type { Case, Series, Upload } from '@/lib/api/types';
import { loadResource } from '@/lib/resource';
import { discardInterrupted, isInterrupted, removeUpload, useUploads, type UploadView } from '@/lib/uploads';
import { caseOf, signIn, textOf } from '../page.fixtures';
import { ImagingTab } from './imaging-tab';

const buttons = vi.hoisted(() => new Map<string, () => void>());
/** The uploads that a reload cut off, and what each card calls when it is done with one. */
const interrupted = vi.hoisted(() => ({ uploads: [] as Upload[], look: vi.fn(), drop: vi.fn(), done: null as (() => void) | null }));
vi.mock('@/lib/resource', async (original) => (await import('../page.fixtures')).storeOnly(await original()));
vi.mock('@/lib/uploads', async (original) => ({ ...(await original<object>()), removeUpload: vi.fn(), discardInterrupted: vi.fn(async () => undefined), isInterrupted: vi.fn() }));
vi.mock('@/components/ui', async (original) => ({
  ...(await original<object>()),
  Button: ({ children, onClick }: { children: string; onClick: () => void }) => { buttons.set(children, onClick); return createElement('button', null, children); },
  confirm: vi.fn(async () => true),
}));
vi.mock('./upload-card', async (original) => ({
  ...(await original<object>()),
  useInterruptedUploads: () => interrupted,
  InterruptedUpload: ({ onGone }: { onGone: () => void }): ReactNode => { interrupted.done = onGone; return 'An upload was interrupted'; },
}));

/** An upload of this window that has not ended. Three of its files have arrived. */
const uploadOf = (more: Partial<UploadView> = {}): UploadView => ({
  key: 7, id: 'u1', caseId: 'c1', state: 'paused', files: Array.from({ length: 24 }, (_, index) => ({ name: `slice${index}.dcm`, size: 100, sent: index < 3 ? 100 : 0 })), totalBytes: 2400, sentBytes: 300, filesDone: 3,
  speed: null, retryAt: null, error: null, recovery: null, job: null, result: null, mustDeidentify: false, ...more,
});

/** What the tab shows, and its buttons. */
async function open(item: Case, uploads: UploadView[], series: Series[] = []) {
  for (const key of ['series', 'registrations', 'jobs', 'jobs?active=true']) await loadResource({ key: `/cases/c1/${key}`, load: async () => (key === 'series' ? series : []) });
  Object.assign(useUploads.getInitialState(), { uploads }); // rendering to text reads what the store started with
  buttons.clear();
  return textOf(createElement(ImagingTab, { item, mayEdit: item.status === 'active', isOwner: item.permission === 'owner' }));
}

beforeEach(() => {
  signIn({ role: 'surgeon' });
  interrupted.uploads = [];
  vi.clearAllMocks();
});

describe('an upload that is still open when the case is archived', () => {
  const archived = caseOf({ status: 'archived' });
  const refused = { error: 'This case is archived. Move it back to active to change it.' };

  it.each([
    ['uploading', {}], ['waiting', { error: 'The connection was lost.' }], ['paused', {}], ['failed', { ...refused, recovery: 'retry' }], ['failed', { error: 'a.dcm can no longer be read.', recovery: 'choose_again' }],
  ] as const)('is offered neither to go on nor to be repeated: %s %o', async (state, more) => {
    expect(await open(archived, [uploadOf({ state, ...more })])).toMatch(/Upload on hold Archived cases cannot be changed\. Move the case back to active first\. 3 of 24 files arrived\. Discard/);
    expect([...buttons.keys()]).toEqual(['Discard']);
  });

  it('can be discarded, after a question', async () => {
    await open(archived, [uploadOf()]);
    vi.mocked(confirm).mockResolvedValueOnce(false);
    buttons.get('Discard')!();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: 'Discard this upload?', body: 'The files that have already arrived are deleted from the server.' })));
    expect(removeUpload).not.toHaveBeenCalled();
    buttons.get('Discard')!();
    await vi.waitFor(() => expect(removeUpload).toHaveBeenCalledExactlyOnceWith(7));
  });

  it('tells somebody else that the owner can make the case active again', async () => {
    expect(await open({ ...archived, permission: 'edit' }, [uploadOf()])).toMatch(/Upload on hold Archived cases cannot be changed\. The owner can make this one active again\./);
  });

  it('goes on as before once the case is active again', async () => {
    expect(await open(caseOf(), [uploadOf()])).not.toMatch(/Upload on hold/);
    expect([...buttons.keys()]).toEqual(expect.arrayContaining(['Resume', 'Cancel']));
  });

  it('says how it ended when it is over', async () => {
    expect(await open(archived, [uploadOf({ state: 'failed', error: 'The server no longer knows this upload.' })])).toMatch(/The upload stopped The server no longer knows this upload\./);
    expect([...buttons.keys()]).toEqual(['Dismiss']);
  });
});

it('says of registrations that imported surfaces and fiber tracts do not follow', async () => {
  const head = {
    id: 'ct', case_id: 'c1', modality: 'CT', sequence: 'CT', sequence_source: 'header', description: 'Head', source_format: 'dicom', dims: [512, 512, 180], frames: 1, spacing: [0.5, 0.5, 1], dtype: 'int16', unit: 'HU',
    acquisition_plane: 'axial', num_files: 180, size_bytes: 1000, stored_bytes: 600, warnings: [], deidentified: true, metadata: {}, derived_from: null, registration_id: null, created_at: '2026-01-05T08:00:00Z',
    to_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
  } as unknown as Series;
  expect(await open(caseOf({ reference_series_id: 'ct' }), [], [head, { ...head, id: 'mr' }])).toMatch(/A registration aligns them\. .* Imported surfaces and fiber tracts stay where they are\./);
  expect(await open(caseOf({ reference_series_id: 'ct' }), [], [head])).not.toMatch(/fiber tracts stay/); // nothing can be registered
});

describe('an upload that a reload cut off', () => {
  beforeEach(() => { interrupted.uploads = [{ id: 'u1', files: [{ chunks: 2, received: [0, 1] }, { chunks: 2, received: [1] }] } as unknown as Upload]; });

  it('leaves the page only when it goes on or was deleted', async () => {
    expect(await open(caseOf(), [])).toMatch(/An upload was interrupted/);
    vi.mocked(isInterrupted).mockReturnValue(true); // the server could not delete it
    interrupted.done!();
    expect(interrupted.drop).not.toHaveBeenCalled();
    vi.mocked(isInterrupted).mockReturnValue(false);
    interrupted.done!();
    expect(interrupted.drop).toHaveBeenCalledExactlyOnceWith('u1');
  });

  it('is on hold as well while the case is archived, and can be discarded', async () => {
    const text = await open(caseOf({ status: 'archived' }), []);
    expect(text).toMatch(/Upload on hold Archived cases cannot be changed\. Move the case back to active first\. 1 of 2 files arrived\. Discard/);
    expect(text).not.toMatch(/An upload was interrupted/);
    vi.mocked(isInterrupted).mockReturnValue(false);
    buttons.get('Discard')!();
    await vi.waitFor(() => expect(interrupted.drop).toHaveBeenCalledExactlyOnceWith('u1'));
    expect(confirm).toHaveBeenCalledOnce();
    expect(discardInterrupted).toHaveBeenCalledExactlyOnceWith('u1');
  });
});
