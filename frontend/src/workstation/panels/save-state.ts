/** What the save button says and does: one state for the plan and the masks, which are stored separately. */
import { formatDateTime } from '@/lib/format';
import type { SaveStatus } from '../state/plan';

export interface SaveFacts {
  plan: { status: SaveStatus; savedAt: string | null; saveError: string | null; retrying: boolean };
  /** `failure`: why the last attempt failed that is made again. `refused`: edits that wait for the user. `error`: either of them in words. */
  masks: { saving: boolean; unsaved: boolean; error: string | null; failure: string | null; refused: boolean };
  /** Why the case can only be viewed since it was opened */
  ended: string | null;
  readOnly: boolean;
  /** Whether something of the plan is not stored */
  unsaved: boolean;
}
export interface SaveState {
  mark: 'saved' | 'dirty' | 'saving' | 'failed' | 'conflict' | 'view';
  text: string;
  description: string;
  /** What a click does: store, decide about the plan, go to the mask that waits for a decision, or ask again what the person may do */
  act: 'save' | 'decide' | 'mask' | 'access' | null;
}

/** Everything is stored within half a minute, unless something is in the way. */
export const USUAL_MS = 30_000;
/** Whether something is not stored that should be: what is left of the state where there is no room for the save button */
export const needsNote = ({ mark }: Pick<SaveState, 'mark'>, late: boolean): boolean => mark === 'failed' || mark === 'conflict' || (late && isWaiting({ mark }));
export const isWaiting = ({ mark }: Pick<SaveState, 'mark'>): boolean => mark === 'dirty' || mark === 'saving';

/** Only what is really tried again is promised to be saved. */
export function saveState({ plan, masks, ended, readOnly, unsaved }: SaveFacts): SaveState {
  if (readOnly) {
    if (ended && (unsaved || masks.unsaved)) {
      return { mark: 'failed', text: 'Not saved', description: `${ended} What is not stored stays here as long as this page is open. Click to check whether you may change the case again.`, act: 'access' };
    }
    return { mark: 'view', text: 'View only: changes are not saved', description: ended ?? 'You can view this case but not change it.', act: null };
  }
  const refused = (why: string, retrying: boolean): SaveState => ({
    mark: 'failed',
    text: 'Not saved',
    description: `${why} Your work is kept here${retrying ? ' and saved as soon as possible. Click to try now.' : '. Nothing is stored until this is resolved. Click to try again.'}`.trim(),
    act: 'save',
  });
  if (plan.status === 'conflict') return { mark: 'conflict', text: 'Conflict', description: `${plan.saveError ?? 'This plan was changed elsewhere.'} Nothing is stored until you decide. Click to choose how to go on.`, act: 'decide' };
  if (plan.status === 'failed') return refused(plan.saveError ?? 'Saving failed.', plan.retrying);
  if (masks.failure) return refused(masks.failure, true);
  if (masks.refused) return { mark: 'failed', text: 'Not saved', description: masks.error ?? 'Edits of a segmentation wait for your decision.', act: 'mask' };
  if (plan.status === 'paused') return { mark: 'saving', text: 'Saving', description: 'This plan is being deleted. Nothing more of it is stored until that is done.', act: 'save' };
  if (plan.status === 'saving' || masks.saving) return { mark: 'saving', text: 'Saving', description: 'The plan is being stored.', act: 'save' };
  if (plan.status === 'dirty' || masks.unsaved) return { mark: 'dirty', text: 'Unsaved', description: 'Saved automatically in a few seconds. Click to save now.', act: 'save' };
  return { mark: 'saved', text: 'Saved', description: plan.savedAt ? `Last change stored ${formatDateTime(plan.savedAt)}.` : 'Nothing to store yet.', act: 'save' };
}
