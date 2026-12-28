import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Case, Plan } from '@/lib/api/types';
import { useCase } from '../state/case';
import { changeStage, currentStage, openPlan, usePlan } from '../state/plan';
import { initialPlanData, insertStage } from '../state/plan-data';
import { startAutosave } from '../state/sync';
import { player } from './player';

/** What is sent to the server while steps are looked at */
const stored = vi.hoisted(() => [] as { id: string; revision: number }[]);
vi.mock('@/lib/api/client', async (original) => ({
  ...(await original<typeof import('@/lib/api/client')>()),
  api: {
    plans: {
      async save(id: string, body: { revision: number }) {
        stored.push({ id, revision: body.revision });
        return { id, case_id: 'case', name: 'Plan 1', revision: body.revision + 1, is_preferred: false, description: null, approach: null, updated_at: '', data: null };
      },
    },
  },
}));
vi.mock('../session', () => ({ hasSession: () => false, session: () => ({ meshes: { rename: () => undefined } }) }));

describe('going through the steps', () => {
  let stop: () => void = () => undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.stubGlobal('window', { location: { href: 'https://neuroptra.test/cases/case/workstation' }, history: { replaceState: () => undefined }, addEventListener: () => undefined, removeEventListener: () => undefined });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined });
    stored.length = 0;
    useCase.setState({ status: 'ready', case: { id: 'case' } as Case, readOnly: false, meshes: [], plans: [] });
    const first = initialPlanData([]);
    const data = insertStage(first, first.stages[0].id, 'Craniotomy', 'craniotomy');
    openPlan({ id: 'plan', case_id: 'case', name: 'Plan 1', description: null, approach: null, revision: 4, is_preferred: false, updated_at: '', data } as Plan, []);
    stop = startAutosave();
  });
  afterEach(() => {
    stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('stores nothing: looking at a step is not a change of the plan', async () => {
    const [first, second] = usePlan.getState().document.data.stages;
    expect(currentStage().id).toBe(second.id);
    player.show(first.id);
    expect(currentStage().id).toBe(first.id);
    expect(usePlan.getState().status).toBe('saved');
    player.show(second.id);
    // Well past the moment at which changes are saved by themselves
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stored).toEqual([]);
    expect(usePlan.getState()).toMatchObject({ status: 'saved', meta: { revision: 4 } });
    expect(currentStage().id).toBe(second.id);
  });

  it('leaves a change that is not saved yet to be saved', async () => {
    const [first] = usePlan.getState().document.data.stages;
    changeStage('Edit notes', (stage) => ({ ...stage, notes: 'Mine' }));
    player.show(first.id);
    expect(usePlan.getState().status).toBe('dirty');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stored).toEqual([{ id: 'plan', revision: 4 }]);
    expect(usePlan.getState()).toMatchObject({ status: 'saved', meta: { revision: 5 } });
  });
});
