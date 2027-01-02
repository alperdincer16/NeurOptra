import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast, useToasts } from '@/components/ui/feedback';
import type { StageKind } from '@/lib/api/types';
import { GeometryError } from '@/lib/geometry/contract';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes as joined } from '@/lib/geometry/parts';
import { connect, type WorkerLike } from '@/lib/geometry/rpc';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { translation } from '@/lib/vec';
import { watchCalls } from '../calculations';
import { live } from '../engine/live';
import { session } from '../session';
import '../tools/edit';
import { toolById } from '../tools/types';
import { editable, setSelection } from './edit';
import { addStep, openBench, place, scenePane, showStep, structure } from './edit.fixtures';
import { checkSurface, combineMeshes, mergeMeshes, restoreVersion, separateParts, separateRegion, smoothMesh } from './mesh-tools';
import { duplicateObject, removeObject, toggleIsolate } from './objects';
import { busy, commit, defineOperation, pending, placeInStep, runOperation, updateFollowing, useBusy } from './operations';
import { changeStage, currentStage, planData, undo } from './plan';
import { applyCut, previewCut } from './cut';
import { resect } from './surgery';
import { setOptions } from './tool-options';
import { setView, view } from './view';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const tumor = icosphere(10, 8);
const nodule = icosphere(4, 8, [30, 0, 0]);
/** Asks the geometry engine for a surface, and could go on without it */
const forgiving = defineOperation<{ id: string }>({
  type: 'test-forgiving', replayable: true,
  async run(context, { id }) {
    const mesh = await context.mesh(id);
    const smooth = await session().geometry.smooth(mesh, { method: 'taubin', iterations: 5, strength: 0.5 }).catch(() => mesh);
    return { label: 'Change', changes: [{ meshId: id, mesh: { ...smooth } }] };
  },
});

/** Works until it is told to refuse */
const reaching = Object.assign(defineOperation<{ id: string }>({
  type: 'test-reaching', replayable: true,
  async run(context, { id }) {
    if (reaching.refusal) throw reaching.refusal;
    return { label: 'Reach', changes: [{ meshId: id, mesh: { ...(await context.mesh(id)) } }] };
  },
}), { refusal: null as Error | null });

let asked: string[] = [];
/**
 * From here on the engine of the tools does not answer `method` any more, or nothing at all, as when
 * a calculation never ends. Its calls are counted, as in the workstation.
 */
function hang(method?: string): void {
  asked = [];
  const engine = session().geometry as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const worker = (): WorkerLike => {
    let hear = (_event: { data: unknown }): void => undefined;
    return {
      postMessage(message) {
        const { id, method: name, args } = message as { id: number; method: string; args: unknown[] };
        asked.push(name);
        if (method && name !== method) void engine[name](...args).then((result) => hear({ data: { id, ok: true, result } }));
      },
      terminate: () => undefined,
      addEventListener: (type: string, listener: typeof hear) => { if (type === 'message') hear = listener; },
    };
  };
  Object.assign(session(), { geometry: watchCalls(connect(worker)) });
}

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
  useToasts.setState({ items: [] });
  useBusy.setState({ label: null, stop: null });
});

