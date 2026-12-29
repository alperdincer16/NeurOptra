import { describe, expect, it } from 'vitest';
import { isWaiting, needsNote, saveState, type SaveFacts } from './save-state';

const REFUSED = 'This plan does not exist, or you do not have access to it.';
const OFFLINE = 'The server cannot be reached. Check the connection.';
const facts = ({ plan, masks, ...rest }: { plan?: Partial<SaveFacts['plan']>; masks?: Partial<SaveFacts['masks']> } & Partial<Pick<SaveFacts, 'ended' | 'readOnly' | 'unsaved'>> = {}): SaveFacts => ({
  plan: { status: 'saved', savedAt: null, saveError: null, retrying: false, ...plan },
  masks: { saving: false, unsaved: false, error: null, failure: null, refused: false, ...masks },
  ended: null, readOnly: false, unsaved: false, ...rest,
});

describe('what the save button says', () => {
  it('promises to save only what is tried again', () => {
    const offline = saveState(facts({ plan: { status: 'failed', saveError: OFFLINE, retrying: true } }));
    expect(offline).toEqual({ mark: 'failed', text: 'Not saved', description: `${OFFLINE} Your work is kept here and saved as soon as possible. Click to try now.`, act: 'save' });
    const refused = saveState(facts({ plan: { status: 'failed', saveError: REFUSED } }));
    expect(refused.description).toBe(`${REFUSED} Your work is kept here. Nothing is stored until this is resolved. Click to try again.`);
    expect(saveState(facts({ masks: { unsaved: true, error: OFFLINE, failure: OFFLINE } })).description).toContain('saved as soon as possible');
  });

  it('leads to the segmentation whose edits wait for a decision, and promises nothing for them', () => {
    const error = '“Tumor” was changed elsewhere in the meantime. Select it in the list of segmentations to keep them as a new one or to discard them.';
    expect(saveState(facts({ masks: { unsaved: true, error, refused: true } }))).toEqual({ mark: 'failed', text: 'Not saved', description: error, act: 'mask' });
    // Another mask that is tried again goes first, and so does the plan.
    expect(saveState(facts({ masks: { unsaved: true, error: OFFLINE, failure: OFFLINE, refused: true } })).act).toBe('save');
    expect(saveState(facts({ plan: { status: 'conflict', saveError: 'This plan was deleted in the meantime.' }, masks: { unsaved: true, error, refused: true } })).act).toBe('decide');
  });

  it('says that access has ended and what became of the last changes', () => {
    const ended = 'This case is archived. Move it back to active to change it.';
    expect(saveState(facts({ readOnly: true, ended, unsaved: true, plan: { status: 'failed', saveError: ended } }))).toMatchObject({ text: 'Not saved', act: 'access' });
    expect(saveState(facts({ readOnly: true, ended, masks: { unsaved: true } }))).toMatchObject({ text: 'Not saved', act: 'access' });
    expect(saveState(facts({ readOnly: true, ended }))).toEqual({ mark: 'view', text: 'View only: changes are not saved', description: ended, act: null });
    // Whoever could never change the case has nothing to store.
    expect(saveState(facts({ readOnly: true, plan: { status: 'dirty' } })).mark).toBe('view');
  });

  it('says that the plan is being deleted, and not that somebody changed it', () => {
    const plan = { status: 'paused', saveError: 'This plan is being deleted.' } as const;
    expect(saveState(facts({ plan, unsaved: true }))).toEqual({ mark: 'saving', text: 'Saving', description: 'This plan is being deleted. Nothing more of it is stored until that is done.', act: 'save' });
    // Edits of a segmentation that could not be stored are still said.
    expect(saveState(facts({ plan, masks: { unsaved: true, error: OFFLINE, failure: OFFLINE } })).text).toBe('Not saved');
  });

  it('keeps the plain states', () => {
    expect(saveState(facts())).toMatchObject({ mark: 'saved', text: 'Saved', description: 'Nothing to store yet.' });
    expect(saveState(facts({ plan: { savedAt: '2026-03-01T10:00:00Z' } })).description).toContain('2026');
    expect(saveState(facts({ plan: { status: 'dirty' } })).text).toBe('Unsaved');
    expect(saveState(facts({ masks: { unsaved: true } })).text).toBe('Unsaved');
    expect(saveState(facts({ masks: { saving: true, unsaved: true } })).text).toBe('Saving');
  });
});

it('is said at the bottom while the bars are away, whenever something is not stored and does not go on by itself in the usual time', () => {
  const said = (change: Parameters<typeof facts>[0]) => [false, true].map((late) => needsNote(saveState(facts(change)), late));
  expect(said({ plan: { status: 'failed', saveError: OFFLINE, retrying: true } })).toEqual([true, true]);
  expect(said({ plan: { status: 'conflict' } })).toEqual([true, true]);
  expect(said({ masks: { unsaved: true, error: 'Changed elsewhere.', refused: true } })).toEqual([true, true]);
  expect(said({ readOnly: true, ended: 'This case is archived.', unsaved: true })).toEqual([true, true]);
  for (const waiting of [{ plan: { status: 'dirty' } }, { plan: { status: 'saving' } }, { masks: { unsaved: true } }] as const) {
    expect(isWaiting(saveState(facts(waiting)))).toBe(true);
    expect(said(waiting)).toEqual([false, true]);
  }
  for (const fine of [{}, { readOnly: true }]) expect(said(fine)).toEqual([false, false]);
});
