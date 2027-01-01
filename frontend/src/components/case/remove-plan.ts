/** Deleting a plan that others may be working on, for the case page and the workstation. */
import { confirm } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Plan } from '@/lib/api/types';
import { formatRelative, plural } from '@/lib/format';

/** The server did not say what became of a request, and it could not be asked either. */
export class Unknown extends Error {
  constructor(done: string) {
    super(`It is not known whether ${done}. Look at the list when the connection is back.`);
  }
}

/**
 * Deletes the plan as the person has `seen` it. The server refuses when it was saved since then: the
 * list is loaded again, and the person decides about the plan as it is now. False when they keep it.
 */
export async function removePlan(seen: Plan, onList: (plans: Plan[]) => void): Promise<boolean> {
  for (let plan = seen; ; ) {
    let refused: ApiError;
    try {
      await api.plans.remove(plan.id, plan.revision);
      return true;
    } catch (cause) {
      // Not found, or no answer: the list tells whether the plan is gone.
      if (!(cause instanceof ApiError) || (cause.code !== 'revision_conflict' && cause.status !== 404 && cause.status !== 0 && cause.status < 500)) throw cause;
      refused = cause;
    }
    const plans = await api.plans.list(plan.case_id).catch((cause: unknown) => {
      // One that was saved since has not been deleted, whatever the list would say.
      throw refused.code === 'revision_conflict' ? cause : new Unknown('the plan was deleted');
    });
    onList(plans);
    const now = plans.find((other) => other.id === seen.id);
    if (!now) return true;
    if (now.revision === plan.revision) throw refused;
    const [last] = await api.plans.versions(now.id);
    const ok = await confirm({
      title: `“${now.name}” was changed`,
      body: `${last.created_by?.full_name ?? 'Somebody'} saved it ${formatRelative(last.created_at)}, after you last looked at it. It has ${plural(now.stage_count, 'step')} now. All of it is deleted for everyone, with the latest changes. This cannot be undone.`,
      confirmLabel: 'Delete plan',
      danger: true,
    });
    if (!ok) return false;
    plan = now;
  }
}
