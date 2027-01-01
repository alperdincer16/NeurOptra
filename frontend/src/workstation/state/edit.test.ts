import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import { encodeMesh } from '@/lib/geometry/codec';
import { boundsOf } from '@/lib/geometry/mesh';
import { connect, type WorkerLike } from '@/lib/geometry/rpc';
import { icosphere, translated } from '@/lib/geometry/testing/shapes';
import { IDENTITY, translation } from '@/lib/vec';
import { session } from '../session';
import { commitEdit, editable, setSelection, useEdit } from './edit';
import { addStep, openBench, place, shownIn, showStep } from './edit.fixtures';
import { stoppable } from './operations';
import { applyIds, changeStage, currentStage, planData, undo } from './plan';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const tumor = icosphere(10, 8);
const smaller = icosphere(8, 8);
/** Middle of a surface along x, to tell where it lies. */
const middle = (versionId: string): number => {
  const { min, max } = boundsOf(session().meshes.exact(versionId)!);
  return Math.round((min[0] + max[0]) / 2);
};

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});

describe('an edit belongs to the step and the surface it was started on', () => {
  it('is written into the step it was started in when another step is shown by the time it is ready', async () => {
    const { meshes } = await openBench({ tumor });
    const anatomy = currentStage();
    const surgery = addStep('Resection');
    // In the second step most of the tumor has been taken out.
    await meshes.put('tumor-resected', icosphere(3, 8));
    place(surgery.id, 'tumor', { version_id: 'tumor-resected' });

    showStep(anatomy.id);
    const { start } = editable()!;
    showStep(surgery.id);
    const after = await commitEdit('tumor', smaller, 'Smooth Tumor', { start });

    expect(shownIn(surgery.id, 'tumor')!.version_id).toBe('tumor-resected');
    expect(shownIn(anatomy.id, 'tumor')!.version_id).toBe(after.versionId);
    expect(after).toMatchObject({ stageId: anatomy.id, transform: IDENTITY });
    expect(meshes.exact(after.versionId)).toBe(smaller);
  });

  it('says where a simulated change went when that step is not shown', async () => {
    await openBench({ tumor });
    const opening = addStep('Opening');
    const { start } = editable()!;
    const surgery = addStep('Resection');
    await commitEdit('tumor', smaller, 'Move region of Tumor', { start, simulated: true });
    expect(shownIn(surgery.id, 'tumor')!.version_id).toBe('tumor-v1');
    expect(shownIn(opening.id, 'tumor')!.version_id).not.toBe('tumor-v1');
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining(opening.name), expect.anything());
  });

  it('refuses a result that was computed from a surface the step no longer shows', async () => {
    await openBench({ tumor });
    const { start } = editable()!;
    const first = await commitEdit('tumor', smaller, 'Sculpt Tumor', { start });
    const before = planData();
    await expect(commitEdit('tumor', icosphere(9, 8), 'Remesh Tumor', { start })).rejects.toThrow('The structure was changed while the tool was running. Try again.');
    expect(planData()).toBe(before);
    // Undo takes the first edit back: what was computed from it has nothing to stand on either.
    undo();
    await expect(commitEdit('tumor', icosphere(9, 8), 'Remesh Tumor', { start: first })).rejects.toThrow(/was changed while the tool was running/);
    expect(currentStage().objects[0].version_id).toBe('tumor-v1');
  });

  it('refuses when the structure was moved meanwhile, or is gone from the step', async () => {
    await openBench({ tumor, brain: icosphere(40, 8) });
    const stage = currentStage();
    const { start } = editable()!;
    place(stage.id, 'tumor', { transform: translation([5, 0, 0]) });
    await expect(commitEdit('tumor', smaller, 'Smooth Tumor', { start })).rejects.toThrow(/was changed while the tool was running/);
    place(stage.id, 'tumor', { transform: IDENTITY });
    // Merged into another structure meanwhile: it is gone from the step.
    changeStage('Merge', (s) => ({ ...s, objects: s.objects.filter((o) => o.mesh_id !== 'tumor') }));
    await expect(commitEdit('tumor', smaller, 'Smooth Tumor', { start })).rejects.toThrow(/was changed while the tool was running/);
    // Without a start the edit belongs to what is shown now; a structure that is not there cannot take it.
    await expect(commitEdit('tumor', smaller, 'Cut Tumor')).rejects.toThrow('The structure is no longer in this step.');
    expect(currentStage().objects.map((o) => o.version_id)).toEqual(['brain-v1']);
  });

  it('stores a surface where the step shows it, also when the position was baked into it by an earlier edit', async () => {
    const { meshes } = await openBench({ tumor });
    const stage = addStep('Surgery');
    const moved = translation([20, 0, 0]);
    place(stage.id, 'tumor', { transform: moved });
    const { start } = editable()!;
    // Two strokes on the surface in its own coordinates; the second one starts before the first is stored.
    const first = await commitEdit('tumor', smaller, 'Sculpt Tumor', { start, placed: moved });
    expect(first.transform).toEqual(IDENTITY);
    expect(middle(first.versionId)).toBe(20);
    const second = await commitEdit('tumor', icosphere(7, 8), 'Sculpt Tumor', { start: first, placed: moved });
    expect(middle(second.versionId)).toBe(20);
    expect(shownIn(stage.id, 'tumor')).toMatchObject({ version_id: second.versionId, transform: IDENTITY });
    // A surface that is in the world already is stored as it is.
    const third = await commitEdit('tumor', translated(smaller, [20, 0, 0]), 'Smooth Tumor', { start: second, placed: IDENTITY });
    expect(middle(third.versionId)).toBe(20);
    expect(meshes.exact(third.versionId)!.positions.length).toBe(smaller.positions.length);
  });

  it('is written when saving gave the surface its final id while the tool was running', async () => {
    const { meshes } = await openBench({ tumor });
    const stage = addStep('Surgery');
    // The step shows a surface that was made here and is not stored yet.
    await meshes.put('local-moved', smaller);
    place(stage.id, 'tumor', { version_id: 'local-moved', transform: translation([20, 0, 0]) });
    const { start } = editable()!;
    expect(start.versionId).toBe('local-moved');
    applyIds(new Map([['local-moved', 'stored-7']]));
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('stored-7');

    const after = await commitEdit('tumor', tumor, 'Smooth tumor', { start });
    expect(toast.error).not.toHaveBeenCalled();
    expect(after.versionId).not.toBe('stored-7');
    expect(shownIn(stage.id, 'tumor')).toMatchObject({ version_id: after.versionId, transform: IDENTITY });
    expect(middle(after.versionId)).toBe(20);
  });

  it('keeps the selection on the new surface only where that surface is shown', async () => {
    await openBench({ tumor });
    const opening = addStep('Opening');
    const target = editable()!;
    const selection = { mode: 'face' as const, elements: Uint32Array.of(0, 1, 2) };
    setSelection(target.object, selection);
    const after = await commitEdit('tumor', smaller, 'Smooth Tumor', { start: target.start, keepSelection: true });
    expect(useEdit.getState()).toMatchObject({ meshId: 'tumor', versionId: after.versionId, selection });

    addStep('Resection');
    await commitEdit('tumor', icosphere(7, 8), 'Move region of Tumor', { start: after, simulated: true });
    expect(shownIn(opening.id, 'tumor')!.version_id).not.toBe(after.versionId);
    // The step that is shown still has the surface the selection was made on.
    expect(useEdit.getState()).toMatchObject({ versionId: after.versionId, selection });
  });
});

