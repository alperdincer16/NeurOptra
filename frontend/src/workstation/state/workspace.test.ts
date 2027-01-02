/** Opening another plan, leaving the workstation and closing it: nothing goes without a question or a message. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { AuthState, PlanStage, Segmentation, Tractogram, Trajectory } from '@/lib/api/types';
import { endSession, useAuth } from '@/lib/auth';
import { heard } from '@/lib/history-steps';
import { leaveFor } from '@/lib/leaving';
import { scenePanes, slicePanes } from '../views/panes';
import type { ScenePane } from '../views/scene-pane';
import type { SlicePane } from '../views/slice-pane';
import { useAnalysis } from './analysis';
import { checkAccess, useCase } from './case';
import { useMaskEdit } from './masks';
import { makeSeries } from './masks.fixtures';
import { busy, commitCorrection, pending, useBusy } from './operations';
import { addVersion, changeStage, currentStage, usePlan } from './plan';
import { initialPlanData } from './plan-data';
import { closeWindow, craniotomy, names, networkDown, note, open, openWindow, otherPlan, planId, shown, shownVersion, startWorking, status, storedData } from './saving.fixtures';
import { asked, ME, memory, said, server, shape, THEM, they } from './stand-in.fixtures';
import { ensureStored, hasUnsaved, reloadPlan, save } from './sync';
import { setTractView, useTracts } from './tracts';
import { useUi } from './ui';
import { view } from './view';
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

/** Closes the workstation that a test has opened, once. */
let close: () => Promise<void> = async () => undefined;
async function shut(): Promise<void> {
  const now = close;
  close = async () => undefined;
  await now();
}

describe('opening the workstation', () => {
  beforeEach(openWindow);
  afterEach(shut);
  afterEach(() => slicePanes.clear());

  it.each(['a new plan', 'a stored plan'])('draws the slices again once it is known which image they show, without any mask, with %s', async (which) => {
    const skull = server.anatomy('skull', 'Skull');
    if (which === 'a stored plan') they.createPlan('Plan 1', initialPlanData([skull]));
    vi.spyOn(api.series, 'list').mockResolvedValueOnce([makeSeries([8, 8, 4], [1, 1, 5], { id: 'T1' })]);
    const layout = Promise.withResolvers<Record<string, unknown>>();
    vi.spyOn(api.cases, 'workspace').mockReturnValueOnce(layout.promise);
    const opening = openWorkspace('case', null, 'surgeon', new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10);
    expect(useCase.getState().status).toBe('ready');
    // The panes are on the page from here on. They draw what is chosen then: nothing yet.
    let drawn = view().seriesId;
    slicePanes.add({ invalidate: () => void (drawn = view().seriesId), invalidateOverlay: () => undefined } as unknown as SlicePane);
    expect(drawn).toBeNull();
    layout.resolve({});
    close = await opening;
    expect([view().seriesId, drawn]).toEqual(['T1', 'T1']);
  });

  const gone: [string, string | null, Record<string, unknown>, string][] = [
    ['in the address', 'gone', {}, 'The plan in the address does not exist'],
    ['that was open last', null, { planId: 'gone' }, 'The plan that was open last no longer exists'],
  ];
  it.each(gone)('takes the plan that was changed last when the one %s is gone, and says so', async (_which, planId, remembered, title) => {
    const data = initialPlanData([server.anatomy('skull', 'Skull')]);
    they.createPlan('Plan 1', data);
    they.save(they.createPlan('Plan 2', data).id);
    vi.spyOn(api.cases, 'workspace').mockResolvedValueOnce(remembered);
    close = await openWorkspace('case', planId, 'surgeon', new AbortController().signal);
    expect([usePlan.getState().meta.name, said]).toEqual(['Plan 2', [`warn: ${title} (“Plan 2”, the plan that was changed last, is open instead.)`]]);
  });
  it.each(gone)('starts a new plan when the one %s is gone and there is no other, and says so', async (_which, planId, remembered, title) => {
    vi.spyOn(api.cases, 'workspace').mockResolvedValueOnce(remembered);
    close = await openWorkspace('case', planId, 'surgeon', new AbortController().signal);
    expect([usePlan.getState().meta, said]).toMatchObject([{ id: null, name: 'Plan 1' }, [`warn: ${title} (A new plan is open instead.)`]]);
  });
});