describe('a calculation that the user waits for', () => {
  const erase = () => {
    setView({ tool: 'erase' });
    setOptions('erase', { radiusMm: 4 });
    const pane = scenePane([0, 0, 300], [0, 0, 0]);
    toolById('erase')!.down!(pane.at([0, 0, 10]));
    toolById('erase')!.up!(pane.at([0, 0, 10]));
  };
  const cut = () => {
    setView({ tool: 'cut' });
    setOptions('cut', { method: 'plane' });
    const pane = scenePane([0, 0, 300], [0, 0, 0]);
    const tool = toolById('cut')!;
    tool.down!(pane.at([0, -40, 0]));
    tool.move!(pane.at([0, 40, 0]), 0, 0);
    tool.up!(pane.at([0, 40, 0]));
  };

  it.each<[string, () => unknown]>([
    ['Smoothing', () => smoothMesh('taubin', 5, 0.5)],
    ['Erasing', erase],
    ['Preparing the cut', cut],
    ['Separating the region', () => {
      setSelection(currentStage().objects[0], { mode: 'face', elements: Uint32Array.of(0, 1, 2) });
      return separateRegion();
    }],
    ['Separating loose parts', () => separateParts()],
    ['Combining', () => combineMeshes('nodule', 'union')],
    ['Merging', () => mergeMeshes('nodule')],
    ['Checking the surface', () => checkSurface(currentStage().objects[0])],
    ['Resecting', () => runOperation(resect, { meshId: 'tumor', method: 'debulk', rimMm: 3, corridor: null, around: [] }, 'Resecting')],
    // Also when the operation would go on without the part that failed
    ['Changing', () => runOperation(forgiving, { id: 'tumor' }, 'Changing')],
  ])('can be stopped: %s', async (label, start) => {
    await openBench({ tumor, nodule });
    hang();
    const before = planData();
    void start();
    expect(useBusy.getState().label).toBe(label);
    await vi.waitFor(() => expect(asked).not.toHaveLength(0));
    useBusy.getState().stop!();
    await vi.waitFor(() => expect(useBusy.getState()).toMatchObject({ label: null, stop: null }));

    expect(vi.mocked(toast.info).mock.calls).toEqual([[`${label} was stopped`, { description: 'Nothing was changed.' }]]);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warn).not.toHaveBeenCalled();
    expect(planData()).toBe(before);
  });

  it('can be stopped while the following steps are updated, and leaves them all as they were', async () => {
    await openBench({ tumor });
    const anatomy = currentStage();
    for (const name of ['First', 'Second']) {
      addStep(name);
      await runOperation(forgiving, { id: 'tumor' }, 'Changing');
    }
    place(anatomy.id, 'tumor', { transform: translation([5, 0, 0]) });
    showStep(anatomy.id);
    hang();
    const before = planData();
    const running = updateFollowing(anatomy.id);
    await vi.waitFor(() => expect(asked).not.toHaveLength(0));
    useBusy.getState().stop!();
    expect(await running).toBeNull();
    expect(toast.info).toHaveBeenLastCalledWith('Updating the following steps was stopped', { description: 'Nothing was changed.' });
    expect(planData()).toBe(before);
  });

  it('says which step an update ends at, and what can be done there', async () => {
    await openBench({ tumor });
    const anatomy = currentStage();
    for (const name of ['First', 'Second']) {
      addStep(name);
      await runOperation(reaching, { id: 'tumor' }, 'Changing');
    }
    place(anatomy.id, 'tumor', { transform: translation([5, 0, 0]) });
    const before = planData();
    reaching.refusal = new GeometryError('empty_result', 'The cut does not reach Tumor.');
    expect(await updateFollowing(anatomy.id)).toBeNull();
    const why = '“Reach” in step 2, “First”: The cut does not reach Tumor. No step was updated. Move this step, or delete it and make it again, then update.';
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Updating the following steps did not work', expect.objectContaining({ message: why }));
    expect(planData()).toBe(before);
    // Where the calculation itself failed, moving the step or making it again is no remedy.
    for (const error of [new GeometryError('internal', 'The solid modeling component could not be loaded. Check the connection and try again.'), new Error('The surface could not be loaded.')]) {
      reaching.refusal = error;
      expect(await updateFollowing(anatomy.id)).toBeNull();
      expect(vi.mocked(toast.error).mock.calls.at(-1)![1]).toMatchObject({ message: `“Reach” in step 2, “First”: ${error.message} No step was updated.` });
    }
    expect(planData()).toBe(before);
    reaching.refusal = null;
    expect(await updateFollowing(anatomy.id)).toMatchObject({ updated: ['First', 'Second'] });
  });

  describe('ends at once, also when a removed part is being joined with the resection cavity', () => {
    // A part of the tumor was taken out before. The brain around both is opened along with what is taken out now.
    const parts = { tumor, cavity: icosphere(3, 8, [9, 0, 0]), brain: icosphere(30, 10) };
    const meshes = [structure('tumor'), structure('cavity', { parent_mesh_id: 'tumor' }), structure('brain')];
    const debulk = { meshId: 'tumor', method: 'debulk', rimMm: 3, corridor: null, around: ['brain'] } as const;
    const stopJoining = async (running: Promise<unknown>) => {
      await vi.waitFor(() => expect(asked).toContain('boolean'));
      const before = planData();
      useBusy.getState().stop!();
      expect(await running).toBeNull();
      expect(asked.at(-1)).toBe('boolean');
      expect(toast.error).not.toHaveBeenCalled();
      expect(planData()).toBe(before);
    };

    it('in the step that is shown', async () => {
      await openBench(parts, meshes);
      hang('boolean');
      await stopJoining(runOperation(resect, { ...debulk, around: [...debulk.around] }, 'Resecting'));
      expect(toast.info).toHaveBeenLastCalledWith('Resecting was stopped', { description: 'Nothing was changed.' });
    });

    it('in a step that is updated', async () => {
      await openBench(parts, meshes);
      const anatomy = currentStage();
      addStep('Resection');
      await runOperation(resect, { ...debulk, around: [...debulk.around] }, 'Resecting');
      place(anatomy.id, 'tumor', { transform: translation([1, 0, 0]) });
      showStep(anatomy.id);
      hang('boolean');
      await stopJoining(updateFollowing(anatomy.id));
      expect(toast.info).toHaveBeenLastCalledWith('Updating the following steps was stopped', { description: 'Nothing was changed.' });
    });
  });

  it('keeps strokes that a tool had held back until then when it is stopped', async () => {
    await openBench({ tumor, nodule });
    pending.current = {
      async finish() {
        pending.current = null;
        await commit('drill', { label: 'Drill', changes: [{ meshId: 'nodule', mesh: icosphere(3, 8, [30, 0, 0]) }] });
      },
      drop: () => undefined,
    };
    hang();
    const running = smoothMesh('taubin', 5, 0.5);
    await vi.waitFor(() => expect(asked).toEqual(['smooth']));
    useBusy.getState().stop!();
    await running;
    expect(currentStage().operations.map((o) => o.label)).toEqual(['Drill']);
    expect(currentStage().objects.map((o) => o.version_id === `${o.mesh_id}-v1`)).toEqual([true, false]);
  });

  it('cannot be stopped any more once its result is being stored', async () => {
    const { meshes } = await openBench({ tumor });
    const stored = Promise.withResolvers<void>();
    const put = meshes.put.bind(meshes);
    const storing = vi.spyOn(meshes, 'put').mockImplementation(async (...args) => {
      await stored.promise;
      return put(...args);
    });
    await previewCut('tumor', { a: icosphere(8, 8), b: icosphere(3, 8, [9, 0, 0]) }, editable()!.start);
    setOptions('cut', { result: 'remove' });
    const running = applyCut();
    await vi.waitFor(() => expect(storing).toHaveBeenCalled());
    useBusy.getState().stop!();
    expect(toast.info).toHaveBeenLastCalledWith('This cannot be stopped right now', { description: 'A surface is being loaded or the result is being stored.' });
    stored.resolve();
    await running;
    expect(currentStage().objects[0].version_id).not.toBe('tumor-v1');
  });

  it('offers to stop it in a message that goes away as soon as it has ended', async () => {
    vi.mocked(toast.info).mockRestore();
    await openBench({ tumor });
    vi.useFakeTimers();
    try {
      const work = Promise.withResolvers<void>();
      const running = busy('Resecting', () => work.promise);
      await vi.advanceTimersByTimeAsync(5100);
      expect(useToasts.getState().items.map((item) => [item.title, item.action?.label])).toEqual([['Resecting is taking a while', 'Stop']]);
      work.resolve();
      await running;
      expect(useToasts.getState().items).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(useToasts.getState().items).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('offers to stop it', () => {
    /** The engine of the workstation, which ends a calculation when it is told to */
    const slowly = async () => {
      vi.mocked(toast.info).mockRestore();
      const bench = await openBench({ tumor });
      const calls: (() => void)[] = [];
      const quality = () => new Promise<void>((resolve) => { calls.push(resolve); });
      Object.assign(bench, { geometry: watchCalls({ quality }) });
      vi.useFakeTimers();
      return { ...bench, calculate: () => session().geometry.quality(tumor), end: () => calls.shift()!() };
    };
    const offers = () => useToasts.getState().items.map((item) => `${item.title} | ${item.action?.label}`);
    afterEach(() => vi.useRealTimers());

    it('only while something is being calculated', async () => {
      const { calculate, end } = await slowly();
      const [loaded, stored] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const running = busy('Smoothing', async () => {
        await loaded.promise;
        await calculate();
        await stored.promise;
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(useBusy.getState()).toMatchObject({ label: 'Smoothing', stop: null });
      expect(offers()).toEqual([]);

      loaded.resolve();
      await vi.advanceTimersByTimeAsync(10);
      expect(useBusy.getState().stop).not.toBeNull();
      await vi.advanceTimersByTimeAsync(4900);
      expect(offers()).toEqual([]);
      await vi.advanceTimersByTimeAsync(100);
      expect(offers()).toEqual(['Smoothing is taking a while | Stop']);

      end();
      await vi.advanceTimersByTimeAsync(400);
      expect(useBusy.getState()).toMatchObject({ label: 'Smoothing', stop: null });
      expect(offers()).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(offers()).toEqual([]);
      stored.resolve();
      await running;
    });

    it('not while it only waits for the server', async () => {
      const { meshes } = await slowly();
      const loaded = Promise.withResolvers<MeshData>();
      vi.spyOn(meshes, 'load').mockReturnValue(loaded.promise);
      const running = restoreVersion({ id: 'tumor-v2', kind: 'edited', number: 2 }, 'tumor');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(useBusy.getState()).toMatchObject({ label: 'Restoring the version', stop: null });
      expect(offers()).toEqual([]);
      loaded.resolve(tumor);
      await running;
    });

    it('with the same button while one calculation follows another', async () => {
      const { calculate, end } = await slowly();
      const buttons: unknown[] = [];
      const unsubscribe = useBusy.subscribe(({ stop }, before) => { if (stop !== before.stop) buttons.push(stop); });
      const running = busy('Smoothing', async () => {
        for (let i = 0; i < 3; i++) await calculate();
      });
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(1000);
        end();
      }
      await running;
      unsubscribe();
      expect(buttons).toEqual([expect.any(Function), null]);
    });
  });

  it('says nothing when it fails because its case was closed', async () => {
    await openBench({ tumor });
    const closing = new AbortController();
    Object.assign(session(), { signal: closing.signal });
    const work = Promise.withResolvers<void>();
    const running = busy('Resecting', () => work.promise);
    closing.abort();
    ((await import('../session')) as unknown as { bench: { current: unknown } }).bench.current = null;
    const failed = vi.spyOn(toast, 'error');
    work.reject(new Error('The engine was stopped.'));
    expect(await running).toBeNull();
    expect(failed).not.toHaveBeenCalled();
    expect(useBusy.getState().label).toBeNull();
  });

  it('lets no other one start, and says which one is running', async () => {
    await openBench({ tumor: joined([tumor, nodule]) });
    hang();
    const running = separateParts();
    changeStage('Rename', (stage) => ({ ...stage, name: 'Anatomy' }));
    await smoothMesh('taubin', 5, 0.5);
    expect(toast.info).toHaveBeenLastCalledWith('Please wait', { description: '“Separating loose parts” is still running.' });
    await vi.waitFor(() => expect(asked).toEqual(['separate']));
    useBusy.getState().stop!();
    await running;
    expect(currentStage()).toMatchObject({ name: 'Anatomy', operations: [] });
  });
});

it('nothing is applied while the steps play: the step that would change is not on the screen', async () => {
  await openBench({ tumor });
  const before = planData();
  live.playback = { stage: currentStage(), objects: [], camera: null, meshes: new Map() };
  expect(await runOperation(forgiving, { id: 'tumor' }, 'Changing')).toBeNull();
  expect(planData()).toBe(before);
  expect(vi.mocked(toast.info).mock.calls).toEqual([['The steps are playing', { description: expect.stringMatching(/^Pause them first\./) }]]);
  live.playback = null;
  expect(await runOperation(forgiving, { id: 'tumor' }, 'Changing')).toMatchObject({ label: 'Change' });
  expect(planData()).not.toBe(before);
});

describe('a structure that is shown alone', () => {
  const divide = async () => {
    setSelection(currentStage().objects.find((o) => o.mesh_id === 'tumor')!, { mode: 'face', elements: Uint32Array.of(0, 1, 2) });
    await separateRegion();
    return currentStage().objects.map((o) => o.mesh_id).find((id) => id !== 'tumor' && id !== 'nodule')!;
  };

  it('is still shown with all its parts when it was divided', async () => {
    await openBench({ tumor, nodule });
    toggleIsolate('tumor');
    const part = await divide();
    expect(view().isolated).toEqual(['tumor', part]);
    // Another one that is made meanwhile stays hidden like the rest, and one click ends it from either part.
    await duplicateObject('nodule');
    expect(view().isolated).toEqual(['tumor', part]);
    toggleIsolate(part);
    expect(view().isolated).toBeNull();
  });

  it('is not joined by the parts of one that is hidden', async () => {
    await openBench({ tumor, nodule });
    toggleIsolate('nodule');
    await divide();
    expect(view().isolated).toEqual(['nodule']);
    toggleIsolate('tumor');
    expect(view().isolated).toEqual(['tumor']);
  });
});

describe('the first step, which keeps the anatomy as it was reconstructed', () => {
  const steps = () => planData().stages.map((stage) => stage.name);

  it.each<[string, string, () => Promise<unknown>]>([
    ['another structure is made', 'Duplicate Tumor', () => duplicateObject('tumor')],
    ['two become one', 'Merge Nodule into Tumor', () => mergeMeshes('nodule')],
    ['one is divided', 'Separate part of Tumor', () => {
      setSelection(currentStage().objects[0], { mode: 'face', elements: Uint32Array.of(0, 1, 2) });
      return separateRegion();
    }],
  ])('is left as it is when %s', async (_what, name, change) => {
    await openBench({ tumor, nodule });
    const first = currentStage();
    await change();
    expect(toast.error).not.toHaveBeenCalled();
    expect(planData().stages[0]).toBe(first);
    expect(steps()).toEqual([first.name, name]);
    expect(currentStage().operations).toHaveLength(1);
    expect(toast.info).toHaveBeenCalledWith(`New step “${name}”`, expect.anything());
    undo();
    expect(planData().stages).toEqual([first]);
  });

  it('is left as it is when an earlier simulated shape is chosen', async () => {
    const { meshes } = await openBench({ tumor });
    await meshes.put('tumor-cut', icosphere(8, 8));
    const first = currentStage();
    await restoreVersion({ id: 'tumor-cut', kind: 'simulated', number: 3 }, 'tumor');
    expect(planData().stages.map((stage) => stage.objects[0].version_id)).toEqual(['tumor-v1', 'tumor-cut']);
    expect(steps()).toEqual([first.name, 'Show version 3 of Tumor']);
    undo();
    expect(planData().stages).toEqual([first]);
  });

  it('can do without a structure, which changes none', async () => {
    await openBench({ tumor, nodule });
    await removeObject('nodule');
    expect(planData().stages.map((stage) => stage.objects.map((o) => o.mesh_id))).toEqual([['tumor']]);
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('is followed by surgery in a step of its own, also after something was moved', async () => {
    const drill = (step: StageKind) => commit('carve', { label: 'Drill', step, changes: [{ meshId: 'nodule', mesh: icosphere(3, 8, [30, 0, 0]) }] });
    await openBench({ tumor, nodule });
    await duplicateObject('tumor');
    await drill('craniotomy');
    expect(planData().stages.map((stage) => stage.kind)).toEqual(['initial', 'custom', 'craniotomy']);
    // What was only placed by hand counts as well.
    await openBench({ tumor, nodule });
    placeInStep('Move Tumor', { mesh_id: 'tumor', transform: translation([5, 0, 0]) });
    await drill('craniotomy');
    expect(steps()).toEqual([planData().stages[0].name, 'Move Tumor', 'Craniotomy']);
    expect(currentStage().objects[0].transform).toEqual(translation([5, 0, 0]));
    // A step that a person has added takes everything, as before.
    addStep('Custom step');
    await drill('craniotomy');
    await drill('resection');
    expect(steps()).toHaveLength(4);
  });
});
