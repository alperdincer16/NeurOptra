import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { FlapPose } from '@/lib/api/types';
import { sheet } from '@/lib/geometry/testing/shapes';
import { live } from '../engine/live';
import { session } from '../session';
import { addStep, openBench, showStep, structure } from './edit.fixtures';
import { commitFold, previewFold } from './flaps';
import { setLocked } from './objects';
import { CHANGED_FLAP, commit, updateFollowing } from './operations';
import { applyIds, changeData, changeObject, changeStage, currentStage, planData, undo } from './plan';
import { removeStage } from './plan-data';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const POSE: Omit<FlapPose, 'rest_version_id'> = { hinge: [[-6, -6, 0], [6, -6, 0]], normal: [0, 0, 1], direction: [0, 1, 0], angle_deg: 0, bend_radius_mm: 2 };

beforeEach(() => {
  vi.restoreAllMocks();
  live.objects.clear();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});

describe('a flap that was changed after it was turned back', () => {
  const angle = (stageId: string) => planData().stages.find((stage) => stage.id === stageId)!.objects[0].flap!.angle_deg;
  const open = async (): Promise<void> => {
    await openBench({ flap: sheet(12, 12, 6, 6) }, [structure('flap')]);
    changeObject('Cut', 'flap', { flap: { ...POSE, rest_version_id: 'flap-v1' } });
  };
  /** A hole in the flap as it lies now, as the aspirator makes it */
  const pierce = () => commit('carve', { label: 'Aspirate', changes: [{ meshId: 'flap', mesh: sheet(12, 12, 3, 3) }] });

  it('is not turned again: the fold starts from the flap as it was cut, without that change', async () => {
    await open();
    await commitFold('flap', { angle_deg: 30 });
    await pierce();
    const before = planData();
    await commitFold('flap', { angle_deg: 60 });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('The flap could not be folded', expect.objectContaining({ message: CHANGED_FLAP }));
    expect(planData()).toBe(before);
    // With the change undone it turns.
    undo();
    await commitFold('flap', { angle_deg: 60 });
    expect(angle(currentStage().id)).toBe(60);
  });

  it('is not turned again by an update either, which says where', async () => {
    await open();
    // Not the first step: what is made there opens a step of its own.
    addStep('Turn back');
    const cut = currentStage().id;
    addStep('Turn further');
    await commitFold('flap', { angle_deg: 60 });
    const further = currentStage().id;
    showStep(cut);
    await pierce();
    const before = planData();
    expect(await updateFollowing(cut)).toBeNull();
    expect(vi.mocked(toast.error).mock.calls.at(-1)).toEqual([expect.any(String), expect.objectContaining({
      message: 'Step 3, “Turn further”: Flap was changed in a step before, after it was turned back. Turned further here, it would lose that change. No step was updated. Undo that change, or delete this step and leave the flap as it is turned, then update.',
    })]);
    expect(planData()).toBe(before);
    // Both ways work.
    changeData('Delete step', (data) => removeStage(data, further));
    expect(await updateFollowing(cut)).toMatchObject({ kept: [] });
    undo();
    undo();
    expect(await updateFollowing(cut)).toMatchObject({ kept: [] });
    expect(angle(further)).toBe(60);
  });
});

describe('a flap that is stored while it is being folded', () => {
  const open = async (id: string): Promise<void> => {
    await openBench({ [id]: sheet(12, 12, 6, 6) }, [structure(id)]);
    changeObject('Cut', id, { flap: { ...POSE, rest_version_id: `${id}-v1` } });
    previewFold(id, { angle_deg: 20 });
    expect([...live.objects.keys()]).toEqual([id]);
  };

  it('is followed by the hand on the slider', async () => {
    await open('local-a');
    applyIds(new Map([['local-a', 'a'], ['local-a-v1', 'a-v1']]));
    previewFold('local-a', { angle_deg: 40 });
    expect([...live.objects.keys()]).toEqual(['a']);
    await commitFold('local-a', { angle_deg: 40 });
    expect(currentStage().objects).toMatchObject([{ mesh_id: 'a', flap: { angle_deg: 40, rest_version_id: 'a-v1' } }]);
    expect(live.objects.size).toBe(0);
  });

  it('is shown as the step has it when the fold could not be made', async () => {
    await open('local-b');
    vi.spyOn(session().meshes, 'put').mockImplementationOnce(async () => {
      applyIds(new Map([['local-b', 'b'], ['local-b-v1', 'b-v1']]));
      throw new Error('Out of memory.');
    });
    await commitFold('local-b', { angle_deg: 60 });
    expect(toast.error).toHaveBeenCalledWith('The flap could not be folded', expect.objectContaining({ message: 'Out of memory.' }));
    expect(currentStage().objects).toMatchObject([{ mesh_id: 'b', flap: { angle_deg: 0 } }]);
    expect(live.objects.size).toBe(0);
  });
});

it('a flap is locked with the angle that was chosen before the lock was pressed', async () => {
  await openBench({ flap: sheet(12, 12, 6, 6) }, [structure('flap')]);
  changeObject('Cut', 'flap', { flap: { ...POSE, rest_version_id: 'flap-v1' } });
  void commitFold('flap', { angle_deg: 30 });
  await setLocked('flap', true);
  expect(currentStage().objects).toMatchObject([{ locked: true, flap: { angle_deg: 30 } }]);
  expect(toast.error).not.toHaveBeenCalled();
  // What is chosen after it is refused.
  await commitFold('flap', { angle_deg: 60 });
  expect(currentStage().objects).toMatchObject([{ locked: true, flap: { angle_deg: 30 } }]);
  expect(toast.error).toHaveBeenCalledOnce();
});

it('a flap keeps its angle when another tool has changed its folded shape since, because folding it again would undo that', async () => {
  await openBench({ flap: sheet(12, 12, 6, 6) }, [structure('flap')]);
  changeObject('Cut', 'flap', { flap: { ...POSE, rest_version_id: 'flap-v1' } });
  await commitFold('flap', { angle_deg: 40 });
  const folded = currentStage().objects[0].version_id;
  expect(folded).not.toBe('flap-v1');
  await session().meshes.put('flap-cut', sheet(12, 6, 6, 3));
  changeStage('Divide', (stage) => ({
    ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: 'flap-cut' })),
    operations: [{ id: 'cut', type: 'divide', label: 'Divide Flap', at: '', params: {}, metrics: [], changes: [{ mesh_id: 'flap', before_version_id: folded, after_version_id: 'flap-cut' }] }],
  }));
  previewFold('flap', { angle_deg: 60 });
  expect(live.objects.size).toBe(0);
  await commitFold('flap', { angle_deg: 60 });
  expect(currentStage().objects).toMatchObject([{ mesh_id: 'flap', version_id: 'flap-cut', flap: { angle_deg: 40 } }]);
  expect(toast.error).toHaveBeenCalledWith('The flap could not be folded', expect.objectContaining({ message: CHANGED_FLAP }));
  // Without that change it turns again.
  changeStage('Undo', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: folded })), operations: [] }));
  await commitFold('flap', { angle_deg: 60 });
  expect(currentStage().objects).toMatchObject([{ mesh_id: 'flap', flap: { angle_deg: 60 } }]);
});
