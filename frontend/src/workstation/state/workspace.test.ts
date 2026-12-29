/** Opening another plan, leaving the workstation and closing it: nothing goes without a question or a message. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Segmentation } from '@/lib/api/types';
import { useCase } from './case';
import { useMaskEdit } from './masks';
import { busy, commitCorrection, pending, useBusy } from './operations';
import { addVersion, changeStage, currentStage, usePlan } from './plan';
import { closeWindow, craniotomy, networkDown, note, open, openWindow, otherPlan, planId, shown, shownVersion, startWorking, status, storedData } from './saving.fixtures';
import { asked, memory, said, server, shape, they } from './stand-in.fixtures';
import { hasUnsaved, reloadPlan, save } from './sync';
import { useUi } from './ui';
import { leaveWorkspace, openWorkspace, switchPlan } from './workspace';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));

afterEach(closeWindow);

const writes = () => server.state.requests.filter((request) => !request.startsWith('GET'));
/** Strokes of a drill that are not written to the plan yet */
function holdStrokes(): void {
  const finish = async () => {
    pending.current = null;
    const id = await addVersion('skull', shape('drilled'), { kind: 'simulated', label: 'Drill', parent: 'skull-v1' });
    changeStage('Drill', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, version_id: id } : o)) }));
  };
  pending.current = { finish, drop: () => void (pending.current = null) };
}
/** A calculation that writes its result into the open plan when it is let through */
function calculate(): { done: Promise<void>; finish: () => void } {
  const result = Promise.withResolvers<void>();
  const done = (async () => {
    const ended = await busy('Smoothing', async () => {
      await result.promise;
      return true;
    });
    if (ended) note('The result');
  })();
  return { done, finish: () => result.resolve() };
}

