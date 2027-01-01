/** The questions about a conflict: what they say, and what the answers do. */
import { createElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCase } from '../state/case';
import { commitCorrection } from '../state/operations';
import { currentStage, usePlan } from '../state/plan';
import { closeWindow, note, open, otherPlan, startWorking, status, storedData } from '../state/saving.fixtures';
import { said, server, shape, they } from '../state/stand-in.fixtures';
import { save } from '../state/sync';
import { useUi } from '../state/ui';
import { Dialogs } from './dialogs';
import { markupOf, wordsOf } from './panel.fixtures';

type Made = ReactElement<{ children?: ReactNode; onClick?: () => void }>;
const stand = vi.hoisted(() => ({ made: [] as unknown[] }));
// The elements are kept as they are made, to press them.
vi.mock('react/jsx-dev-runtime', async (original) => {
  const real = await original<{ jsxDEV: (...given: unknown[]) => unknown }>();
  return { ...real, jsxDEV: (...given: unknown[]) => {
    const element = real.jsxDEV(...given);
    stand.made.push(element);
    return element;
  } };
});
vi.mock('@/lib/api/client', async (original) => (await import('../state/stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('../state/stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
// A dialog lies outside the page, which rendering to text leaves out.
vi.mock('@/components/ui', async (original) => ({
  ...(await import('../state/stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()),
  Dialog: ({ open: isOpen, title, description, footer, children }: { open: boolean; title: string; description: string; footer: ReactNode; children: ReactNode }) => (isOpen ? createElement('section', null, title, '|', description, '|', children, '|', footer) : null),
}));

beforeEach(startWorking);
afterEach(closeWindow);

const read = (): string => {
  stand.made.length = 0;
  return wordsOf(markupOf(createElement(Dialogs)));
};
async function press(words: string): Promise<void> {
  read();
  const button = (stand.made as Made[]).find(({ props }) => props.onClick && [props.children].flat().join('') === words);
  if (!button) throw new Error(`There is no button “${words}”: ${read()}`);
  button.props.onClick!();
  await vi.advanceTimersByTimeAsync(1000);
}
const shownShape = () => server.versions.get(currentStage().objects[0].version_id)?.shape;

describe('a correction of a surface that only the owner may change now', () => {
  beforeEach(async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    note('Mine');
    await commitCorrection('tumor', shape('corrected'), 'Smooth');
    they.reserve('tumor');
    await save();
  });

  it('can stay in the plan, and nobody is offered to replace the surface of the case', async () => {
    const words = read();
    expect(words).toContain('Your correction of “Tumor” cannot be stored in the case|Only the owner of the case may change this surface.');
    expect(words).not.toContain('Replace it with mine');
    await press('Keep it in this plan only');
    expect([status(), useUi.getState().dialog, server.current('tumor'), shownShape(), storedData().stages[0].notes]).toEqual(['saved', null, 'tumor', 'corrected', 'Mine']);
    expect(said).toEqual(['success: “Tumor” has your shape in this plan only']);
  });

  it('can be discarded without the rest', async () => {
    await press('Discard my correction');
    expect([status(), useUi.getState().dialog, server.current('tumor'), shownShape(), storedData().stages[0].notes]).toEqual(['saved', null, 'tumor', 'tumor', 'Mine']);
    expect(said).toEqual(['success: The plan shows the surface of the case for “Tumor”']);
  });
});

describe('a correction of a surface that somebody else has changed', () => {
  it('can still take the place of the other one', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('corrected'), 'Smooth');
    they.correct('tumor', 'theirs');
    await save();
    expect(read()).toContain('“Tumor” was also changed elsewhere|');
    await press('Replace it with mine');
    expect([status(), server.current('tumor'), said]).toEqual(['saved', 'corrected', ['success: Your correction of “Tumor” is stored']]);
  });
});

describe('a plan that was deleted elsewhere', () => {
  it('can be given up also when no other plan can be read', async () => {
    const id = await open(server.anatomy('tumor', 'Tumor'));
    const other = await otherPlan();
    Object.assign(server.plans.get(other)!.data.stages[0], { clips: null });
    useCase.setState((s) => ({ plans: [...s.plans, { ...s.plans[0], id: other, name: 'Plan 2' }] }));
    they.removePlan(id);
    note('Mine');
    await save();
    expect(read()).toContain('This plan was deleted|');
    await press('Discard mine');
    expect([usePlan.getState().meta.id, usePlan.getState().meta.name, status(), useUi.getState().dialog]).toEqual([null, 'Plan', 'saved', null]);
    expect(said.filter((text) => text.startsWith('error'))).toEqual(['error: No other plan could be opened (“Plan 2” cannot be opened. Parts of it are missing, or it was made with another version of NeurOptra. The stored plan has not been changed. “Plan 1” no longer exists, and its steps are not stored. A new plan is open instead.)']);
  });
});
