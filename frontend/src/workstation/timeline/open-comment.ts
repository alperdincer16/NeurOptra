/** The way from a comment to what it was written about. */
import { toast } from '@/components/ui';
import type { Comment, Vec3 } from '@/lib/api/types';
import { queries } from '@/lib/queries';
import { loadResource, peekResource } from '@/lib/resource';
import { useCase } from '../state/case';
import { usePlan } from '../state/plan';
import { setView } from '../state/view';
import { switchPlan } from '../state/workspace';
import { commentPlace, type CommentPlace } from './comment-place';
import { player } from './player';

/** Opens the plan and the step of a comment and puts the crosshair on its point. */
export async function goTo(place: CommentPlace, point: Vec3 | undefined): Promise<void> {
  try {
    if (place.planId && !(await switchPlan(place.planId, place.stageId ?? undefined))) return;
  } catch (error) {
    return void toast.error('The plan was not opened', error);
  }
  if (!place.planId && place.stageId) player.show(place.stageId);
  if (point) setView({ cursor: point });
}

/** For the link below a comment on the page of the case, once the workstation is open. The address holds no coordinates. */
export async function openComment(caseId: string, commentId: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted || useCase.getState().status !== 'ready') return;
  // Whoever goes on from there and loads the page again must not be taken back.
  const url = new URL(window.location.href);
  url.searchParams.delete('comment');
  window.history.replaceState(null, '', url);
  const query = queries.comments(caseId);
  await loadResource(query);
  const comment = peekResource<Comment[]>(query.key)?.find((c) => c.id === commentId);
  if (!comment || signal.aborted) return;
  const { meta, document } = usePlan.getState();
  const place = commentPlace(comment.anchor, { id: meta.id, stages: document.data.stages }, useCase.getState().plans, true);
  if (place.lost) toast.info(place.lost);
  await goTo(place, comment.anchor?.point);
}