describe('a stored plan that cannot be read', () => {
  /** A plan from before the server looked at what it is given: its step has no list of trajectories. */
  const damaged = (): string => {
    const data = initialPlanData([server.anatomy('skull', 'Skull')]);
    return they.createPlan('Old plan', { ...data, stages: data.stages.map(({ trajectories: _, ...stage }) => stage as PlanStage) }).id;
  };
  const WHY = '“Old plan” cannot be opened. Parts of it are missing, or it was made with another version of NeurOptra. The stored plan has not been changed.';
  afterEach(shut);

  it.each(['the plan that was open last', 'the plan in the address'])('does not keep anybody from the case: %s', async (which) => {
    openWindow();
    const id = damaged();
    const before = JSON.stringify(storedData(id));
    close = await openWorkspace('case', which === 'the plan in the address' ? id : null, 'surgeon', new AbortController().signal);
    expect([useCase.getState().status, usePlan.getState().meta, shown(), status()]).toMatchObject(['ready', { id: null, name: 'Plan 2' }, ['Skull'], 'saved']);
    expect(said).toEqual([`warn: The case is open without its last plan (${WHY})`]);
    note('Mine');
    await save();
    expect([planId() === id, storedData().stages[0].notes, server.plans.get(id)!.revision, JSON.stringify(storedData(id)) === before]).toEqual([false, 'Mine', 1, true]);
  });

  it('is not opened in place of another one', async () => {
    startWorking();
    const first = await open(server.anatomy('skull', 'Skull'));
    await expect(switchPlan(damaged())).rejects.toThrow(WHY);
    expect([planId(), shown()]).toEqual([first, ['Skull']]);
  });
});

