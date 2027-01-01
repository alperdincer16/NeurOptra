import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Matrix4Elements, PlanStage } from '@/lib/api/types';
import { enclosedVolume } from '@/lib/geometry/measure';
import { mergeMeshes } from '@/lib/geometry/parts';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { session } from '../session';
import { resetTransform, transformBy } from '../tools/edit';
import { useCase } from './case';
import { addStep, openBench, place, shownIn, showStep } from './edit.fixtures';
import { resections, resetMeasures, RESIZED_NOTICE, SIZE_UNKNOWN_NOTICE, type Resection, type Size } from './measures';
import { resetToReconstruction, separateParts } from './mesh-tools';
import { commit, runOperation, updateFollowing } from './operations';
import { currentStage, planData, usePlan } from './plan';
import { figureCell, openFigures, storedVolumes } from './plans';
import { resect } from './surgery';
import { setOptions } from './tool-options';

// A workstation without a browser: see edit.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const TUMOR = icosphere(15, 12);
const WHOLE = enclosedVolume(TUMOR)!;
const grow = (k: number): Matrix4Elements => [k, 0, 0, 0, 0, k, 0, 0, 0, 0, k, 0, 0, 0, 0, 1];
/** Takes out the tumor as the step shows it, but for a rim of 3 mm. */
const debulk = () => runOperation(resect, { meshId: 'tumor', method: 'debulk', rimMm: 3, corridor: null, around: [] }, 'Debulking');
const volume = (versionId: string): number => enclosedVolume(session().meshes.exact(versionId)!)!;
/** What the panel of a step says of the tumor */
function row(stage: PlanStage = currentStage()): Resection {
  const versions = planData().stages.flatMap((s) => s.objects.map((o) => o.version_id));
  const sizes = Object.fromEntries(versions.map((id): [string, Size] => [id, { areaMm2: 0, volumeMm3: volume(id), overlapMm3: 0 }]));
  const { rows, needed } = resections(planData(), stage, sizes);
  expect(needed).toEqual([]);
  return rows[0];
}
/** The open plan in the comparison of plans */
const figures = () => {
  const versions = [...new Set(planData().stages.flatMap((s) => s.objects.map((o) => o.version_id)))];
  return openFigures(usePlan.getState().document, useCase.getState().meshes, storedVolumes(versions.map((id) => ({ id, volume_ml: volume(id) / 1000 }))));
};
const versionNow = (): string => shownIn(currentStage().id, 'tumor')!.version_id;
/** What is left of the tumor in the last step, in the panel and in the comparison of plans. All in the size that was reconstructed. */
function expectLeft(mm3: number): void {
  const [now, compared] = [row(), figures()];
  expect(now.originalMm3).toBeCloseTo(WHOLE, 4);
  expect(now.residualMm3).toBeCloseTo(mm3, 1);
  expect(now.extent).toBeCloseTo(1 - mm3 / WHOLE, 5);
  expect(compared.residual! * 1000).toBeCloseTo(mm3, 1);
  expect(compared.extent! / 100).toBeCloseTo(1 - mm3 / WHOLE, 5);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
  resetMeasures();
  await openBench({ tumor: TUMOR });
  setOptions('transform', { target: 'object', falloffMm: 0 });
});

