/** What a comment refers to, as its entry in the workstation says it. */
import type { Comment, Plan, PlanStage } from '@/lib/api/types';
import { formatPoint } from '@/lib/vec';

export interface CommentPlace {
  /** What the entry leads to: another plan, a step of the open one, a point in the anatomy */
  text: string | null;
  /** What can no longer be shown */
  lost: string | null;
  /** The plan to open first */
  planId: string | null;
  stageId: string | null;
}

/**
 * Copies of a plan keep the ids of its steps, so a step is looked up only in the plan that the
 * comment was written about. `plans` can be older than the comment: what it lacks counts as deleted
 * only once the list was read again (`fresh`).
 */
export function commentPlace(anchor: Comment['anchor'], open: { id: string | null; stages: Pick<PlanStage, 'id' | 'name'>[] }, plans: Pick<Plan, 'id' | 'name'>[], fresh: boolean): CommentPlace {
  const { plan_id: planId = null, stage_id: stageId = null, point } = anchor ?? {};
  const own = !planId || planId === open.id;
  const plan = own ? undefined : plans.find((other) => other.id === planId);
  const step = own ? open.stages.findIndex((stage) => stage.id === stageId) : -1;
  const parts = [plan?.name, step >= 0 && `Step ${step + 1}, ${open.stages[step].name}`, point && formatPoint(point)].filter(Boolean);
  return {
    text: parts.join(' · ') || null,
    lost: !own && !plan ? (fresh ? 'About a plan that was deleted' : null) : planId && own && stageId && step < 0 ? 'About a step that no longer exists' : null,
    planId: plan?.id ?? null,
    stageId: plan || step >= 0 ? stageId : null,
  };
}
