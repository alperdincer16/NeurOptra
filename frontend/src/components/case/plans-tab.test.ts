import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import type { Plan, PlanVersion } from '@/lib/api/types';
import { loadResource } from '@/lib/resource';
import { textOf } from '../page.fixtures';
import { Versions } from './plans-tab';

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