describe('the structure a tool works on', () => {
  it('is loaded for the tool when nothing has drawn it yet', async () => {
    const { meshes } = await openBench({ tumor: null });
    const fetch = vi.spyOn(api.meshes, 'geometry').mockImplementation(async () => encodeMesh(tumor).buffer as ArrayBuffer);
    expect(editable()).toBeNull();
    expect(toast.info).toHaveBeenLastCalledWith('The surface is still loading.', expect.anything());
    await vi.waitFor(() => expect(meshes.exact('tumor-v1')).not.toBeNull());
    expect(fetch).toHaveBeenCalledWith('tumor-v1', 0, expect.anything());
    const target = editable()!;
    expect(target.data.positions).toEqual(tumor.positions);
    expect(target.start).toEqual({ stageId: currentStage().id, versionId: 'tumor-v1', transform: IDENTITY });
  });

  it('does not start loading for questions that are asked at every redraw', async () => {
    await openBench({ tumor: null });
    const fetch = vi.spyOn(api.meshes, 'geometry').mockImplementation(async () => encodeMesh(tumor).buffer as ArrayBuffer);
    expect(editable(true)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });
});

describe('a calculation of the geometry engine that takes long', () => {
  /** A worker that never answers */
  const silent = (): WorkerLike => ({ postMessage: () => undefined, terminate: () => undefined, addEventListener: () => undefined });
  /** The engine of the tools is one that hangs in `remesh`. */
  const hanging = async () => {
    await openBench({ tumor });
    const engine = connect<{ remesh(): void }>(silent);
    Object.assign(session(), { geometry: engine });
    vi.useFakeTimers();
    return engine;
  };
  const offered = () => vi.mocked(toast.info).mock.calls.filter(([title]) => title === 'Remeshing is taking a while');
  afterEach(() => vi.useRealTimers());

  it('can be stopped, and says that nothing was changed', async () => {
    const engine = await hanging();
    const done = stoppable('Remeshing', () => engine.remesh());
    await vi.advanceTimersByTimeAsync(4900);
    expect(toast.info).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(toast.info).toHaveBeenCalledWith('Remeshing is taking a while', expect.objectContaining({ description: 'You can wait or stop it. Stopping changes nothing.', action: expect.objectContaining({ label: 'Stop' }) as object }));
    // The offer comes back for as long as the calculation runs.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(offered()).toHaveLength(2);

    offered()[0][1]!.action!.run();
    await done;
    expect(toast.info).toHaveBeenLastCalledWith('Remeshing was stopped', { description: 'Nothing was changed.' });
    expect(toast.error).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(offered()).toHaveLength(2);
  });

  it('makes no offer when the calculation is quick, and passes its failure on', async () => {
    await hanging();
    await stoppable('Remeshing', () => Promise.resolve());
    await expect(stoppable('Remeshing', () => Promise.reject(new Error('The surface is open.')))).rejects.toThrow('The surface is open.');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('says when there is nothing to stop, because the engine is not the one that is working', async () => {
    const engine = await hanging();
    let finish = (): void => undefined;
    const done = stoppable('Remeshing', () => new Promise<void>((resolve) => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(5000);
    offered()[0][1]!.action!.run();
    expect(toast.info).toHaveBeenLastCalledWith('This cannot be stopped right now', { description: 'A surface is being loaded or the result is being stored.' });
    finish();
    await done;
    // The offer can still be on the screen after the end: then it only says so, and what the engine does by then goes on.
    let ended = false;
    engine.remesh().catch(() => { ended = true; });
    offered()[0][1]!.action!.run();
    await vi.advanceTimersByTimeAsync(0);
    expect(toast.info).toHaveBeenLastCalledWith('Remeshing has already ended');
    expect(toast.info).toHaveBeenCalledTimes(3);
    expect(ended).toBe(false);
  });
});
