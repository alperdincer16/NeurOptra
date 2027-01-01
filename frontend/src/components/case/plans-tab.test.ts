import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { useToasts } from '@/components/ui/feedback';
import { api, ApiError } from '@/lib/api/client';
import type { Plan, PlanVersion } from '@/lib/api/types';
import { loadResource } from '@/lib/resource';
import { textOf } from '../page.fixtures';
import { restoreVersion, Versions } from './plans-tab';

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
