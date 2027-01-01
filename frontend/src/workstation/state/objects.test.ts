import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Measurement, Mesh, Vec3 } from '@/lib/api/types';
import { enclosedVolume } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { translation } from '@/lib/vec';
import { session } from '../session';
import { openBench, resetBench } from './analysis.fixtures';
import { useCase } from './case';
import { addStep, showStep } from './edit.fixtures';
import { addTrajectory, currentSurfaceFor, duplicateObject, preferTrajectory, removeTrajectory, takeCurrentSurface } from './objects';
import { commitCorrection, runOperation, updateFollowing } from './operations';
import { changeStage, currentStage, planData, redo, undo, usePlan } from './plan';
import { isOutdated } from './plan-data';
import { carveAgain, packTools, resect, type ResectParams } from './surgery';
import { CHANGED } from './target';
import { setView, view } from './view';
import { followMeshes } from './workspace';

// A workstation without a browser: see state/analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const DEBULK: ResectParams = { meshId: 'tumor', method: 'debulk', rimMm: 3, corridor: null, around: [] };
const outdated = (): boolean[] => planData().stages.map((stage) => isOutdated(planData(), stage));
const shown = (stage: number, meshId: string): string | undefined => planData().stages[stage].objects.find((o) => o.mesh_id === meshId)?.version_id;
const volume = (versionId: string): number => enclosedVolume(session().meshes.exact(versionId)!)!;
/** The case gets another surface of a structure, as when it is rebuilt from its mask. */
async function rebuilt(id: string, versionId: string, mesh: MeshData): Promise<{ now: Mesh[]; before: Mesh[] }> {
  const { meshes: before } = useCase.getState();
  await session().meshes.put(versionId, mesh);
  useCase.setState({ meshes: before.map((m) => (m.id === id ? { ...m, current_version: { ...m.current_version, id: versionId } } : m)) });
  return { now: useCase.getState().meshes, before };
}

beforeEach(() => {
  resetBench();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});

describe('steps made from a surface that the plan no longer shows', () => {
  it('stay out of date when another structure is corrected later', async () => {
    await openBench({ skull: box([40, 40, 20], 4), tumor: icosphere(10, 8, [0, 0, -30]) });
    await runOperation(carveAgain, { targets: ['skull'], label: 'Drill', strokes: packTools([{ kind: 'capsule', a: [0, 0, 10], b: [0, 0, 10], radius: 4 }]) }, 'Drilling', 'skull_base_drilling');
    expect(planData().stages).toHaveLength(2);
    expect(outdated()).toEqual([false, false]);
    await commitCorrection('skull', box([44, 44, 22], 4), 'Correct the skull');
    expect(outdated()).toEqual([false, true]);
    // Both steps show the tumor unchanged, so the correction reaches both.
    const corrected = (await commitCorrection('tumor', icosphere(12, 8, [0, 0, -30]), 'Correct the tumor'))!;
    expect([shown(0, 'tumor'), shown(1, 'tumor')]).toEqual([corrected, corrected]);
    expect(outdated()).toEqual([false, true]);
    expect(undo()).toBe('Correct the tumor');
    expect(outdated()).toEqual([false, true]);
    expect(undo()).toBe('Correct the skull');
    expect(outdated()).toEqual([false, false]);
    redo();
    redo();
    expect(await updateFollowing(planData().stages[0].id)).toMatchObject({ updated: [currentStage().name] });
    expect(outdated()).toEqual([false, false]);
    expect(volume(shown(1, 'skull')!)).toBeGreaterThan(44 * 44 * 22 - 300);
  });

  it('are out of date once the case has another surface, until they are run again', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    await runOperation(resect, DEBULK, 'Resecting');
    const rest = shown(1, 'tumor')!;
    const { now, before } = await rebuilt('tumor', 'tumor-v2', icosphere(12, 8));
    followMeshes(now, before);
    // What is left was made from the smaller tumor: the extent of resection would be better than it is.
    expect([shown(0, 'tumor'), shown(1, 'tumor')]).toEqual(['tumor-v2', rest]);
    expect(outdated()).toEqual([false, true]);
    expect(await updateFollowing(planData().stages[0].id)).toMatchObject({ kept: [], changed: [] });
    expect(outdated()).toEqual([false, false]);
    expect(volume(shown(1, 'tumor')!)).toBeGreaterThan(volume(rest) * 1.2);
  });
});

