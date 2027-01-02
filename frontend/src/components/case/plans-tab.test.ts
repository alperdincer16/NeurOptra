import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { useToasts } from '@/components/ui/feedback';
import { api, ApiError } from '@/lib/api/client';
import type { Plan, PlanVersion } from '@/lib/api/types';
import { loadResource } from '@/lib/resource';
import { textOf } from '../page.fixtures';
import { markPreferred, restoreVersion, Versions } from './plans-tab';

vi.mock('@/lib/resource', async (original) => (await import('../page.fixtures')).storeOnly(await original()));

const version = (revision: number, stage_count: number): PlanVersion => ({ revision, stage_count, created_at: '2026-01-05T08:00:00Z', created_by: null });
/** The earlier versions of a plan as they are listed: their steps, and what stands beside them */
async function listed(id: string, revision: number, versions: PlanVersion[]): Promise<string[]> {
  await loadResource({ key: `/plans/${id}/versions?${revision}`, load: async () => versions });
  return [...textOf(createElement(Versions, { plan: { id, revision } as Plan, mayEdit: true, onRestored: () => undefined })).matchAll(/\d+ steps? \w+/g)].map(([line]) => line);
}

it('does not offer to restore a version without steps, which would empty the plan', async () => {
  expect(await listed('begun', 3, [version(3, 2), version(2, 1), version(1, 0)])).toEqual(['2 steps Current', '1 step Restore']);
  // What the plan has now is listed all the same.
  expect(await listed('empty', 2, [version(2, 0), version(1, 0)])).toEqual(['0 steps Current']);
});

it.each<[string, Error | null, boolean, string]>([
  ['restores a version', null, true, 'Version 1 restored: It was saved as a new version. Nothing was deleted.'],
  ['says why a version was not restored', new ApiError(403, 'case_archived', 'This case is archived.'), false, 'The version was not restored: This case is archived.'],
  ['says that nobody knows when the answer is lost', new ApiError(0, 'network_error', 'The server cannot be reached.'), false, 'The server did not answer: It is not known whether the version was restored. Look at the list when the connection is back.'],
])('%s', async (_, refusal, restored, text) => {
  useToasts.setState({ items: [] });
  const restore = vi.spyOn(api.plans, 'restore').mockImplementation(async () => {
    if (refusal) throw refusal;
    return {} as Plan;
  });
  expect(await restoreVersion({ id: 'p' } as Plan, 1)).toBe(restored);
  expect(restore.mock.calls).toEqual([['p', 1]]);
  expect(useToasts.getState().items.map(({ title, description }) => `${title}: ${description}`)).toEqual([text]);
  restore.mockRestore();
});

it.each<[string, Error | null, string]>([
  ['marks a plan as the preferred one', null, 'Preferred plan set: Left side'],
  ['says that the list was older, and nothing of versions that only an open plan has', new ApiError(409, 'revision_conflict', 'Somebody else saved this plan in the meantime. Load their version, or save yours as a branch.'), 'The change was not saved: This plan was changed elsewhere in the meantime. The list shows it as it is now. Try again.'],
  ['says why a mark was refused', new ApiError(403, 'case_archived', 'This case is archived.'), 'The change was not saved: This case is archived.'],
])('%s', async (_, refusal, text) => {
  useToasts.setState({ items: [] });
  const save = vi.spyOn(api.plans, 'save').mockImplementation(async () => {
    if (refusal) throw refusal;
    return {} as Plan;
  });
  await markPreferred({ id: 'p', name: 'Left side', revision: 3, is_preferred: false } as Plan);
  expect(save.mock.calls).toEqual([['p', { revision: 3, is_preferred: true }]]);
  expect(useToasts.getState().items.map(({ title, description }) => `${title}: ${description}`)).toEqual([text]);
  save.mockRestore();
});