describe('extent of resection of a tumor that was resized by hand', () => {
  it('is that of the operation when the tumor had its own size again by then', async () => {
    // Only an older plan can have it resized in the first step.
    place(currentStage().id, 'tumor', { transform: grow(2) });
    addStep('Approach');
    resetTransform('tumor');
    await debulk();
    expectLeft(volume(versionNow()));
    expect(row().extent).toBeCloseTo(0.511, 3);
    expect(row().resized).toBeUndefined();
    expect(figures().inexact).toBeUndefined();
  });

  it('is measured in the size in which the tumor was operated on', async () => {
    place(currentStage().id, 'tumor', { transform: grow(2) });
    addStep('Approach');
    await debulk();
    expectLeft(volume(versionNow()) / 8);
    expect(row().extent).toBeCloseTo(0.728, 3);
    expect(row().resized).toBe(RESIZED_NOTICE);
    expect(figureCell('extent', figures())).toEqual({ text: '73%', notice: RESIZED_NOTICE });
  });

  it('is nothing while there was no surgery, whatever size the steps show', () => {
    place(currentStage().id, 'tumor', { transform: grow(2) });
    const second = addStep('Approach');
    place(second.id, 'tumor', { transform: grow(1.5) });
    expectLeft(WHOLE);
    expect(row(planData().stages[0])).toMatchObject({ extent: 0, resized: RESIZED_NOTICE });
    // Smaller is not resected, either.
    place(second.id, 'tumor', { transform: grow(0.5) });
    expectLeft(WHOLE);
    expect(row().resized).toBe(RESIZED_NOTICE);
  });

  it('is that of the operation when the tumor was scaled with Transform before it', async () => {
    await transformBy(grow(1.25), 'Scale');
    expect(currentStage().name).toBe('Scale Tumor');
    expectLeft(WHOLE);
    await debulk();
    expect(currentStage().name).toBe('Tumor resection');
    expectLeft(volume(versionNow()) / 1.25 ** 3);
    expect(row().extent).toBeCloseTo(0.592, 3);
    expect(row().resized).toBe(RESIZED_NOTICE);
    // What is made smaller after that is as much of the tumor as before.
    const left = row().residualMm3!;
    await transformBy(grow(0.8), 'Scale');
    expectLeft(left);
  });

  it('follows every size that the tumor had while it was operated on', async () => {
    const leave = (radius: number) => commit('carve', { label: 'Aspirate', changes: [{ meshId: 'tumor', mesh: icosphere(radius, 6) }] });
    addStep('Approach');
    await transformBy(grow(1.25), 'Scale');
    await leave(14);
    await transformBy(grow(1.1), 'Scale');
    await leave(12);
    expect(currentStage().operations).toHaveLength(2);
    expectLeft(volume(versionNow()) / (1.25 * 1.1) ** 3);
    // Back to the patient's anatomy, it has its own size again.
    resetToReconstruction('tumor');
    expectLeft(WHOLE);
    await leave(10);
    expectLeft(volume(versionNow()));
  });

  it('counts the parts that were separated from it in the size they come from', async () => {
    const [near, far] = [icosphere(10, 8), icosphere(6, 8, [30, 0, 0])];
    await openBench({ tumor: mergeMeshes([near, far]) });
    await transformBy(grow(1.25), 'Scale');
    await separateParts();
    const parts = currentStage().objects;
    expect(parts).toHaveLength(2);
    expect(row()).toMatchObject({ resized: RESIZED_NOTICE });
    expect(row().residualMm3).toBeCloseTo(enclosedVolume(near)! + enclosedVolume(far)!, 4);
    expect(figures().extent).toBeCloseTo(0, 4);
    // One of them is taken out as it is, and the other one is made smaller by hand first.
    const [, part] = parts;
    await transformBy(grow(0.5), 'Scale');
    await runOperation(resect, { meshId: part.mesh_id, method: 'complete', rimMm: 3, corridor: null, around: [] }, 'Resecting');
    const rest = currentStage().objects.filter((o) => o.mesh_id === 'tumor');
    expect(row().residualMm3).toBeCloseTo(rest.reduce((sum, o) => sum + volume(o.version_id), 0) / 1.25 ** 3, 4);
  });

  it('is not given when the size was changed after the operation, until the step is updated', async () => {
    await transformBy(grow(1.25), 'Scale');
    const scaled = currentStage();
    await debulk();
    const left = row().residualMm3!;
    const resected = currentStage();
    showStep(scaled.id);
    await transformBy(grow(1.2), 'Scale');
    showStep(resected.id);
    expect(row()).toMatchObject({ residualMm3: null, extent: null, resized: SIZE_UNKNOWN_NOTICE });
    expect(figures().extent).toBeUndefined();
    expect(figureCell('extent', figures())?.text).toBe('–');
    expect(figureCell('residual', figures())?.notice).toContain(SIZE_UNKNOWN_NOTICE);
    await updateFollowing(scaled.id);
    expectLeft(volume(versionNow()) / 1.5 ** 3);
    expect(row().residualMm3!).toBeLessThan(left);
  });
});