describe('the picture for the case list', () => {
  /** The surfaces that each picture shows */
  const pictures: string[][] = [];
  /** Opens the workstation with the skull in the 3D view, and lets its first 12 seconds pass */
  async function begin(role = 'surgeon'): Promise<void> {
    openWindow();
    pictures.length = 0;
    const canvas = { getContext: () => ({ drawImage: () => undefined }), toBlob: (take: (blob: Blob) => void) => take(new Blob(['picture'])) };
    vi.stubGlobal('document', { ...document, createElement: () => canvas });
    let drawn: string[] = [];
    vi.spyOn(api.cases, 'saveThumbnail').mockImplementation(async () => void pictures.push(drawn));
    they.createPlan('Plan 1', initialPlanData([server.anatomy('skull', 'Skull')]));
    scenePanes.add({ source: null, invalidate: () => void (drawn = [...memory.keys()]), invalidateOverlay: () => undefined, snapshot: () => ({ width: 800, height: 500 }) } as unknown as ScenePane);
    close = await openWorkspace('case', null, role, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(12_100);
  }
  afterEach(shut);
  afterEach(() => {
    scenePanes.clear();
    useTracts.setState({ loaded: {}, errors: {}, views: {} });
  });
  const inMemory = (id: string) => void memory.set(id, shape(id));
  const after = async (ms: number): Promise<string[][]> => {
    await vi.advanceTimersByTimeAsync(ms);
    return pictures;
  };

  it('waits until the last surface is there, and is taken once', async () => {
    await begin();
    expect(await after(60_000)).toEqual([]);
    inMemory('skull-v1');
    expect(await after(3000)).toEqual([['skull-v1']]);
    expect(await after(60_000)).toEqual([['skull-v1']]);
  });

  it('waits for the fiber tracts, and not for what is hidden', async () => {
    const tract = (id: string) => ({ id, name: id }) as Tractogram;
    vi.spyOn(api.tractograms, 'list').mockResolvedValueOnce([tract('left'), tract('right')]);
    await begin();
    setTractView('right', { visible: false });
    changeStage('Hide', (stage) => ({ ...stage, objects: [...stage.objects, { ...stage.objects[0], mesh_id: 'tumor', version_id: 'tumor-v1', visible: false }] }));
    inMemory('skull-v1');
    expect(await after(60_000)).toEqual([]);
    useTracts.setState({ loaded: { left: { offsets: new Uint32Array(1), points: new Float32Array(0) } } });
    expect(await after(3000)).toEqual([['skull-v1']]);
  });

  it('is not taken by somebody who may only look at the case', async () => {
    await begin('viewer');
    inMemory('skull-v1');
    expect(await after(60_000)).toEqual([]);
  });
});

describe('what a plan takes over from the case when it is opened', () => {
  let id: string;
  afterEach(shut);
  beforeEach(async () => {
    openWindow();
    ({ id } = they.createPlan('Plan 1', initialPlanData([server.anatomy('skull', 'Skull')])));
    server.anatomy('tumor', 'Tumor'); // reconstructed since
    close = await openWorkspace('case', id, 'surgeon', new AbortController().signal);
    expect([shown(), status(), hasUnsaved(), writes()]).toEqual([['Skull', 'Tumor'], 'saved', false, []]);
  });
  const stored = () => names(storedData(id), server.list(null));

  it('is stored before the server works with the plan, once', async () => {
    expect(await ensureStored()).toBe(id);
    expect([stored(), status()]).toEqual([[['Skull', 'Tumor']], 'saved']);
    await ensureStored();
    expect([writes(), asked.requests, said]).toEqual([[`PUT /plans/${id}`], [], []]);
  });

  it('is stored in the version that somebody else has saved meanwhile, without a question', async () => {
    they.save(id);
    await ensureStored();
    expect([storedData(id).viewpoints.map(({ name }) => name), stored(), status(), useUi.getState().dialog]).toEqual([['Their view'], [['Skull', 'Tumor']], 'saved', null]);
  });

  it('is no reason to store anything when the workstation closes', async () => {
    await shut();
    expect([writes(), said]).toEqual([[], []]);
  });

  it('is nothing to ask about or to report as lost when it could not be stored', async () => {
    server.state.before = (request) => (request.startsWith('PUT ') ? networkDown() : undefined);
    await expect(ensureStored()).rejects.toThrow();
    expect(await leaveWorkspace()).toBe(true);
    await shut();
    expect([asked.requests, said]).toEqual([[], []]);
  });

  it('is asked about together with a change of the user', async () => {
    server.state.before = (request) => (request.startsWith('PUT ') ? networkDown() : undefined);
    await expect(ensureStored()).rejects.toThrow();
    note('Mine');
    expect(await leaveWorkspace()).toBe(false);
    expect(asked.requests).toHaveLength(1);
  });
});

it('compares the paths again when a fiber tract was added or deleted', async () => {
  openWindow();
  they.createPlan('Plan 1', initialPlanData([server.anatomy('skull', 'Skull')]));
  close = await openWorkspace('case', null, 'surgeon', new AbortController().signal);
  const path = { id: 'path', name: 'Approach', visible: true, points: [[0, 0, 0], [0, 0, 50]], corridor: { shape: 'none' } } as unknown as Trajectory;
  changeStage('Path', (stage) => ({ ...stage, trajectories: [path] }));
  await vi.advanceTimersByTimeAsync(1000);
  const before = useAnalysis.getState().results.path;
  expect(before).toBeDefined();
  useCase.setState({ tractograms: [{ id: 'cst', name: 'Corticospinal tract', version: 1, color: '#ffffff' } as unknown as Tractogram] });
  await vi.advanceTimersByTimeAsync(1000);
  expect(useAnalysis.getState().results.path.key).not.toBe(before.key);
  useCase.setState({ tractograms: [] });
  await vi.advanceTimersByTimeAsync(1000);
  expect(useAnalysis.getState().results.path.key).toBe(before.key);
  await shut();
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

  it('says so when the server takes the changes and does not answer, and goes when it does', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    note('Mine');
    const { arrived, release } = server.hold(`PUT /plans/${id}`, 'after');
    const message = vi.spyOn(toast, 'warn');
    const leaving = leaveWorkspace();
    await arrived;
    await vi.advanceTimersByTimeAsync(14_000);
    expect(said).toEqual([]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(said).toEqual(['warn: The server has not answered yet (Your latest changes are not confirmed as stored. You leave as soon as they are. To leave without them, close this tab.)']);
    release();
    expect([await leaving, message.mock.calls[0][1]!.signal!.aborted, asked.requests]).toEqual([true, true, []]);
  });

  it('does not say that while the person thinks about a question', async () => {
    await open(server.anatomy('skull', 'Skull'));
    note('Mine');
    refuseSaving();
    const answer = Promise.withResolvers<boolean>();
    asked.answer = () => answer.promise;
    const leaving = leaveWorkspace();
    await vi.advanceTimersByTimeAsync(16_000);
    expect([asked.requests.length, said.filter((message) => message.includes('not answered'))]).toEqual([1, []]);
    answer.resolve(false);
    expect(await leaving).toBe(false);
  });

  it('needs no answer any more once everything is stored: the question closes, and the person leaves', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    note('Mine');
    refuseSaving();
    asked.answer = () => new Promise(() => undefined);
    const leaving = leaveWorkspace();
    await vi.advanceTimersByTimeAsync(100);
    expect(asked.requests.map(({ title }) => title)).toEqual(['“Plan 1” is not saved']);
    // The connection is back, and saving is tried again by itself.
    server.state.before = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect([await leaving, storedData(id).stages[0].notes, asked.requests.length]).toEqual([true, 'Mine', 1]);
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

describe('the Back button of the browser', () => {
  const PAGE = 'https://neuroptra.test/cases/case';
  let entries: { url: string; state: unknown }[];
  let at: number;
  /** The router heard of a step in the history: it takes the workstation away then. */
  const router = vi.fn();
  /** What a press of Back or Forward does. lib/history-steps.ts hears of it before the router. */
  function go(steps: number): void {
    at += steps;
    window.location.href = entries[at].url;
    let stopped = false;
    heard({ state: entries[at].state, stopImmediatePropagation: () => void (stopped = true) } as unknown as PopStateEvent);
    if (!stopped) router(entries[at].url);
  }
  const settled = () => vi.advanceTimersByTimeAsync(100);
  let id: string;
  afterEach(shut);
  beforeEach(async () => {
    openWindow();
    server.anatomy('skull', 'Skull');
    router.mockReset();
    Object.assign(window.history, {
      state: { page: 'workstation' },
      pushState: (state: unknown, _title: string, url: URL) => {
        entries = [...entries.slice(0, at + 1), { state, url: String(url) }];
        at += 1;
        window.location.href = String(url);
      },
      back: () => setTimeout(() => go(-1)),
    });
    ({ id, close } = await openCase());
    [entries, at] = [[{ url: PAGE, state: { page: 'case' } }, { url: window.location.href, state: { page: 'workstation' } }], 1];
  });
  const cannotStore = (): void => void (server.state.before = (request) => (request.startsWith('PUT ') ? networkDown() : undefined));

  it('leaves at once when everything is stored', async () => {
    go(-1);
    expect(router.mock.calls).toEqual([[PAGE]]);
    await shut();
    expect([writes(), asked.requests, said]).toEqual([[], [], []]);
    // The next page has nothing to do with it.
    useBusy.setState({ label: 'Smoothing' });
    go(1);
    expect(router).toHaveBeenCalledTimes(2);
  });

  it('stores what is there before the workstation goes, with the last strokes, and asks nothing then', async () => {
    note('Mine');
    holdStrokes();
    go(-1);
    expect([router.mock.calls, window.location.href]).toEqual([[], `${PAGE}/workstation?plan=${id}`]);
    await settled();
    expect([router.mock.calls, window.location.href]).toEqual([[[PAGE]], PAGE]);
    const [stage] = storedData(id).stages;
    expect([stage.notes, server.versions.get(stage.objects[0].version_id)!.shape, asked.requests, said]).toEqual(['Mine', 'drilled', [], []]);
  });

  it('asks when the plan cannot be stored, and stays unless the changes may go', async () => {
    note('Mine');
    cannotStore();
    go(-1);
    await settled();
    expect(asked.requests).toEqual([{ title: '“Plan 1” is not saved', body: 'The server cannot be reached. Check the connection. If you go on, the changes since it was last saved are lost.', confirmLabel: 'Discard changes', danger: true }]);
    expect([router.mock.calls, entries[at], currentStage().notes, hasUnsaved()]).toEqual([[], { url: `${PAGE}/workstation?plan=${id}`, state: { page: 'workstation' } }, 'Mine', true]);
    asked.answer = true;
    go(-1);
    await settled();
    expect([router.mock.calls, entries[at].url, asked.requests.length]).toEqual([[[PAGE]], PAGE, 2]);
    await shut();
    expect(said).toEqual([]);
  });

  it('has company: a link in a message waits for the same, and goes at once where no case is open', async () => {
    const go = vi.fn();
    note('Mine');
    await leaveFor(go);
    expect([go.mock.calls.length, storedData(id).stages[0].notes, asked.requests]).toEqual([1, 'Mine', []]);
    note('Later');
    cannotStore();
    await leaveFor(go);
    expect([go.mock.calls.length, asked.requests.length, currentStage().notes]).toEqual([1, 1, 'Later']);
    asked.answer = true;
    await leaveFor(go);
    expect(go).toHaveBeenCalledTimes(2);
    await shut();
    await leaveFor(go);
    expect([go.mock.calls.length, asked.requests.length]).toEqual([3, 2]);
  });

  it('asks about edits of segmentations that are not stored, once, however often it is pressed', async () => {
    useCase.setState({ segmentations: [{ id: 's1', name: 'Tumor' } as Segmentation] });
    useMaskEdit.setState({ unsaved: { s1: true }, conflicts: { s1: 2 }, error: '“Tumor” was changed elsewhere in the meantime.' });
    const answered = Promise.withResolvers<boolean>();
    asked.answer = () => answered.promise;
    go(-1);
    await settled();
    go(-1);
    await settled();
    expect([asked.requests.map(({ title }) => title), router.mock.calls, useMaskEdit.getState().unsaved]).toEqual([['Edits of “Tumor” are not saved'], [], { s1: true }]);
    answered.resolve(true);
    await settled();
    expect([router.mock.calls, entries[at].url, useMaskEdit.getState().unsaved]).toEqual([[[PAGE]], PAGE, {}]);
    await shut();
    expect(said).toEqual([]);
  });

  it('asks nothing while the page waits out of sight for somebody to sign in, and is free once everything is stored', async () => {
    note('Mine');
    server.state.before = () => new ApiError(401, 'session_expired', 'Your session has ended. Sign in to continue.');
    useAuth.setState({ covered: true });
    go(-1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect([asked.requests, router.mock.calls, entries[at].url]).toEqual([[], [], `${PAGE}/workstation?plan=${id}`]);
    server.state.before = null;
    useAuth.setState({ covered: false });
    await settled();
    expect([storedData(id).stages[0].notes, asked.requests, router.mock.calls]).toEqual(['Mine', [], []]);
    go(-1);
    await settled();
    expect([asked.requests, router.mock.calls]).toEqual([[], [[PAGE]]]);
  });

  it('asks nothing of its own while the link to the case asks, and leaves the way to it', async () => {
    note('Mine');
    cannotStore();
    const answered = Promise.withResolvers<boolean>();
    asked.answer = () => answered.promise;
    const byLink = leaveWorkspace();
    await settled();
    go(-1);
    await settled();
    expect([asked.requests.length, router.mock.calls, entries[at].url]).toEqual([1, [], `${PAGE}/workstation?plan=${id}`]);
    answered.resolve(true);
    expect(await byLink).toBe(true);
    await settled();
    expect([router.mock.calls, entries[at].url]).toEqual([[], `${PAGE}/workstation?plan=${id}`]);
  });

  it('waits for a calculation like the link does', async () => {
    const { done, finish } = calculate();
    go(-1);
    await settled();
    expect([said, router.mock.calls]).toEqual([['info: Please wait (“Smoothing” is still running.)'], []]);
    finish();
    await done;
    go(-1);
    await settled();
    expect([storedData(id).stages[0].notes, router.mock.calls]).toEqual(['The result', [[PAGE]]]);
  });

  it('leads back to the plan that is open now, also after another one was chosen', async () => {
    const other = await otherPlan();
    expect(await switchPlan(other)).toBe(true);
    note('Mine');
    cannotStore();
    go(-1);
    await settled();
    expect([window.location.href, planId()]).toEqual([`${PAGE}/workstation?plan=${other}`, other]);
    asked.answer = true;
    expect(await leaveWorkspace()).toBe(true);
  });
});

describe('a session that ends while work is not stored', () => {
  const ANSWER = { user: ME, status: 'authenticated', idle_timeout_seconds: 1800, expires_at: null, csrf_token: 'x' } as unknown as AuthState;
  const signedOut = () => void (server.state.before = () => new ApiError(401, 'session_expired', 'Your session has ended. Sign in again to continue.'));
  let id: string;
  beforeEach(async () => {
    openWindow();
    useAuth.setState({ auth: ANSWER, covered: false, ended: null });
    server.anatomy('skull', 'Skull');
    ({ id, close } = await openCase());
  });
  afterEach(async () => {
    server.state.before = null;
    await shut();
    useAuth.setState({ covered: false });
  });

  it('keeps the page out of sight, and stores the work when the same person is back', async () => {
    note('An hour of work');
    signedOut();
    await save();
    endSession('expired');
    expect(useAuth.getState()).toMatchObject({ covered: true, auth: { user: ME } });
    server.state.before = null;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(storedData(id).stages[0].notes).toBe('First');
    useAuth.getState().apply(ANSWER);
    await vi.advanceTimersByTimeAsync(100);
    expect([storedData(id).stages[0].notes, status(), said]).toEqual(['An hour of work', 'saved', []]);
  });

  it('stores nothing in the name of somebody else, and tells them nothing of it', async () => {
    const before = server.plans.get(id)!.revision;
    note('An hour of work');
    signedOut();
    await save();
    endSession('expired');
    server.state.before = null;
    useAuth.getState().apply({ ...ANSWER, user: THEM } as never);
    await vi.advanceTimersByTimeAsync(600_000);
    await shut();
    expect([server.plans.size, server.plans.get(id)!.revision, storedData(id).stages[0].notes, said]).toEqual([1, before, 'First', []]);
  });

  it('lets a person who was leaving go without a question when they are back', async () => {
    note('An hour of work');
    server.state.before = () => {
      endSession('expired');
      return new ApiError(401, 'session_expired', 'Your session has ended. Sign in again to continue.');
    };
    const leaving = leaveWorkspace();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(asked.requests).toEqual([]);
    server.state.before = null;
    useAuth.getState().apply(ANSWER);
    await vi.advanceTimersByTimeAsync(100);
    expect([await leaving, storedData(id).stages[0].notes, asked.requests]).toEqual([true, 'An hour of work', []]);
  });

  it('closes a question about the work when somebody else has signed in', async () => {
    note('An hour of work');
    server.state.before = (request) => (request.startsWith('PUT ') ? networkDown() : undefined);
    asked.answer = () => new Promise(() => undefined);
    const leaving = leaveWorkspace();
    await vi.advanceTimersByTimeAsync(100);
    expect(asked.requests).toHaveLength(1);
    endSession('expired');
    server.state.before = null;
    useAuth.getState().apply({ ...ANSWER, user: THEM } as never);
    expect([await leaving, storedData(id).stages[0].notes, asked.requests.length]).toEqual([true, 'First', 1]);
  });

  it('ends like any other when everything is stored, or when the person has signed out', () => {
    endSession('expired');
    expect(useAuth.getState()).toMatchObject({ covered: false, ended: 'expired', auth: { status: 'anonymous', user: null } });
    useAuth.setState({ auth: ANSWER, ended: null });
    note('An hour of work');
    endSession('signed_out');
    expect(useAuth.getState()).toMatchObject({ covered: false, ended: 'signed_out', auth: { status: 'anonymous' } });
  });
});

describe('closing the workstation', () => {
  beforeEach(() => {
    openWindow();
    server.anatomy('skull', 'Skull');
  });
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

  it('stores first when the page opens the case again in the same moment, as after a change of the role', async () => {
    const first = new AbortController();
    const opened = openWorkspace('case', null, 'surgeon', first.signal);
    await opened;
    note('First');
    await save();
    note('Second');
    // The page runs every clean-up and then every effect.
    first.abort();
    void opened.then((close) => close());
    const close = await openWorkspace('case', null, 'resident', new AbortController().signal);
    expect([storedData().stages[0].notes, currentStage().notes, useCase.getState().status, said]).toEqual(['Second', 'Second', 'ready', []]);
    await close();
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
    expect(said).toEqual(['warn: Your version of “Plan 1” was kept as a new plan (This plan was saved elsewhere in the meantime. The new plan is called “Plan 1, my version”.)']);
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

  it('keeps a correction that only the owner may give to the case in the plan', async () => {
    const { id, close } = await openCase();
    await commitCorrection('skull', shape('mine'), 'Smooth');
    they.reserve('skull');
    await close();
    expect([server.current('skull'), server.versions.get(storedData(id).stages[0].objects[0].version_id)!.shape]).toEqual(['skull', 'mine']);
    expect(said).toEqual(['warn: Your correction of “Skull” is in this plan only (Only the owner of the case may change this surface. The case keeps the surface it has.)']);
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

  it('takes that back as soon as the case can be changed again', async () => {
    const { close } = await openCase();
    const message = vi.spyOn(toast, 'error');
    note('Mine');
    server.state.archived = true;
    await vi.advanceTimersByTimeAsync(10_000);
    const signal = message.mock.calls[0][2]!.signal!;
    expect([message.mock.calls.length, signal.aborted]).toEqual([1, false]);
    server.state.archived = false;
    await checkAccess();
    expect([useCase.getState().readOnly, signal.aborted]).toEqual([false, true]);
    await close();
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
