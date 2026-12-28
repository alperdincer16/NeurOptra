import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@/lib/api/types';
import { formatPoint } from '@/lib/vec';
import { commentPlace } from './comment-place';

const point: Vec3 = [1, 2, 3];
const A = { id: 'a', name: 'Pterional' };
const B = { id: 'b', name: 'Pterional, alternative' };
/** An alternative has the same ids for its steps, under other names and at other places. */
const openA = { id: 'a', stages: [{ id: 's1', name: 'Incision' }, { id: 's2', name: 'Craniotomy' }] };
const openB = { id: 'b', stages: [{ id: 's1', name: 'Incision' }, { id: 's3', name: 'Burr hole' }, { id: 's2', name: 'Much larger craniotomy' }] };
const comment = { plan_id: 'a', stage_id: 's2', point };

describe('the place of a comment', () => {
  it('names the step of the plan it was written about', () => {
    expect(commentPlace(comment, openA, [A, B], true)).toEqual({ text: `Step 2, Craniotomy · ${formatPoint(point)}`, lost: null, planId: null, stageId: 's2' });
  });

  it('names another plan without a step of the open one', () => {
    expect(commentPlace(comment, openB, [A, B], true)).toEqual({ text: `Pterional · ${formatPoint(point)}`, lost: null, planId: 'a', stageId: 's2' });
  });

  it('says that the plan was deleted, and leads only to the point', () => {
    expect(commentPlace(comment, openB, [B], true)).toEqual({ text: formatPoint(point), lost: 'About a plan that was deleted', planId: null, stageId: null });
    expect(commentPlace({ plan_id: 'a', stage_id: 's2' }, openB, [B], true)).toEqual({ text: null, lost: 'About a plan that was deleted', planId: null, stageId: null });
    // The list of plans can be older than the comment.
    expect(commentPlace(comment, openB, [B], false).lost).toBeNull();
  });

  it('says that the step was deleted', () => {
    const shorter = { id: 'a', stages: openA.stages.slice(0, 1) };
    expect(commentPlace(comment, shorter, [A], true)).toEqual({ text: formatPoint(point), lost: 'About a step that no longer exists', planId: null, stageId: null });
  });

  it('claims nothing for comments without a plan', () => {
    expect(commentPlace(null, openA, [A], true)).toEqual({ text: null, lost: null, planId: null, stageId: null });
    expect(commentPlace({ point }, openA, [A], true)).toEqual({ text: formatPoint(point), lost: null, planId: null, stageId: null });
    expect(commentPlace({ stage_id: 's9' }, openA, [A], true).lost).toBeNull();
  });
});