describe('opening another plan', () => {
  beforeEach(startWorking);

  it('stores what is changed while the other one is on its way', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    const loading = server.hold(`GET /plans/${other}`);
    const switching = switchPlan(other);
    await loading.arrived;
    note('Written meanwhile');
    loading.release();
    expect(await switching).toBe(true);
    expect(storedData(first).stages[0].notes).toBe('Written meanwhile');
    expect([planId(), currentStage().notes, asked.requests]).toEqual([other, '', []]);
  });

  it('finishes strokes that a tool still holds back, in the plan they were made in', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    holdStrokes();
    expect(await switchPlan(other)).toBe(true);
    expect(server.versions.get(storedData(first).stages[0].objects[0].version_id)!.shape).toBe('drilled');
    expect([shownVersion('skull'), pending.current]).toEqual(['skull-v1', null]);
    expect(server.plans.get(other)!.revision).toBe(1);
  });

  it('stays while a calculation is running, also one that began while the other plan was on its way', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    const loading = server.hold(`GET /plans/${other}`);
    const switching = switchPlan(other);
    await loading.arrived;
    const calculation = calculate();
    loading.release();
    expect(await switching).toBe(false);
    expect(said).toEqual(['info: Please wait (“Smoothing” is still running.)']);
    calculation.finish();
    await calculation.done;
    expect([planId(), currentStage().notes]).toEqual([first, 'The result']);
    // Nothing of it is in the other plan, which opens now.
    expect(await switchPlan(other)).toBe(true);
    expect([storedData(first).stages[0].notes, currentStage().notes]).toEqual(['The result', '']);
  });

  it('stays when a calculation begins after the user has given the changes up', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    note('Mine');
    server.state.before = (request) => (request.startsWith('PUT ') ? networkDown() : undefined);
    let calculation: ReturnType<typeof calculate> | null = null;
    asked.answer = () => {
      // A save that is under way has to end first. The next calculation is begun meanwhile.
      calculation = calculate();
      return true;
    };
    expect(await switchPlan(other)).toBe(false);
    calculation!.finish();
    await calculation!.done;
    expect([planId(), currentStage().notes]).toEqual([first, 'The result']);
  });

  it('asks again about what is done after the user has given the changes up', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    const failing = (request: string) => (request === `PUT /plans/${first}` ? networkDown() : undefined);
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    server.state.before = failing;
    const answers = [true, false];
    const answered = Promise.withResolvers<void>();
    let saving!: ReturnType<typeof server.hold>;
    asked.answer = async () => {
      if (answers.length === 2) {
        // Saving is tried again while the question is open.
        saving = server.hold(`PUT /plans/${first}`);
        void save();
        await saving.arrived;
        answered.resolve();
      }
      return answers.shift()!;
    };
    const switching = switchPlan(other);
    await answered.promise;
    await vi.advanceTimersByTimeAsync(1);
    note('Since then');
    server.state.before = failing;
    saving.release(networkDown());
    expect(await switching).toBe(false);
    expect([asked.requests.length, planId(), currentStage().notes]).toEqual([2, first, 'Since then']);
    server.state.before = null;
    await save();
    expect([status(), storedData(first).stages[0].notes, server.current('skull')]).toEqual(['saved', 'Since then', 'smoothed']);
  });

  it('takes corrections back before the plan opens that was chosen while the question was open', async () => {
    const first = await open(server.anatomy('tumor', 'Tumor'), server.anatomy('skull', 'Skull'));
    const [second, third] = [await otherPlan(), await otherPlan()];
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    asked.answer = true;
    let restoring!: ReturnType<typeof server.hold>;
    server.state.before = (request) => {
      if (request !== `PUT /plans/${first}`) return undefined;
      restoring = server.hold('POST /meshes/tumor/restore');
      return networkDown();
    };
    const earlier = switchPlan(second);
    await vi.advanceTimersByTimeAsync(10);
    await restoring.arrived;
    const later = switchPlan(third);
    await vi.advanceTimersByTimeAsync(10);
    expect(planId()).toBe(first);
    restoring.release();
    expect([await earlier, await later, planId()]).toEqual([false, true, third]);
    expect([server.current('tumor'), server.current('skull'), asked.requests.length, said]).toEqual(['tumor', 'skull', 1, []]);
  });

  it('opens the plan that was chosen last, whichever arrives first', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const [second, third] = [await otherPlan(), await otherPlan()];
    const loading = server.hold(`GET /plans/${second}`);
    const earlier = switchPlan(second);
    await loading.arrived;
    expect(await switchPlan(third)).toBe(true);
    loading.release();
    expect(await earlier).toBe(false);
    expect(planId()).toBe(third);
    expect(first).not.toBe(third);
    expect(window.location.href).toContain(`plan=${third}`);
  });

  it('leaves everything as it is when the other one cannot be loaded', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    they.removePlan(other);
    note('Mine');
    await expect(switchPlan(other)).rejects.toThrow('This plan does not exist');
    expect([planId(), currentStage().notes, shown(), status()]).toEqual([first, 'Mine', ['Skull'], 'dirty']);
  });

  it('neither stores nor asks for a plan that is given up on purpose, and keeps its results out of the next one', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    note('Mine');
    holdStrokes();
    const switching = switchPlan(other, undefined, { discard: true });
    const calculation = calculate();
    await vi.advanceTimersByTimeAsync(100);
    calculation.finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(await switching).toBe(true);
    await calculation.done;
    expect([planId(), currentStage().notes, shownVersion('skull')]).toEqual([other, '', 'skull-v1']);
    expect(storedData(first).stages[0].notes).toBe('');
    expect([writes(), asked.requests, status()]).toEqual([[], [], 'saved']);
  });

  it('keeps strokes and results of the version that is discarded out of the one by somebody else', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    they.save(id, (data) => ({ ...data, stages: data.stages.map((stage) => ({ ...stage, notes: 'Theirs' })) }));
    note('Mine');
    await save();
    expect(status()).toBe('conflict');
    holdStrokes();
    const calculation = calculate();
    const reloading = reloadPlan();
    await vi.advanceTimersByTimeAsync(1000);
    calculation.finish();
    await vi.advanceTimersByTimeAsync(1000);
    await reloading;
    expect([currentStage().notes, shownVersion('skull'), pending.current, status()]).toEqual(['Theirs', 'skull-v1', null, 'saved']);
  });

  it('waits for strokes that are being written already when their version is discarded', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    they.save(id, (data) => ({ ...data, stages: data.stages.map((stage) => ({ ...stage, notes: 'Theirs' })) }));
    note('Mine');
    await save();
    expect(status()).toBe('conflict');
    // The tool cannot drop them any more.
    const computed = Promise.withResolvers<void>();
    const writing = computed.promise.then(async () => {
      const cut = await addVersion('skull', shape('drilled'), { kind: 'simulated', label: 'Drill', parent: 'skull-v1' });
      changeStage('Drill', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: cut })) }));
      pending.current = null;
    });
    pending.current = { finish: () => writing, drop: () => undefined };
    const reloading = reloadPlan();
    await vi.advanceTimersByTimeAsync(1000);
    computed.resolve();
    await Promise.all([reloading, writing]);
    expect([currentStage().notes, shownVersion('skull'), status()]).toEqual(['Theirs', 'skull-v1', 'saved']);
  });

  it('starts a new plan with the anatomy alone, also after the last plan with a bone flap was deleted', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    await craniotomy();
    await save();
    expect(shown()).toEqual(['Skull', 'Bone flap']);
    they.removePlan(first);
    expect(await switchPlan(null, undefined, { discard: true })).toBe(true);
    expect([shown(), shownVersion('skull')]).toEqual([['Skull'], 'skull-v1']);
    note('A fresh start');
    await save();
    expect([status(), storedData().stages[0].objects.map((o) => o.mesh_id)]).toEqual(['saved', ['skull']]);
  });

  it('says which steps miss structures, and does not store the plan because of it', async () => {
    const skull = server.anatomy('skull', 'Skull');
    const tumor = server.anatomy('tumor', 'Tumor');
    await open(skull, tumor);
    const other = await otherPlan();
    they.removeMesh('tumor');
    expect(await switchPlan(other)).toBe(true);
    expect(shown()).toEqual(['Skull']);
    expect(said).toEqual([`warn: Structures of this plan are missing (They are no longer in the case. Steps that showed them: “${currentStage().name}”. The stored plan has not been changed.)`]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([status(), writes(), storedData(other).stages[0].objects.map((o) => o.mesh_id)]).toEqual(['saved', [], ['skull', 'tumor']]);
  });
});

