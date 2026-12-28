import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Mesh } from '@/lib/api/types';
import { enclosedVolume } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { session } from '../session';
import { openBench, resetBench } from './analysis.fixtures';
import { useCase } from './case';
import { currentSurfaceFor, takeCurrentSurface } from './objects';
import { commitCorrection, runOperation, updateFollowing } from './operations';
import { changeStage, currentStage, planData, redo, undo, usePlan } from './plan';
import { isOutdated } from './plan-data';
import { carveAgain, packTools, resect, type ResectParams } from './surgery';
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