describe('a plan that started from an older surface', () => {
  /** The tumor was rebuilt while the plan was closed: opened again, the plan keeps the surface it was made from. */
  async function opened(): Promise<string> {
    await openBench({ tumor: icosphere(10, 8), brain: box([80, 80, 80]) });
    await runOperation(resect, DEBULK, 'Resecting');
    await rebuilt('tumor', 'tumor-v2', icosphere(12, 8));
    return shown(1, 'tumor')!;
  }

  it('gets the surface the case has now, and its steps are out of date', async () => {
    const rest = await opened();
    expect([shown(0, 'tumor'), shown(1, 'tumor')]).toEqual(['tumor-v1', rest]);
    expect(outdated()).toEqual([false, false]);
    expect(currentSurfaceFor('tumor')).toEqual({ from: 'tumor-v1', to: 'tumor-v2' });
    await takeCurrentSurface('tumor');
    expect([shown(0, 'tumor'), shown(1, 'tumor')]).toEqual(['tumor-v2', rest]);
    expect(outdated()).toEqual([false, true]);
    expect(currentSurfaceFor('tumor')).toBeNull();
    // The case has this surface already: saving the plan has nothing to correct there.
    expect(usePlan.getState().document.corrected).toEqual({});
    expect(toast.info).toHaveBeenCalledWith('Steps are out of date', expect.anything());

    // It can be taken back, and done again.
    undo();
    expect([shown(0, 'tumor'), outdated()]).toEqual(['tumor-v1', [false, false]]);
    redo();
    expect(await updateFollowing(planData().stages[0].id)).toMatchObject({ updated: [planData().stages[1].name] });
    expect(outdated()).toEqual([false, false]);
    expect(volume(shown(1, 'tumor')!)).toBeGreaterThan(volume(rest) * 1.2);
  });

  it('is left as it is when the current surface cannot be loaded, or when the first step shows something else than a reconstruction', async () => {
    await opened();
    session().meshes.release((id) => id === 'tumor-v2', 0);
    vi.spyOn(session().meshes, 'load').mockRejectedValue(new Error('The surface is not available.'));
    await takeCurrentSurface('tumor');
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(shown(0, 'tumor')).toBe('tumor-v1');
    expect(outdated()).toEqual([false, false]);

    // Nothing to replace where the plan has the current surface.
    expect(currentSurfaceFor('brain')).toBeNull();
    // Nor where the first step itself cut the structure.
    changeStage('Go on in the first step', (stage) => ({ ...stage, operations: [{ id: 'op', type: 'separate', label: '', at: '', params: {}, metrics: [], changes: [{ mesh_id: 'tumor', before_version_id: 'tumor-v1', after_version_id: 'part' }] }] }), { stageId: planData().stages[0].id });
    expect(currentSurfaceFor('tumor')).toBeNull();
  });
});

it('a copy goes into the step it was asked for in, also when another one is shown by then', async () => {
  await openBench({ tumor: icosphere(10, 8) }, { notLoaded: ['tumor'] });
  const anatomy = currentStage();
  const surgery = addStep('Surgery');
  const copying = duplicateObject('tumor');
  showStep(anatomy.id);
  await copying;
  expect(planData().stages.map((stage) => stage.operations.map((o) => o.label))).toEqual([[], ['Duplicate Tumor']]);
  expect(planData().stages[0].objects).toEqual(anatomy.objects);
  expect(currentStage().id).toBe(anatomy.id);
  expect(toast.info).toHaveBeenCalledWith('The change was made in “Surgery”', expect.anything());
  expect(planData().stages[1].id).toBe(surgery.id);
  expect(toast.error).not.toHaveBeenCalled();
});

it('a copy is not made of a structure that was changed while it was loaded', async () => {
  const meshes = await openBench({ tumor: icosphere(10, 8) }, { notLoaded: ['tumor'] });
  const load = meshes.load.bind(meshes);
  let moved = planData();
  vi.spyOn(meshes, 'load').mockImplementationOnce((...version) => {
    changeStage('Move', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, transform: translation([5, 0, 0]) })) }));
    moved = planData();
    return load(...version);
  });
  await duplicateObject('tumor');
  expect(moved.stages[0].objects[0].transform).toEqual(translation([5, 0, 0]));
  expect(planData()).toEqual(moved);
  expect(toast.error).toHaveBeenCalledExactlyOnceWith('Copying did not work', expect.objectContaining({ message: CHANGED }));
});

describe('the trajectories of a step', () => {
  const points: [Vec3, Vec3] = [[0, 0, 30], [0, 0, 0]];
  const margin = (id: string, trajectory_id?: string) => ({ id, type: 'clearance', label: id, points: [], value: 2, unit: 'mm', basis: 'simulated', mesh_version_ids: [], trajectory_id }) as unknown as Measurement;

  it('have one that is preferred at most', async () => {
    await openBench({ skull: icosphere(10, 2) });
    const [first, second] = [addTrajectory({ points }), addTrajectory({ points })];
    const preferred = () => currentStage().trajectories.filter((t) => t.preferred).map((t) => t.id);
    preferTrajectory(first.id);
    expect(preferred()).toEqual([first.id]);
    preferTrajectory(second.id);
    expect(preferred()).toEqual([second.id]);
    preferTrajectory(second.id);
    expect(preferred()).toEqual([]);
  });

  it('take the margins that were kept from them along when they are deleted, and bring them back', async () => {
    await openBench({ skull: icosphere(10, 2) });
    const [first, second] = [addTrajectory({ points }), addTrajectory({ points })];
    changeStage('Keep', (stage) => ({ ...stage, measurements: [margin('of the first', first.id), margin('of the second', second.id), margin('of none'), margin('of the first, too', first.id)] }));
    setView({ selectedMeasurement: 'of the first' });
    removeTrajectory(first.id);
    expect(currentStage().trajectories.map((t) => t.id)).toEqual([second.id]);
    expect(currentStage().measurements.map((m) => m.id)).toEqual(['of the second', 'of none']);
    expect(view().selectedMeasurement).toBeNull();
    expect(toast.info).toHaveBeenCalledExactlyOnceWith('The 2 margins that were kept from this path were deleted with it');
    undo();
    expect(currentStage().trajectories).toHaveLength(2);
    expect(currentStage().measurements).toHaveLength(4);
    // Nothing is said of a path from which nothing was kept.
    changeStage('Delete measurement', (stage) => ({ ...stage, measurements: [] }));
    removeTrajectory(second.id);
    expect(toast.info).toHaveBeenCalledOnce();
  });
});
