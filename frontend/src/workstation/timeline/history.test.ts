import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import type { Plan, PlanVersion } from '@/lib/api/types';
import { loadResource } from '@/lib/resource';
import { markupOf, wordsOf } from '../panels/panel.fixtures';
import { openPlan } from '../state/plan';
import { initialPlanData } from '../state/plan-data';
import { History } from './history';

vi.mock('@/lib/resource', async (original) => (await import('@/components/page.fixtures')).storeOnly(await original()));

const version = (revision: number, stage_count: number): PlanVersion => ({ revision, stage_count, created_at: '2026-01-05T08:00:00Z', created_by: null });
/** The steps of the saved versions that are listed while a plan is open in this revision */
async function listed(id: string, revision: number, versions: PlanVersion[]): Promise<string[]> {
  openPlan({ id, name: 'Plan 1', description: null, approach: null, revision, is_preferred: false, updated_at: '', data: initialPlanData([]) } as unknown as Plan, []);
  await loadResource({ key: `/plans/${id}/versions@${revision}`, load: async () => versions });
  const [, list] = wordsOf(markupOf(createElement(History))).split('Saved versions');
  return [...list.matchAll(/\d+ steps?/g)].map(([steps]) => steps);
}

it('does not offer to restore a version without steps, which would empty the plan', async () => {
  expect(await listed('begun', 3, [version(3, 2), version(2, 1), version(1, 0)])).toEqual(['2 steps', '1 step']);
  // What the plan has now is listed all the same.
  expect(await listed('empty', 2, [version(2, 0), version(1, 0)])).toEqual(['0 steps']);
});