describe('leaving the workstation', () => {
  beforeEach(startWorking);
  const refuseSaving = (): void => void (server.state.before = (request) => (request.startsWith('PUT ') ? networkDown() : undefined));

  it('stores first, with the last strokes, and does not ask then', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    note('Mine');
    holdStrokes();
    expect(await leaveWorkspace()).toBe(true);
    expect(asked.requests).toEqual([]);
    const [stage] = storedData(id).stages;
    expect([stage.notes, server.versions.get(stage.objects[0].version_id)!.shape]).toEqual(['Mine', 'drilled']);
  });

  it('asks when the plan cannot be stored, and stays unless the changes may go', async () => {
    await open(server.anatomy('skull', 'Skull'));
    note('Mine');
    refuseSaving();
    expect(await leaveWorkspace()).toBe(false);
    expect(asked.requests).toEqual([{ title: '“Plan 1” is not saved', body: 'The server cannot be reached. Check the connection. If you go on, the changes since it was last saved are lost.', confirmLabel: 'Discard changes', danger: true }]);
    expect([currentStage().notes, hasUnsaved()]).toEqual(['Mine', true]);
    asked.answer = true;
    expect(await leaveWorkspace()).toBe(true);
  });

  it('shows the versions to choose from when somebody else changed the plan', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    they.save(id);
    note('Mine');
    expect(await leaveWorkspace()).toBe(false);
    expect([useUi.getState().dialog, asked.requests]).toEqual(['conflict', []]);
  });

  it('asks about edits of segmentations that are not stored', async () => {
    await open(server.anatomy('skull', 'Skull'));
    useCase.setState({ segmentations: [{ id: 's1', name: 'Tumor' } as Segmentation] });
    const waiting = { unsaved: { s1: true as const }, conflicts: { s1: 'changed' as never }, error: '“Tumor” was changed elsewhere in the meantime.' };
    useMaskEdit.setState(waiting);
    expect(await leaveWorkspace()).toBe(false);
    expect(asked.requests).toEqual([{ title: 'Edits of “Tumor” are not saved', body: '“Tumor” was changed elsewhere in the meantime. If you go on, they are lost.', confirmLabel: 'Discard edits', danger: true }]);
    expect(useMaskEdit.getState().unsaved).toEqual({ s1: true });
    // Giving them up counts only when the workstation is really left.
    note('Mine');
    refuseSaving();
    asked.answer = ({ title }) => title.startsWith('Edits');
    expect(await leaveWorkspace()).toBe(false);
    expect(useMaskEdit.getState().unsaved).toEqual({ s1: true });
    asked.answer = true;
    expect(await leaveWorkspace()).toBe(true);
    expect(useMaskEdit.getState().unsaved).toEqual({});
  });
});

