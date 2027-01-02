import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MenuItem } from '@/components/ui';
import { ApiError } from '@/lib/api/client';
import type { Case, Job, Upload } from '@/lib/api/types';
import { loadResource } from '@/lib/resource';
import { caseOf, entriesOf, modelOf, signIn, textOf } from '../page.fixtures';
import { CasePage } from './case-page';

const menus = vi.hoisted((): MenuItem[][] => []);
const place = vi.hoisted(() => ({ tab: null as string | null }));
const interrupted = vi.hoisted(() => ({ uploads: [] as Upload[] }));
/** What the last check of the case came back with. The answer before it stays in the store. */
const check = vi.hoisted(() => ({ error: null as ApiError | null }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/url-state', () => ({ useUrlState: () => ({ get: () => place.tab, set: vi.fn() }) }));
vi.mock('@/lib/resource', async (original) => {
  const store = (await import('../page.fixtures')).storeOnly(await original());
  return { ...store, useResource: (query: { key: string } | null) => ({ ...store.useResource(query as never), error: query?.key === '/cases/c1' ? check.error : null }) };
});
vi.mock('@/components/ui', async (original) => ({ ...(await original<object>()), Menu: ({ items }: { items: MenuItem[] }) => void menus.push(items) }));
// They are looked up once the page is there.
vi.mock('./upload-card', async (original) => ({ ...(await original<object>()), useInterruptedUploads: () => ({ ...interrupted, look: vi.fn(), drop: vi.fn() }) }));

const job = (more: Partial<Job>): Job => ({ id: 'j1', case_id: 'c1', kind: 'ingest', status: 'running', progress: 0.4, stage: 'Reading files', result: null, error: null, created_at: '2026-01-05T08:00:00Z', ...more }) as Job;
const upload = { id: 'u1', case_id: 'c1', files: [{ id: 'f1', name: 'a.nii', chunks: 4, received: [0] }], expires_at: '2026-01-12T08:00:00Z' } as unknown as Upload;

/** What the page of a case shows, and its menus: the one of the case first. */
async function open(item: Case, { tab = null, jobs = [] }: { tab?: string | null; jobs?: Job[] } = {}) {
  const answers: Record<string, unknown> = {
    '/cases/c1': item, '/cases/c1/meshes': [modelOf('Skull'), modelOf('Plate', { origin: 'imported' })], '/cases/c1/tractograms': [], '/cases/c1/segmentations': [], '/cases/c1/series': [], '/cases/c1/registrations': [],
    '/cases/c1/jobs': jobs, '/cases/c1/jobs?active=true': jobs,
  };
  for (const [key, answer] of Object.entries(answers)) await loadResource({ key, load: async () => answer });
  place.tab = tab;
  menus.length = 0;
  const text = textOf(createElement(CasePage, { id: 'c1' }));
  return { text, menus: menus.map(entriesOf) };
}

beforeEach(() => signIn({ role: 'surgeon' }));
afterEach(() => { interrupted.uploads = []; check.error = null; });

describe('a case whose access ends while its page is open', () => {
  const item = caseOf({ permission: 'edit' });

  it('says that it is not available any more', async () => {
    expect((await open(item)).text).toContain(item.name);
    check.error = new ApiError(404, 'not_found', 'This case does not exist, or you do not have access to it.');
    const { text } = await open(item);
    expect(text).toContain('This case is not available It was deleted, or you do not have access to it.');
    expect(text).not.toContain(item.name);
  });

  it('stays on the page when only the check failed', async () => {
    check.error = new ApiError(0, 'network', 'The server could not be reached.');
    expect((await open(item)).text).toContain(item.name);
  });
});

describe('an archived case', () => {
  const archived = caseOf({ status: 'archived' });

  it('offers its owner no change of the details, says why, and can be made active again', async () => {
    const { text, menus: [ofCase] } = await open(archived);
    expect(ofCase['Edit details']).toMatchObject({ disabled: true, description: 'Archived cases cannot be changed. Move the case back to active first.' });
    expect(ofCase['Move back to active']).toMatchObject({ disabled: false });
    expect(ofCase['Delete permanently']).toMatchObject({ disabled: false });
    expect(text).not.toMatch(/\bEdit\b/);
    expect(text).toMatch(/This case is archived It can be opened and exported\. Move it back to active to change it\. Move back to active/);
  });

  it('tells somebody it was shared with that its owner can make it active again', async () => {
    const { menus: [ofCase] } = await open({ ...archived, permission: 'edit', owner: { id: 'other', full_name: 'Quinn Adler' } });
    expect(ofCase['Edit details']).toMatchObject({ disabled: true, description: 'Archived cases cannot be changed. The owner can make this one active again.' });
  });

  it('gives no reason to those who could not change it anyway', async () => {
    const { menus: [ofCase] } = await open({ ...archived, permission: 'view' });
    expect(ofCase['Edit details']).toMatchObject({ disabled: true });
    expect(ofCase['Edit details']?.description).toBeUndefined();
  });

  it('keeps its models, whoever asks', async () => {
    for (const permission of ['owner', 'edit', 'view'] as const) {
      const { menus: [, skull, plate] } = await open({ ...archived, permission }, { tab: 'models' });
      for (const ofModel of [skull, plate]) {
        expect(ofModel.Rename).toMatchObject({ disabled: true });
        expect(ofModel['Delete model']).toMatchObject({ disabled: true });
        expect(ofModel.Export?.disabled).toBeFalsy();
      }
    }
  });

  it('says why to those who could delete a model otherwise', async () => {
    const reasons = async (permission: Case['permission']) => {
      const { menus: [, skull, plate] } = await open({ ...archived, permission }, { tab: 'models' });
      return [skull, plate].map((ofModel) => ofModel['Delete model']?.description);
    };
    expect(await reasons('owner')).toEqual(Array(2).fill('Archived cases cannot be changed. Move the case back to active first.'));
    // Somebody it was shared with can delete the imported plate, but not what was reconstructed for the owner.
    expect(await reasons('edit')).toEqual([undefined, 'Archived cases cannot be changed. The owner can make this one active again.']);
    expect(await reasons('view')).toEqual([undefined, undefined]);
  });

  it('offers neither to continue an upload nor to cancel a job', async () => {
    interrupted.uploads = [upload];
    const { text } = await open(archived, { jobs: [job({})] });
    expect(text).toMatch(/Importing files: Reading files/);
    expect(text).not.toMatch(/Cancel/);
    expect(text).not.toMatch(/An upload was interrupted/);
    expect(text).toMatch(/Upload on hold/);
  });
});

describe('an active case', () => {
  it('offers its owner all of it', async () => {
    interrupted.uploads = [upload];
    const { text, menus: [ofCase] } = await open(caseOf(), { jobs: [job({})] });
    expect(ofCase['Edit details']).toMatchObject({ disabled: false });
    expect(text).toMatch(/\bEdit\b/);
    expect(text).toMatch(/Cancel/);
    expect(text).toMatch(/An upload was interrupted/);
    const { menus: [, skull] } = await open(caseOf(), { tab: 'models' });
    expect(skull['Delete model']).toMatchObject({ disabled: false });
    expect(skull['Delete model']?.description).toBeUndefined();
  });

  it('lets an editor delete imported models but not the reconstructions of the owner', async () => {
    const { menus: [, skull, plate] } = await open(caseOf({ permission: 'edit' }), { tab: 'models' });
    expect(skull['Delete model']).toMatchObject({ disabled: true });
    expect(plate['Delete model']).toMatchObject({ disabled: false });
  });

  it('does not offer to cancel a job to somebody who may only look', async () => {
    const { text } = await open(caseOf({ permission: 'view' }), { jobs: [job({})] });
    expect(text).toMatch(/Importing files/);
    expect(text).not.toMatch(/Cancel/);
  });
});