describe('closing the workstation', () => {
  beforeEach(() => {
    openWindow();
    server.anatomy('skull', 'Skull');
  });
  /** Opens the case like the page does, with a plan that is stored */
  async function openCase(): Promise<{ id: string; close: () => Promise<void> }> {
    const signal = new AbortController().signal;
    const start = await openWorkspace('case', null, 'surgeon', signal);
    note('First');
    await save();
    const id = planId();
    await start();
    const close = await openWorkspace('case', id, 'surgeon', signal);
    expect([planId(), status(), currentStage().notes]).toEqual([id, 'saved', 'First']);
    server.state.requests.length = 0;
    said.length = 0;
    return { id, close };
  }
  /** The notes of a plan when it is opened anew */
  const reopened = async (id: string) => {
    server.state.before = null;
    const close = await openWorkspace('case', id, 'surgeon', new AbortController().signal);
    const { notes } = currentStage();
    await close();
    return notes;
  };

  it('brings the bars back, so that the next case says whose it is', async () => {
    const { close } = await openCase();
    useUi.setState({ panesOnly: true, dialog: 'help' });
    await close();
    expect(useUi.getState()).toMatchObject({ panesOnly: false, dialog: null });
  });

  it('stores what is there, with the last strokes, and has nothing to say then', async () => {
    const { id, close } = await openCase();
    note('Mine');
    holdStrokes();
    await close();
    const [stage] = storedData(id).stages;
    expect([stage.notes, server.versions.get(stage.objects[0].version_id)!.shape, said]).toEqual(['Mine', 'drilled', []]);
  });

  it('keeps the work as a new plan when its own was changed or deleted by somebody else', async () => {
    const { id, close } = await openCase();
    they.save(id);
    note('Mine');
    await close();
    expect(said).toEqual(['warn: Your version of “Plan 1” was kept as a new plan (Somebody else saved this plan in the meantime. The new plan is called “Plan 1, my version”.)']);
    const [own] = [...server.plans.values()].filter((plan) => plan.id !== id);
    expect([own.name, own.data.stages[0].notes, storedData(id).stages[0].notes]).toEqual(['Plan 1, my version', 'Mine', 'First']);

    const again = await openWorkspace('case', own.id, 'surgeon', new AbortController().signal);
    expect(useUi.getState().dialog).toBeNull();
    they.removePlan(own.id);
    note('Mine, longer');
    said.length = 0;
    await again();
    expect(said).toEqual(['warn: Your version of “Plan 1, my version” was kept as a new plan (This plan was deleted in the meantime. The new plan is called “Plan 1, my version”.)']);
    expect([...server.plans.values()].map((plan) => plan.data.stages[0].notes)).toEqual(['First', 'Mine, longer']);
  });

  it('says what is lost when nothing can be stored', async () => {
    const { id, close } = await openCase();
    note('Mine');
    server.state.before = () => networkDown();
    await close();
    expect(said).toEqual(['error: “Plan 1” was not saved (The server cannot be reached. Check the connection. The changes since it was last saved are lost.)']);
    expect(await reopened(id)).toBe('First');
    expect(useUi.getState().dialog).toBeNull();
  });

  it('does not call a correction lost that the case has already', async () => {
    const { id, close } = await openCase();
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    server.state.before = (request) => (request === `PUT /plans/${id}` ? networkDown() : undefined);
    await close();
    expect(server.current('skull')).toBe('smoothed');
    expect(said).toEqual(['error: “Plan 1” was not saved (The server cannot be reached. Check the connection. The changes since it was last saved are lost, except your correction of “Skull”: the case has it already.)']);
  });

  it('says when it is open whether the case has a correction', async () => {
    const { close } = await openCase();
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    server.state.after = (request) => (request === 'POST /meshes/skull/versions' ? networkDown() : undefined);
    server.state.before = (request) => (request === 'GET /meshes/skull' ? networkDown() : undefined);
    await close();
    expect(said).toEqual(['error: “Plan 1” was not saved (The server cannot be reached. Check the connection. The changes since it was last saved are lost, except your correction of “Skull”: the case may have it already.)']);
  });

  it('says nothing more about changes that the user has given up', async () => {
    const { id, close } = await openCase();
    note('Mine');
    server.state.before = () => networkDown();
    asked.answer = true;
    expect(await leaveWorkspace()).toBe(true);
    server.state.before = null;
    server.state.requests.length = 0;
    await close();
    expect([said, writes()]).toEqual([[], []]);
    expect(await reopened(id)).toBe('First');
  });

  it('does not replace the correction of somebody else', async () => {
    const { close } = await openCase();
    they.correct('skull', 'theirs');
    await commitCorrection('skull', shape('mine'), 'Smooth');
    await close();
    expect(server.current('skull')).toBe('theirs');
    expect(said).toEqual(['warn: Your correction of “Skull” was not kept (It was changed elsewhere in the meantime, and the workstation was closed before you had chosen between the two.)']);
  });

  it('waits for a calculation that cannot be stopped, and stores its result', async () => {
    const { id, close } = await openCase();
    const calculation = calculate();
    const closing = close();
    await vi.advanceTimersByTimeAsync(1000);
    expect(useBusy.getState().label).toBe('Smoothing');
    calculation.finish();
    await vi.advanceTimersByTimeAsync(1000);
    await closing;
    expect(storedData(id).stages[0].notes).toBe('The result');
  });

  it('ends although a calculation never does', async () => {
    const { close } = await openCase();
    calculate();
    const closing = close();
    await vi.advanceTimersByTimeAsync(20_000);
    await closing;
    expect(useCase.getState().status).toBe('loading');
  });

  it('says once that the case can no longer be changed, and names what is not stored', async () => {
    const { close } = await openCase();
    note('Mine');
    server.state.archived = true;
    await vi.advanceTimersByTimeAsync(10_000);
    const why = 'This case is archived. Move it back to active to change it.';
    expect(said).toEqual([`error: Your changes are no longer saved (${why} Not stored: “Edit notes”. They stay here as long as this page is open.)`]);
    expect(useCase.getState().readOnly).toBe(true);
    said.length = 0;
    await close();
    expect(said).toEqual([`error: “Plan 1” was not saved (${why} The changes since it was last saved are lost.)`]);
  });

  it('is quiet for somebody who only looks', async () => {
    const { id, close } = await openCase();
    await close();
    server.state.permission = 'view';
    const look = await openWorkspace('case', id, 'surgeon', new AbortController().signal);
    expect(useCase.getState()).toMatchObject({ readOnly: true, ended: null });
    server.state.requests.length = 0;
    await look();
    expect([said, writes()]).toEqual([[], []]);
  });

  it('opens a plan that misses structures without storing it, and says so', async () => {
    const { id, close } = await openCase();
    await close();
    they.removeMesh('skull');
    memory.clear();
    const look = await openWorkspace('case', id, 'surgeon', new AbortController().signal);
    expect(said).toEqual([`warn: Structures of this plan are missing (They are no longer in the case. Steps that showed them: “${currentStage().name}”. The stored plan has not been changed.)`]);
    server.state.requests.length = 0;
    await vi.advanceTimersByTimeAsync(60_000);
    await look();
    expect(writes()).toEqual([]);
    expect(usePlan.getState().status).toBe('saved');
  });
});
