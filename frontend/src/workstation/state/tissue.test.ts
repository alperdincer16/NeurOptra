import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Matrix4Elements, Mesh, MeshVersion, PlanStage, TissueRecord } from '@/lib/api/types';
import { enclosedVolume } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes as joined } from '@/lib/geometry/parts';
import { box } from '@/lib/geometry/testing/shapes';
import { IDENTITY } from '@/lib/vec';
import { session } from '../session';
import { resetTransform, transformBy } from '../tools/edit';
import { useCase } from './case';
import { applyCut, previewCut } from './cut';
import { setSelection } from './edit';
import { addStep, openBench, place, shownIn, showStep, structure } from './edit.fixtures';
import { noteFinalIds } from './ids';
import { resections, resetMeasures, RESIZED_NOTICE, type Size } from './measures';
import { combineMeshes, mergeMeshes, resetToReconstruction, restoreVersion, separateParts, separateRegion } from './mesh-tools';
import { duplicateObject, removeObject, setVisible } from './objects';
import { commit, commitCorrection, runOperation, updateFollowing } from './operations';
import { applyIds, changeData, changeStage, currentStage, localVersions, planData, redo, undo, usePlan } from './plan';
import { adoptMeshes, removeStage } from './plan-data';
import { openFigures, storedVolumes } from './plans';
import { resect } from './surgery';
import { heldBy, JOINED_NOTICE, MISSING_NOTICE, noteVersions, readTissue, recordFor, recordOf, resetTissue, SIZES_NOTICE, tumorsLeft, TWICE_NOTICE, UNMARKED_NOTICE, UNRECORDED_NOTICE, useTissue } from './tissue';
import { setOptions } from './tool-options';
import { setView } from './view';

// A workstation without a browser: see edit.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

/** 8 mL, 1 mL and 27 mL, side by side */
const PARTS = { tumor: box([20, 20, 20], 4), second: box([10, 10, 10], 2, [30, 0, 0]), edema: box([30, 30, 30], 2, [0, 50, 0]) };
const MESHES = [structure('tumor'), structure('second', { structure: 'tumor', name: 'Second' }), structure('edema')];
const grow = (k: number): Matrix4Elements => [k, 0, 0, 0, 0, k, 0, 0, 0, 0, k, 0, 0, 0, 0, 1];
/** Takes out all but a rim of 3 mm of it, as the step shows it */
const debulk = (meshId = 'tumor') => runOperation(resect, { meshId, method: 'debulk', rimMm: 3, corridor: null, around: [] }, 'Debulking');
const ml = (mesh: MeshData): number => enclosedVolume(mesh)! / 1000;
const shape = (versionId: string): MeshData => session().meshes.exact(versionId)!;
const shownNow = (meshId = 'tumor') => shownIn(currentStage().id, meshId)!;
const meshes = () => useCase.getState().meshes;
const choose = (meshId: string): void => setView({ selectedMesh: meshId });

type Said = [name: string, original: number | null, left: number | null, why?: string];
const round = (volume: number | null | undefined): number | null => (volume == null ? null : Math.round(volume * 1e4) / 1e4);
/**
 * What a step says of each tumor: what it was, and what is left of it in mL. The comparison of plans has to agree: it
 * gives the sum for the last step, and no figure when that is not known of one of them.
 */
function said(stage: PlanStage = currentStage()): Said[] {
  const versions = [...new Set(planData().stages.flatMap((s) => s.objects.map((o) => o.version_id)))].filter((id) => session().meshes.exact(id));
  const sizes = Object.fromEntries(versions.map((id): [string, Size] => [id, { areaMm2: 0, volumeMm3: enclosedVolume(shape(id))!, overlapMm3: 0 }]));
  const { rows, needed } = resections(planData(), stage, sizes);
  expect(needed).toEqual([]);
  if (stage.id === planData().stages.at(-1)!.id) {
    const figures = openFigures(usePlan.getState().document, meshes(), storedVolumes(versions.map((id) => ({ id, volume_ml: ml(shape(id)) }))));
    const sum = (key: 'originalMm3' | 'residualMm3') => rows.reduce<number | null>((total, row) => (total === null || row[key] === null ? null : total + row[key]! / 1000), 0);
    const [original, left] = [sum('originalMm3'), sum('residualMm3')];
    if (original === null || left === null) expect(figures).not.toMatchObject({ extent: expect.anything() });
    else if (original) expect([figures.residual, figures.extent]).toEqual([expect.closeTo(left, 4), expect.closeTo(Math.max(0, 1 - left / original) * 100, 1)]);
    // What is not known is not said to be resized.
    const why = rows.flatMap((row) => row.unknown ?? []);
    const told = new Set([...(why.length ? why : rows.flatMap((row) => row.resized ?? [])), ...(figures.extent !== undefined && figures.outdated ? [figures.outdated] : [])]);
    expect(new Set(figures.inexact?.extent ?? [])).toEqual(told);
  }
  for (const row of rows) expect(row.extent).toEqual(row.originalMm3 && row.residualMm3 !== null ? expect.closeTo(Math.max(0, 1 - row.residualMm3 / row.originalMm3), 4) : null);
  return rows.map((row) => [row.name, round(row.originalMm3 && row.originalMm3 / 1000), round(row.residualMm3 === null ? null : row.residualMm3 / 1000), ...(row.unknown ? [row.unknown] : [])] as Said);
}
const resized = (): (string | undefined)[] => resections(planData(), currentStage(), {}).rows.map((row) => row.resized);

beforeEach(async () => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
  resetMeasures();
  resetTissue();
  localVersions.clear();
  await openBench(PARTS, MESHES);
  setOptions('transform', { target: 'object', falloffMm: 0 });
});

describe('tumors that one surface holds together', () => {
  it('are one, with what is left of both: nothing was taken out by merging them', async () => {
    expect(said()).toEqual([['Tumor', 8, 8], ['Second', 1, 1]]);
    await mergeMeshes('second');
    expect(currentStage().name).toBe('Merge Second into Tumor');
    expect(said()).toEqual([['Tumor and Second', 9, 9]]);
    expect(said(planData().stages[0])).toEqual([['Tumor', 8, 8], ['Second', 1, 1]]);
    await debulk();
    const left = round(ml(shape(shownNow().version_id)));
    expect(left).toBeLessThan(7);
    expect(said()).toEqual([['Tumor and Second', 9, left]]);
    undo();
    expect(said()).toEqual([['Tumor and Second', 9, 9]]);
    undo();
    expect(said()).toEqual([['Tumor', 8, 8], ['Second', 1, 1]]);
    redo();
    redo();
    expect(said()).toEqual([['Tumor and Second', 9, left]]);
  });

  it('give no figure when they are united because they overlap: what they share is in both originals, and nothing was taken out', async () => {
    // One that reaches into the tumor, and a cyst in the middle of it
    for (const second of [box([10, 10, 10], 2, [14, 0, 0]), box([10, 10, 10], 2)]) {
      vi.mocked(toast.warn).mockClear();
      await openBench({ ...PARTS, second }, MESHES);
      await mergeMeshes('second');
      const [, { action }] = vi.mocked(toast.warn).mock.calls[0] as [string, { action: { label: string; run: () => void } }];
      expect(action.label).toBe('Unite');
      action.run();
      await vi.waitFor(() => expect(currentStage().name).toBe('Unite Second with Tumor'));
      expect(said()).toEqual([['Tumor and Second', 9, null, SIZES_NOTICE]]);
      await debulk();
      expect(said()).toEqual([['Tumor and Second', 9, null, SIZES_NOTICE]]);
      expect(await recordFor(localVersions.get(shownNow().version_id)!.tissue)).toEqual({ scale: null, tumors: ['tumor', 'second'], other: false });
    }
  });

  it('have the figure of both when they share next to nothing, and none when that cannot be measured', async () => {
    const offered = async () => {
      vi.mocked(toast.warn).mockClear();
      await mergeMeshes('second');
      vi.mocked(toast.warn).mock.calls[0][1]!.action!.run();
      await vi.waitFor(() => expect(currentStage().name).toBe('Unite Second with Tumor'));
    };
    const united = () => combineMeshes('second', 'union').then(() => removeObject('second'));
    for (const unite of [offered, united]) {
      await openBench({ ...PARTS, second: box([10, 10, 10], 2, [14.98, 0, 0]) }, MESHES); // 2 of 9000 mm³
      await unite();
      expect(said()).toEqual([['Tumor and Second', 9, 8.998]]);
      await debulk();
      expect(said()).toEqual([['Tumor and Second', 9, round(ml(shape(shownNow().version_id)))]]);
      await openBench({ ...PARTS, second: box([10, 10, 10], 2, [14, 0, 0]) }, MESHES);
      await unite();
      expect(said()).toEqual([['Tumor and Second', 9, null, SIZES_NOTICE]]);
      await openBench({ ...PARTS, second: box([10, 10, 10], 2, [14.98, 0, 0]) }, MESHES);
      const { geometry } = session();
      const measure = geometry.measure.bind(geometry);
      vi.spyOn(geometry, 'measure').mockImplementation(async (mesh) => ({ ...(await measure(mesh)), ...(mesh === shape('second-v1') && { volumeMm3: null }) }));
      await unite();
      expect(said()).toEqual([['Tumor and Second', 9, null, SIZES_NOTICE]]);
    }
  });

  it('have the figure of both when one was united with the other and then removed because it is in there, and none when it is in other tissue', async () => {
    for (const kept of ['edema', 'tumor']) {
      const other = kept === 'edema' ? 'tumor' : 'second';
      for (const later of [true, false]) {
        await openBench(PARTS, MESHES);
        if (later) addStep('Surgery');
        choose(kept);
        await combineMeshes(other, 'union');
        // It belongs to the step, like a merge. The reconstruction has nothing of the other one.
        expect(usePlan.getState().document.corrected).toEqual({});
        expect(shownIn(planData().stages[0].id, kept)!.version_id).toBe(`${kept}-v1`);
        expect(planData().stages).toHaveLength(2);
        await removeObject(other);
        const rows = said();
        expect(rows.find(([name]) => name.includes(other === 'tumor' ? 'Tumor' : 'Second'))).toEqual(kept === 'edema' ? ['Tumor', 8, null, JOINED_NOTICE] : ['Tumor and Second', 9, 9]);
        if (kept === 'edema') continue;
        await debulk();
        expect(said()).toEqual([['Tumor and Second', 9, round(ml(shape(shownNow().version_id)))]]);
      }
    }
  });

  it('give no figure when one of them was joined as a copy and stays where it is, because it would count twice', async () => {
    await debulk();
    const before = said();
    await combineMeshes('second', 'union');
    expect(currentStage().objects.map((o) => o.mesh_id)).toContain('second');
    expect(said()).toEqual([['Tumor and Second', 9, null, TWICE_NOTICE]]);
    // What another structure was taken away from, or was cut to, has nothing of that one.
    undo();
    await session().meshes.put('second-v1', box([10, 10, 10], 2, [14, 0, 0]));
    for (const kind of ['subtract', 'intersect'] as const) {
      await combineMeshes('second', kind);
      const left = round(ml(shape(shownNow().version_id)))!;
      expect(left).toBeLessThan(before[0][2]!);
      expect(said()).toEqual([['Tumor', 8, left], ['Second', 1, 1]]);
      undo();
    }
  });

  it('give no figure when one was merged into other tissue', async () => {
    choose('edema');
    await mergeMeshes('second');
    expect(said()).toEqual([['Tumor', 8, 8], ['Second', 1, null, JOINED_NOTICE]]);
    await debulk('edema');
    expect(said()[1]).toEqual(['Second', 1, null, JOINED_NOTICE]);
    // The other way round it is not known, either.
    undo();
    undo();
    choose('tumor');
    await mergeMeshes('edema');
    expect(said()).toEqual([['Tumor', 8, null, JOINED_NOTICE], ['Second', 1, 1]]);
  });

  it('give a figure as long as both had the same size when they were joined', async () => {
    choose('second');
    await transformBy(grow(2), 'Scale');
    choose('tumor');
    await mergeMeshes('second');
    expect(said()).toEqual([['Tumor and Second', 9, null, SIZES_NOTICE]]);
    await debulk();
    expect(said()).toEqual([['Tumor and Second', 9, null, SIZES_NOTICE]]);
    undo();
    undo();
    await transformBy(grow(2), 'Scale');
    await mergeMeshes('second');
    expect(said()).toEqual([['Tumor and Second', 9, 9]]);
    expect(resized()).toEqual([RESIZED_NOTICE]);
    await debulk();
    expect(said()).toEqual([['Tumor and Second', 9, round(ml(shape(shownNow().version_id)) / 8)]]);
  });

  it('are told apart by what the first step has of them', async () => {
    // A third one was added later. It is not one of those that the plan started with.
    await mergeMeshes('second');
    const without = { ...planData(), stages: planData().stages.map((stage, i) => (i ? stage : { ...stage, objects: stage.objects.filter((o) => o.mesh_id !== 'second') })) };
    const { groups } = tumorsLeft(without, without.stages[1], meshes());
    expect(groups.map(({ tumors, why }) => [tumors.map((mesh) => mesh.id), why])).toEqual([[['tumor'], JOINED_NOTICE]]);
  });
});

describe('a tumor that was resized before it was operated on', () => {
  /** Scaled to 60 percent in a step of its own and debulked in the next one */
  async function scaledAndDebulked(): Promise<{ steps: PlanStage[]; left: Said[] }> {
    await openBench({ tumor: PARTS.tumor }, [structure('tumor')]);
    await transformBy(grow(0.6), 'Scale');
    await debulk();
    const left = said();
    expect(left).toEqual([['Tumor', 8, round(ml(shape(shownNow().version_id)) / 0.6 ** 3)]]);
    expect(resized()).toEqual([RESIZED_NOTICE]);
    return { steps: planData().stages, left };
  }

  it('keeps its figure when the operated surface is put into the step where it was resized', async () => {
    const { steps, left } = await scaledAndDebulked();
    const { version_id } = shownNow();
    showStep(steps[1].id);
    await restoreVersion({ id: version_id, kind: 'simulated', number: 2 }, 'tumor');
    expect(shownNow()).toMatchObject({ version_id, transform: IDENTITY });
    expect(said()).toEqual(left);
    expect(resized()).toEqual([RESIZED_NOTICE]);
    showStep(steps[2].id);
    expect(said()).toEqual(left);
  });

  it('keeps its figure when the step is deleted in which it was resized, or the resize is taken back there', async () => {
    const { steps, left } = await scaledAndDebulked();
    changeData('Delete step', (data) => removeStage(data, steps[1].id));
    expect(said()).toEqual(left);
    undo();
    showStep(steps[1].id);
    resetTransform('tumor');
    expect(said()).toEqual([['Tumor', left[0][1], left[0][1]]]);
    showStep(steps[2].id);
    expect(said()).toEqual(left);
    // Run again, it is operated on in its own size.
    await updateFollowing(steps[1].id);
    expect(said()).toEqual([['Tumor', left[0][1], round(ml(shape(shownNow().version_id)))]]);
    expect(resized()).toEqual([undefined]);
  });

  it('says of a surface in the first step that it was resized', async () => {
    const { steps, left } = await scaledAndDebulked();
    place(steps[0].id, 'tumor', { version_id: shownNow().version_id });
    const [[, , rest]] = left;
    expect(said()).toEqual([['Tumor', rest, rest]]);
    expect(said(planData().stages[0])).toEqual([['Tumor', rest, rest]]);
  });
});

describe('a model that was built from a mask of what is left of a tumor', () => {
  it('is no second tumor, and changes no figure', async () => {
    const built = structure('built', { origin: 'simulation', structure: 'tumor', source_method: 'manual', name: 'Tumor (from surface)' });
    await openBench({ ...PARTS, built: box([20, 20, 15], 4, [0, 0, 40]) }, [...MESHES, built]);
    expect(said()).toEqual([['Tumor', 8, 8], ['Second', 1, 1]]);
    await debulk();
    const left = said();
    expect(left[0][2]).toBeLessThan(8);
    await debulk('built');
    expect(said()).toEqual(left);
    // Nobody has to find out by himself that it is shown and not counted.
    const leftOut = () => resections(planData(), currentStage(), {}).leftOut;
    expect(leftOut()).toBe('“Tumor (from surface)” is a model of a simulated surface. It is not counted as a tumor.');
    setVisible(['built'], false);
    expect(leftOut()).toBeNull();
    undo();
    // Joined with the tumor it is there twice.
    await mergeMeshes('built');
    expect(said()).toEqual([['Tumor', 8, null, JOINED_NOTICE], ['Second', 1, 1]]);
    undo();
    await removeObject('built');
    expect(said()).toEqual(left);
  });

  it('is measured like any other in a plan that starts with it instead', async () => {
    const built = structure('built', { origin: 'simulation', structure: 'tumor', source_method: 'manual', name: 'Tumor (from surface)' });
    await openBench({ ...PARTS, built: box([20, 20, 15], 4) }, [...MESHES, built]);
    changeData('Without the tumors', (data) => ({ ...data, stages: data.stages.map((stage) => ({ ...stage, objects: stage.objects.filter((o) => ['built', 'edema'].includes(o.mesh_id)) })) }));
    expect(said()).toEqual([['Tumor (from surface)', 6, 6]]);
    expect(resections(planData(), currentStage(), {}).leftOut).toBeNull();
    await debulk('built');
    expect(said()).toEqual([['Tumor (from surface)', 6, round(ml(shape(shownNow('built').version_id)))]]);
  });
});

describe('the parts of a tumor', () => {
  it('do not include a copy of it', async () => {
    await duplicateObject('tumor');
    expect(currentStage().objects).toHaveLength(4);
    expect(said()).toEqual([['Tumor', 8, 8], ['Second', 1, 1]]);
    await debulk();
    const left = round(ml(shape(shownNow().version_id)))!;
    expect(said()).toEqual([['Tumor', 8, left], ['Second', 1, 1]]);
    // What is done to the copy changes nothing, and it does not stand for a tumor that was taken out.
    const copy = currentStage().objects.find((o) => meshes().find((m) => m.id === o.mesh_id)!.name === 'Tumor (copy)')!;
    await debulk(copy.mesh_id);
    expect(said()).toEqual([['Tumor', 8, left], ['Second', 1, 1]]);
    await removeObject('tumor');
    expect(said()).toEqual([['Tumor', 8, 0], ['Second', 1, 1]]);
  });

  it('count until they are hidden or deleted, however they were divided', async () => {
    const cut = async () => {
      const halves = [box([10, 20, 20], 2, [-5, 0, 0]), box([10, 20, 20], 2, [5, 0, 0])];
      await previewCut('tumor', { a: halves[0], b: halves[1] }, { stageId: currentStage().id, versionId: 'tumor-v1', transform: IDENTITY });
      setOptions('cut', { result: 'separate' });
      await applyCut();
    };
    const region = async () => {
      setSelection(shownNow(), { mode: 'face', elements: Uint32Array.from({ length: shape('tumor-v1').indices.length / 3 / 2 }, (_, i) => i) });
      await separateRegion();
    };
    const loose = async () => {
      await openBench({ ...PARTS, tumor: joined([box([20, 20, 10], 2, [0, 0, -5]), box([20, 20, 10], 2, [0, 0, 15])]) }, MESHES);
      await separateParts();
    };
    for (const divide of [cut, region, loose]) {
      await openBench(PARTS, MESHES);
      await divide();
      const part = currentStage().objects.find((o) => !(o.mesh_id in PARTS))!;
      expect(part, divide.name).toBeDefined();
      const record = recordOf(meshes().find((m) => m.id === part.mesh_id)!, part.version_id);
      const sides = [expect.stringMatching(/^[0-9a-f]{32}\.1$/) as string];
      expect(record, divide.name).toEqual({ scale: 1, tumors: ['tumor'], other: false, pieces: [['tumor', ...sides]] });
      if (divide === region) continue; // it is an open surface
      expect(said()[0], divide.name).toEqual(['Tumor', 8, 8]);
      setVisible([part.mesh_id], false);
      expect(said()[0], divide.name).toEqual(['Tumor', 8, 4]);
      setVisible([part.mesh_id], true);
      await removeObject(part.mesh_id);
      expect(said()[0], divide.name).toEqual(['Tumor', 8, 4]);
      // The tumor itself counts also while it is hidden.
      setVisible(['tumor'], false);
      expect(said()[0], divide.name).toEqual(['Tumor', 8, 4]);
    }
  });

  it('keep the size of what they were separated from, and what is cut from them has it as well', async () => {
    await openBench({ ...PARTS, tumor: joined([box([20, 20, 10], 2, [0, 0, -5]), box([20, 20, 10], 2, [0, 0, 15])]) }, MESHES);
    await transformBy(grow(0.5), 'Scale');
    await separateParts();
    expect(said()[0]).toEqual(['Tumor', 8, 8]);
    const part = currentStage().objects.find((o) => !(o.mesh_id in PARTS))!;
    await commit('carve', { label: 'Aspirate', changes: [{ meshId: part.mesh_id, mesh: box([5, 5, 5], 1, [0, 0, 7.5]) }] });
    expect(said()[0]).toEqual(['Tumor', 8, 5]); // 0.125 mL, which were 1 mL
    expect(resized()[0]).toBe(RESIZED_NOTICE);
  });

  describe('beside what has the same tissue', () => {
    const IN_TWO = () => ({ ...PARTS, tumor: joined([box([20, 20, 15], 1), box([10, 10, 20], 1, [40, 0, 0])]) });
    const TWICE: Said = ['Tumor', 8, null, TWICE_NOTICE];
    const partNow = () => currentStage().objects.find((o) => !(o.mesh_id in PARTS))!.mesh_id;

    it('give no figure: the tumor as reconstructed, and what is made of that', async () => {
      await openBench(IN_TWO(), MESHES);
      await separateParts();
      const divided = shownNow().version_id;
      expect(said()[0]).toEqual(['Tumor', 8, 8]);
      resetToReconstruction('tumor');
      expect(said()[0]).toEqual(TWICE);
      await debulk();
      expect(said()[0]).toEqual(TWICE);
      // Without the part there is no doubt any more, and neither is there with the main piece in its place.
      setVisible([partNow()], false);
      expect(said()[0]).toEqual(['Tumor', 8, round(ml(shape(shownNow().version_id)))]);
      setVisible([partNow()], true);
      await restoreVersion({ id: divided, kind: 'simulated', number: 2 }, 'tumor');
      expect(said()[0]).toEqual(['Tumor', 8, 8]);
    });

    it('give no figure when the tumor was divided once more', async () => {
      await openBench(IN_TWO(), MESHES);
      await separateParts();
      const first = partNow();
      resetToReconstruction('tumor');
      await separateParts();
      expect(currentStage().objects).toHaveLength(5);
      expect(said()[0]).toEqual(TWICE);
      await removeObject(first);
      expect(said()[0]).toEqual(['Tumor', 8, 8]);
    });

    it('give no figure with a version from before they were divided, or from after they were merged', async () => {
      await openBench(IN_TWO(), MESHES);
      await debulk();
      const whole = shownNow().version_id;
      const left = said()[0];
      await separateParts();
      expect(currentStage().objects.length).toBeGreaterThan(4);
      const divided = currentStage().objects;
      expect(said()[0]).toEqual(left);
      await restoreVersion({ id: whole, kind: 'simulated', number: 2 }, 'tumor');
      expect(said()[0]).toEqual(TWICE);
      undo();
      // All of it together again, in a step that still shows a part of it
      const step = addStep('Together');
      for (const { mesh_id } of divided.filter((o) => !(o.mesh_id in PARTS) && meshes().find((m) => m.id === o.mesh_id)!.structure === 'tumor')) await mergeMeshes(mesh_id);
      const together = shownNow().version_id;
      expect(said()[0]).toEqual(left);
      showStep(planData().stages.at(-2)!.id);
      expect(currentStage().id).not.toBe(step.id);
      await restoreVersion({ id: together, kind: 'simulated', number: 3 }, 'tumor');
      expect(said()[0]).toEqual(TWICE);
    });

    it('give no figure when a tumor is there that was merged into the other one', async () => {
      const before = addStep('Before').id;
      addStep('Merge');
      await mergeMeshes('second');
      const merged = shownNow().version_id;
      expect(said()).toEqual([['Tumor and Second', 9, 9]]);
      showStep(before);
      await restoreVersion({ id: merged, kind: 'simulated', number: 2 }, 'tumor');
      expect(said()).toEqual([['Tumor and Second', 9, null, TWICE_NOTICE]]);
      await removeObject('second');
      expect(said()).toEqual([['Tumor and Second', 9, 9]]);
    });

    it('keep their figure as long as each has a part of its own, whatever they are merged with', async () => {
      await openBench({ ...PARTS, second: joined([box([10, 10, 5], 1, [30, 0, 0]), box([5, 10, 5], 1, [50, 0, 0]), box([5, 5, 10], 1, [70, 0, 0])]) }, MESHES);
      choose('second');
      await separateParts();
      const [one, two] = currentStage().objects.filter((o) => !(o.mesh_id in PARTS)).map((o) => o.mesh_id);
      // A part of the second tumor belongs to the first one. The rest of it stays where it is.
      choose('tumor');
      await mergeMeshes(one);
      expect(said()).toEqual([['Tumor and Second', 9, 9]]);
      // And the other part goes back to where it was.
      choose('second');
      await mergeMeshes(two);
      expect(said()).toEqual([['Tumor and Second', 9, 9]]);
      await debulk();
      expect(said()).toEqual([['Tumor and Second', 9, round(0.75 + ml(shape(shownNow().version_id)))]]);
      const held = localVersions.get(shownNow('second').version_id)!.tissue;
      const cut = (await recordFor(held))!.pieces![0][1].split('.')[0];
      expect(await recordFor(held)).toEqual({ scale: 1, tumors: ['second'], other: false, pieces: [['second', `${cut}.0/3`], ['second', `${cut}.2/3`]] });
    });

    it('give no figure when both were merged into one surface', async () => {
      await openBench(IN_TWO(), MESHES);
      await separateParts();
      const part = partNow();
      // Moved aside, it does not overlap with the whole tumor.
      place(currentStage().id, part, { transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 40, 1] });
      resetToReconstruction('tumor');
      await mergeMeshes(part);
      expect(currentStage().objects).toHaveLength(3);
      expect(said()[0]).toEqual(['Tumor', 8, null, SIZES_NOTICE]);
    });
  });

  it('do not include the cavity that is left, also when the step is run again', async () => {
    await debulk();
    expect(currentStage().objects.map((o) => meshes().find((m) => m.id === o.mesh_id)!.structure)).toContain('cavity');
    const before = said();
    await commitCorrection('tumor', box([22, 22, 22], 4), 'Correct the tumor');
    await updateFollowing(planData().stages[0].id);
    const [[name, original, left]] = said();
    expect([name, original]).toEqual(['Tumor', round(22 ** 3 / 1000)]);
    expect(left).toBe(round(ml(shape(shownNow().version_id))));
    expect(left).toBeGreaterThan(before[0][2]!);
  });
});

describe('a tumor that is not in the step any more', () => {
  const LOOSE = { ...PARTS, tumor: joined([box([20, 20, 15], 1), box([10, 10, 20], 1, [40, 0, 0])]) }; // 6 and 2 mL
  const lost = (name: string, original: number): Said => [name, original, null, MISSING_NOTICE];
  const version = (id: string) => ({ id, kind: 'simulated' as const, number: 2 });
  const parts = (): string[] => currentStage().objects.map((o) => o.mesh_id).filter((id) => !(id in PARTS));
  /** As when somebody deletes it from the case, while the plan is open */
  const loseFromCase = (meshId: string): void => {
    useCase.setState({ meshes: meshes().filter((m) => m.id !== meshId) });
    changeData('Structures of the case', (data) => adoptMeshes(data, meshes()));
  };

  it('was not resected when the surface that it was merged into is exchanged', async () => {
    await mergeMeshes('second');
    resetToReconstruction('tumor');
    expect(said()).toEqual([['Tumor', 8, 8], lost('Second', 1)]);
    undo();
    loseFromCase('tumor');
    expect(said()).toEqual([lost('Second', 1)]);

    await openBench(PARTS, MESHES);
    await debulk();
    const debulked = shownNow().version_id;
    const left = round(ml(shape(debulked)));
    const merge = addStep('Merge');
    await mergeMeshes('second');
    addStep('Later');
    await restoreVersion(version(debulked), 'tumor');
    expect(said()).toEqual([['Tumor', 8, left], lost('Second', 1)]);
    changeData('Delete step', (data) => removeStage(data, merge.id));
    expect(said()).toEqual([['Tumor', 8, left], lost('Second', 1)]);

    // Also when all of it was in other tissue
    await openBench(PARTS, MESHES);
    choose('edema');
    await mergeMeshes('tumor');
    resetToReconstruction('edema');
    expect(said()).toEqual([lost('Tumor', 8), ['Second', 1, 1]]);
  });

  it('was not resected in part when a part of it is lost that was merged back', async () => {
    await openBench(LOOSE, MESHES);
    await separateParts();
    const divided = shownNow().version_id;
    await mergeMeshes(parts()[0]);
    expect(said()[0]).toEqual(['Tumor', 8, 8]);
    await restoreVersion(version(divided), 'tumor');
    expect(said()[0]).toEqual(lost('Tumor', 8));
    // With the part in the step all of it is there, and it counts while it is shown.
    undo();
    undo();
    expect(said()[0]).toEqual(['Tumor', 8, 8]);
    setVisible(parts(), false);
    expect(said()[0]).toEqual(['Tumor', 8, 6]);
  });

  it('is not complete without the third of three parts, also when nothing in the plan tells of that one any more', async () => {
    await openBench({ ...PARTS, tumor: joined([box([20, 20, 15], 1), box([10, 10, 10], 1, [40, 0, 0]), box([10, 10, 10], 1, [60, 0, 0])]) }, MESHES);
    const divide = addStep('Divide');
    await separateParts();
    const merge = addStep('Merge');
    choose('edema');
    await mergeMeshes(parts()[1]);
    addStep('Later');
    resetToReconstruction('edema');
    expect(said()[0]).toEqual(lost('Tumor', 8));
    for (const { id } of [merge, divide]) changeData('Delete step', (data) => removeStage(data, id));
    expect(planData().stages.flatMap((stage) => stage.operations)).toEqual([]);
    expect(said()[0]).toEqual(lost('Tumor', 8));
  });

  it('was not resected when it was removed because another surface has it as well', async () => {
    await combineMeshes('second', 'union');
    await removeObject('second');
    expect(said()).toEqual([['Tumor and Second', 9, 9]]);
    resetToReconstruction('tumor');
    expect(said()).toEqual([['Tumor', 8, 8], lost('Second', 1)]);
    undo();
    addStep('Later');
    resetToReconstruction('tumor');
    expect(said()).toEqual([['Tumor', 8, 8], lost('Second', 1)]);

    // The same with a part of a tumor
    await openBench(LOOSE, MESHES);
    await separateParts();
    const divided = shownNow().version_id;
    const [part] = parts();
    await combineMeshes(part, 'union');
    await removeObject(part);
    addStep('Later');
    await restoreVersion(version(divided), 'tumor');
    expect(said()[0]).toEqual(lost('Tumor', 8));
  });

  it('was not resected when the surface that had it as well is exchanged after it was removed, or used up', async () => {
    const unite = addStep('Unite');
    await combineMeshes('second', 'union');
    const later = addStep('Later');
    await removeObject('second');
    expect(said()).toEqual([['Tumor and Second', 9, 9]]);
    resetToReconstruction('tumor');
    expect(said()).toEqual([['Tumor', 8, 8], lost('Second', 1)]);
    // What is made of the exchanged surface says nothing of the one that was there before.
    await debulk();
    const left = round(ml(shape(shownNow().version_id)));
    expect(said()).toEqual([['Tumor', 8, left], lost('Second', 1)]);
    addStep('Closure');
    expect(said()).toEqual([['Tumor', 8, left], lost('Second', 1)]);

    // Nothing tells what the step began with once the one that it was made from has changed, or is gone.
    showStep(unite.id);
    resetToReconstruction('tumor');
    expect(said(planData().stages.find(({ id }) => id === later.id))).toEqual([['Tumor', 8, left], lost('Second', 1)]);
    changeData('Delete step', (data) => removeStage(data, unite.id));
    expect(said(planData().stages.find(({ id }) => id === later.id))).toEqual([['Tumor', 8, left], lost('Second', 1)]);

    // All in one step
    await openBench(PARTS, MESHES);
    choose('edema');
    await combineMeshes('tumor', 'union');
    await removeObject('edema');
    choose('second');
    await mergeMeshes('tumor');
    resetToReconstruction('second');
    expect(said()).toEqual([lost('Tumor', 8), ['Second', 1, 1]]);
  });

  it('was resected when no surface had it as well, also when one is exchanged by hand or the step before has changed', async () => {
    for (const exchanged of [false, true]) {
      await openBench(PARTS, MESHES);
      const before = addStep('Before');
      addStep('Resection');
      if (exchanged) await combineMeshes('edema', 'union');
      await removeObject('second');
      if (exchanged) resetToReconstruction('tumor');
      expect(said()).toEqual([['Tumor', 8, 8], ['Second', 1, 0]]);
      showStep(before.id);
      await removeObject('edema');
      expect(said(planData().stages[2])).toEqual([['Tumor', 8, 8], ['Second', 1, 0]]);
      changeData('Delete step', (data) => removeStage(data, before.id));
      expect(said(planData().stages[1])).toEqual([['Tumor', 8, 8], ['Second', 1, 0]]);
    }
  });

  it.each([['', true], [', in a plan that does not tell what was there before', false]])('stays resected when a structure without any of it is reset, and then the step before changes%s', async (_which, isTold) => {
    const before = addStep('Before');
    await commit('cut', { label: 'Cut', changes: [{ meshId: 'edema', mesh: box([30, 30, 20], 2, [0, 50, 0]) }] });
    const resection = addStep('Resection');
    const gone = () => said(planData().stages.find(({ id }) => id === resection.id));
    await removeObject('tumor');
    resetToReconstruction('edema');
    if (!isTold) changeStage('As it was stored before', (stage) => ({ ...stage, adjusted: stage.adjusted!.map((mark) => ({ ...mark, before_version_id: undefined })) }));
    expect(gone()).toEqual([['Tumor', 8, 0], ['Second', 1, 1]]);
    showStep(before.id);
    await duplicateObject('second');
    expect(gone()).toEqual([['Tumor', 8, 0], ['Second', 1, 1]]);
    // It can have had some of the tumor then if it has some anywhere in the plan, or if the step is gone.
    const doubtful = isTold ? ['Tumor', 8, 0] : lost('Tumor', 8);
    choose('edema');
    await combineMeshes('tumor', 'union');
    expect(gone()).toEqual([doubtful, ['Second', 1, 1]]);
    undo();
    expect(gone()).toEqual([['Tumor', 8, 0], ['Second', 1, 1]]);
    changeData('Delete step', (data) => removeStage(data, before.id));
    expect(gone()).toEqual([doubtful, ['Second', 1, 1]]);
  });

  it('was not resected when another structure had got it in a step that is gone, and was reset in all others', async () => {
    const unite = addStep('Unite');
    choose('edema');
    await combineMeshes('tumor', 'union');
    const between = addStep('Between');
    const resection = addStep('Resection');
    await removeObject('tumor');
    resetToReconstruction('edema');
    showStep(between.id);
    resetToReconstruction('edema');
    const gone = () => said(planData().stages.find(({ id }) => id === resection.id));
    expect(gone()).toEqual([lost('Tumor', 8), ['Second', 1, 1]]);
    changeData('Delete step', (data) => removeStage(data, unite.id));
    expect(gone()).toEqual([lost('Tumor', 8), ['Second', 1, 1]]);
    // What is done to it then begins with the reconstruction, and that is told as well.
    showStep(resection.id);
    await debulk('second');
    expect(currentStage().operations.at(-1)!.hand).toEqual([{ mesh_id: 'edema', reconstruction: true, before_version_id: expect.stringMatching(/^local-/) as string }]);
    expect(gone()).toEqual([lost('Tumor', 8), ['Second', 1, expect.any(Number) as number]]);
  });

  it('was not resected when nothing but the choice before the operation tells that another surface had it', async () => {
    await combineMeshes('second', 'union');
    const [first, unite] = planData().stages;
    const united = shownNow().version_id;
    addStep('Later');
    changeData('Without it', (data) => ({ ...data, stages: data.stages.map((s) => (s.id === unite.id ? { ...s, operations: [] } : s.id === first.id ? s : { ...s, objects: first.objects, based_on: null })) }));
    await restoreVersion(version(united), 'tumor');
    await removeObject('second');
    resetToReconstruction('tumor');
    changeData('Delete step', (data) => removeStage(data, unite.id));
    expect(JSON.stringify(planData().stages.map((s) => [s.objects, s.operations.map(({ changes }) => changes)]))).not.toContain(united);
    expect(said()).toEqual([['Tumor', 8, 8], lost('Second', 1)]);
    // Its record is asked for like that of every other version that the plan names.
    localVersions.delete(united);
    expect(tumorsLeft(planData(), currentStage(), meshes()).unread).toEqual([{ meshId: 'tumor', versionId: united }]);
  });

  it('was not resected before the step that took it out', async () => {
    const merge = addStep('Merge');
    await mergeMeshes('second');
    const resection = addStep('Resection');
    await removeObject('tumor');
    expect(said()).toEqual([['Tumor', 8, 0], ['Second', 1, 0]]);
    showStep(merge.id);
    resetToReconstruction('tumor');
    expect(said()).toEqual([['Tumor', 8, 8], lost('Second', 1)]);
    undo();
    // Made from the resection, a step goes on without what that took out, also in front of it
    showStep(resection.id);
    const closure = addStep('Closure');
    changeData('Move step', (data) => ({ ...data, stages: [data.stages[0], closure, ...data.stages.slice(1, -1)] }));
    expect(said(planData().stages[1])).toEqual([['Tumor', 8, 0], ['Second', 1, 0]]);
  });

  it('was resected when an operation has taken out the surface that it was merged into', async () => {
    const bones = { skull: box([10, 10, 10], 1, [0, -50, 0]), base: box([10, 10, 10], 1, [30, -50, 0]) };
    await openBench({ ...PARTS, ...bones }, [...MESHES, structure('skull'), structure('base', { structure: 'skull' })]);
    choose('skull');
    await mergeMeshes('base');
    choose('tumor');
    await mergeMeshes('second');
    await removeObject('tumor');
    expect(said()).toEqual([['Tumor', 8, 0], ['Second', 1, 0]]);
    // Without the operation that took it out, nothing tells where it is.
    addStep('Later');
    changeData('Delete step', (data) => removeStage(data, data.stages[1].id));
    expect(said()).toEqual([lost('Tumor', 8), lost('Second', 1)]);
  });

  it('was resected when its parts were merged and taken out, one after the other', async () => {
    await openBench(LOOSE, MESHES);
    await separateParts();
    const [part] = parts();
    choose(part);
    await mergeMeshes('tumor');
    expect(said()[0]).toEqual(['Tumor', 8, 8]);
    await removeObject(part);
    expect(said()[0]).toEqual(['Tumor', 8, 0]);

    await openBench(LOOSE, MESHES);
    await separateParts();
    await removeObject(parts()[0]);
    expect(said()[0]).toEqual(['Tumor', 8, 6]);
    choose('second');
    await mergeMeshes('tumor');
    await removeObject('second');
    expect(said()).toEqual([['Tumor', 8, 0], ['Second', 1, 0]]);
  });

  it('was not taken out by the operation that has divided it', () => {
    const part = structure('part', { origin: 'simulation', structure: 'tumor', parent_mesh_id: 'tumor', plan_id: 'plan-1' });
    useCase.setState({ meshes: [...meshes(), part] });
    useTissue.setState({ known: { 'part-v1': { scale: 1, tumors: ['tumor'], other: false, pieces: [['tumor', 'cut.1']] } } });
    const stage = addStep('Surgery');
    const operate = (type: string, ...made: string[]) => changeData('Divide', (data) => ({ ...data, stages: data.stages.map((s) => (s.id !== stage.id ? s : {
      ...s, objects: s.objects.filter((o) => o.mesh_id !== 'tumor'),
      operations: [{ id: 'cut', type, label: 'Divide', at: '', params: {}, metrics: [], changes: [...made.map((id) => ({ mesh_id: 'part', before_version_id: null, after_version_id: id })), { mesh_id: 'tumor', before_version_id: 'tumor-v1', after_version_id: null }] }],
    })) }));
    operate('resect', 'part-v1');
    expect(said()[0]).toEqual(lost('Tumor', 8));
    operate('resect');
    expect(said()[0]).toEqual(['Tumor', 8, 0]);
    operate('merge');
    expect(said()[0]).toEqual(lost('Tumor', 8));
  });
});

describe('a structure that is called another tissue', () => {
  const call = (id: string, tissue: string): void => useCase.setState({ meshes: meshes().map((m) => (m.id === id ? { ...m, structure: tissue } : m)) });

  it('is no tumor any more', async () => {
    await mergeMeshes('second');
    call('second', 'edema');
    expect(said()).toEqual([['Tumor', 8, null, JOINED_NOTICE]]);
    call('tumor', 'edema');
    expect(said()).toEqual([]);
  });

  it('gives no figure when it was operated on before it was marked as a tumor', async () => {
    await debulk('edema');
    expect(said()).toEqual([['Tumor', 8, 8], ['Second', 1, 1]]);
    call('edema', 'tumor');
    expect(said()[2]).toEqual(['Edema', 27, null, UNMARKED_NOTICE]);
    // From then on it is one.
    undo();
    await debulk('edema');
    expect(said()[2]).toEqual(['Edema', 27, round(ml(shape(shownNow('edema').version_id)))]);
  });

  it('gives no figure when it was divided before it was marked, as long as one part of it is shown', async () => {
    await openBench({ ...PARTS, edema: joined([box([20, 20, 20], 2, [0, 50, 0]), box([10, 10, 10], 2, [40, 50, 0])]) }, MESHES);
    choose('edema');
    await separateParts();
    const part = currentStage().objects.find((o) => !(o.mesh_id in PARTS))!.mesh_id;
    await duplicateObject('edema');
    for (const id of ['edema', part]) call(id, 'tumor');
    expect(said()[2]).toEqual(['Edema', 9, null, UNMARKED_NOTICE]);
    await removeObject('edema');
    expect(said()[2]).toEqual(['Edema', 9, null, UNMARKED_NOTICE]);
    // The copy is none.
    await removeObject(part);
    expect(said()[2]).toEqual(['Edema', 9, 0]);
  });

  it('gives no figure when it was merged into another structure before it was marked', async () => {
    call('second', 'edema');
    choose('edema');
    await mergeMeshes('second');
    call('second', 'tumor');
    expect(said()).toEqual([['Tumor', 8, 8], ['Second', 1, null, MISSING_NOTICE]]);
    // What an operation has taken out is gone all the same.
    await removeObject('tumor');
    expect(said()).toEqual([['Tumor', 8, 0], ['Second', 1, null, MISSING_NOTICE]]);
  });
});

describe('plans from before surfaces said what they are made of', () => {
  const recordless = (...ids: string[]): void => useTissue.setState(({ known }) => ({ known: { ...known, ...Object.fromEntries(ids.map((id) => [id, null])) } }));
  const merge = (kept: string, gone: string, version: string) =>
    ({ id: 'merge', type: 'merge', label: `Merge ${gone} into ${kept}`, at: '', params: {}, metrics: [], changes: [{ mesh_id: kept, before_version_id: `${kept}-v1`, after_version_id: version }, { mesh_id: gone, before_version_id: `${gone}-v1`, after_version_id: null }] });

  it('have no figure for what was operated on, and keep those for the rest', () => {
    recordless('tumor-v2');
    place(addStep('Surgery').id, 'tumor', { version_id: 'tumor-v2' });
    expect(said()).toEqual([['Tumor', 8, null, UNRECORDED_NOTICE], ['Second', 1, 1]]);
  });

  it('do not say that a tumor was taken out which they have merged into another structure', () => {
    for (const [kept, name] of [['tumor', 'Tumor and Second'], ['edema', 'Second']] as const) {
      recordless(`${kept}-v2`);
      const stage = addStep('Surgery');
      changeData('Merge', (data) => ({ ...data, stages: data.stages.map((s) => (s.id === stage.id ? { ...s, operations: [merge(kept, 'second', `${kept}-v2`)], objects: s.objects.filter((o) => o.mesh_id !== 'second').map((o) => (o.mesh_id === kept ? { ...o, version_id: `${kept}-v2` } : o)) } : s)) }));
      expect(said().find(([shown]) => shown === name)).toEqual([name, kept === 'tumor' ? 9 : 1, null, UNRECORDED_NOTICE]);
      undo();
      undo();
    }
  });

  it('do not say so either when the step is deleted in which they had merged it', () => {
    recordless('tumor-v2');
    place(addStep('Merge').id, 'tumor', { version_id: 'tumor-v2' });
    const without = (operations: PlanStage['operations']) => changeData('Later', (data) => ({ ...data, stages: data.stages.map((s, i) => (i ? { ...s, operations, objects: s.objects.filter((o) => o.mesh_id !== 'second') } : s)) }));
    without([]);
    expect(said()).toEqual([['Tumor', 8, null, UNRECORDED_NOTICE], ['Second', 1, null, MISSING_NOTICE]]);
    // An operation that is still there tells that it was taken out.
    without([{ ...merge('tumor', 'second', 'tumor-v2'), type: 'resect', changes: [{ mesh_id: 'second', before_version_id: 'second-v1', after_version_id: null }] }]);
    expect(said()).toEqual([['Tumor', 8, null, UNRECORDED_NOTICE], ['Second', 1, 0]]);
  });

  /** A step without the tumors, or with `shown` instead, after these changes: one operation each, with its type and its label */
  const older = (operations: [type: string, label: string, ...changes: [meshId: string, before: string | null, after: string | null][]][], shown: Record<string, string> = {}): void => {
    const stage = addStep('Surgery');
    changeData('Operate', (data) => ({ ...data, stages: data.stages.map((s) => (s.id !== stage.id ? s : {
      ...s,
      operations: operations.map(([type, label, ...changes], i) => ({ id: `operation-${i}`, type, label, at: '', params: {}, metrics: [], changes: changes.map(([mesh_id, before_version_id, after_version_id]) => ({ mesh_id, before_version_id, after_version_id })) })),
      objects: s.objects.flatMap((o) => (o.mesh_id === 'edema' ? [o] : shown[o.mesh_id] ? [{ ...o, version_id: shown[o.mesh_id] }] : [])),
    })) }));
  };

  it('say that tumors were resected once an operation has taken out the surface that they were merged into', () => {
    recordless('tumor-v2');
    const merged: Parameters<typeof older>[0][number] = ['merge', 'Merge Second into Tumor', ['tumor', 'tumor-v1', 'tumor-v2'], ['second', 'second-v1', null]];
    older([merged, ['remove', 'Remove Tumor', ['tumor', 'tumor-v2', null]]]);
    expect(said()).toEqual([['Tumor', 8, 0], ['Second', 1, 0]]);
    undo();
    older([merged]);
    expect(said()).toEqual([['Tumor', 8, null, MISSING_NOTICE], ['Second', 1, null, MISSING_NOTICE]]);
  });

  it('say that a tumor was resected once all of its parts were taken out, and not before', () => {
    useCase.setState({ meshes: [...meshes(), structure('part', { origin: 'simulation', structure: 'tumor', parent_mesh_id: 'tumor', plan_id: 'plan-1' })] });
    recordless('tumor-v2', 'part-v1');
    const separated: Parameters<typeof older>[0][number] = ['separate', 'Separate Tumor', ['tumor', 'tumor-v1', 'tumor-v2'], ['part', null, 'part-v1']];
    const removed: Parameters<typeof older>[0][number] = ['remove', 'Remove Tumor', ['tumor', 'tumor-v2', null]];
    older([separated, removed, ['remove', 'Remove part', ['part', 'part-v1', null]]], { second: 'second-v1' });
    expect(said()).toEqual([['Tumor', 8, 0], ['Second', 1, 1]]);
    undo();
    older([separated, removed], { second: 'second-v1' });
    expect(said()).toEqual([['Tumor', 8, null, MISSING_NOTICE], ['Second', 1, 1]]);
  });

  it('do not say that a tumor was taken out which the panel has united with another one', () => {
    recordless('tumor-v2');
    older([['optimize', 'Unite Second with Tumor', ['tumor', 'tumor-v1', 'tumor-v2']], ['remove', 'Remove Second', ['second', 'second-v1', null]]], { tumor: 'tumor-v2' });
    expect(said()).toEqual([['Tumor and Second', 9, null, UNRECORDED_NOTICE]]);
  });

  it('can be gone on with: nothing is known of what is made from such a surface', async () => {
    recordless('tumor-v2');
    await session().meshes.put('tumor-v2', box([20, 20, 10], 4));
    place(addStep('Surgery').id, 'tumor', { version_id: 'tumor-v2' });
    await debulk();
    expect(said()[0]).toEqual(['Tumor', 8, null, UNRECORDED_NOTICE]);
    expect(await recordFor(localVersions.get(shownNow().version_id)!.tissue)).toBeUndefined();
  });

  it('do not say that a tumor was taken out which was joined with such a surface since', async () => {
    recordless('edema-v2');
    await session().meshes.put('edema-v2', box([30, 30, 20], 2, [0, 50, 0]));
    place(addStep('Surgery').id, 'edema', { version_id: 'edema-v2' });
    choose('edema');
    await combineMeshes('tumor', 'union');
    await removeObject('tumor');
    expect(said()).toEqual([['Tumor', 8, null, JOINED_NOTICE], ['Second', 1, 1]]);
    expect(await recordFor(localVersions.get(shownNow('edema').version_id)!.tissue)).toEqual({ scale: null, tumors: ['tumor'], other: true });
  });

  it('do not say so either when the step is gone in which they were joined, or when the surface was still to be read', async () => {
    const { stages } = planData();
    for (const read of [true, false]) {
      if (read) recordless('tumor-v2');
      else vi.spyOn(api.meshes, 'versions').mockResolvedValue([{ id: 'tumor-v2', mesh_id: 'tumor', kind: 'simulated', quality: {} } as unknown as MeshVersion]);
      await session().meshes.put('tumor-v2', box([20, 20, 10], 4));
      place(addStep('Surgery').id, 'tumor', { version_id: 'tumor-v2' });
      const merge = addStep('Merge');
      await mergeMeshes('second');
      addStep('Later');
      await debulk();
      changeData('Delete step', (data) => removeStage(data, merge.id));
      if (!read) {
        expect(said()).toEqual([['Tumor', 8, null], ['Second', 1, null]]);
        readTissue(tumorsLeft(planData(), currentStage(), meshes()).unread);
        await vi.waitFor(() => expect(tumorsLeft(planData(), currentStage(), meshes()).unread).toEqual([]));
      }
      expect(said()).toEqual([['Tumor and Second', 9, null, JOINED_NOTICE]]);
      expect(await recordFor(localVersions.get(shownNow().version_id)!.tissue)).toEqual({ scale: null, tumors: ['tumor', 'second'], other: true, pieces: [['tumor', '?tumor-v2.0'], ['second']] });
      changeData('Start again', (data) => ({ ...data, stages, active_stage_id: stages[0].id }));
      resetTissue();
    }
  });
});

describe('a surface whose record is not read yet', () => {
  const stored = (id: string, tissue?: TissueRecord, more: Partial<MeshVersion> = {}): MeshVersion => ({ id, mesh_id: 'tumor', kind: 'simulated', quality: tissue ? { tissue } : {}, ...more }) as unknown as MeshVersion;
  const half: TissueRecord = { scale: 2, tumors: ['tumor'], other: false };

  beforeEach(async () => {
    await session().meshes.put('tumor-v2', box([20, 20, 10], 4));
    place(addStep('Surgery').id, 'tumor', { version_id: 'tumor-v2' });
  });

  it('is asked for once, and says nothing until then, neither a figure nor that it is not known', async () => {
    let answer: (versions: MeshVersion[]) => void = () => undefined;
    const ask = vi.spyOn(api.meshes, 'versions').mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    expect(said()).toEqual([['Tumor', 8, null], ['Second', 1, null]]);
    const { unread } = tumorsLeft(planData(), currentStage(), meshes());
    expect(unread).toEqual([{ meshId: 'tumor', versionId: 'tumor-v2' }]);
    readTissue(unread);
    readTissue(unread);
    expect(ask.mock.calls).toEqual([['tumor']]);
    answer([stored('tumor-v2', half)]);
    await vi.waitFor(() => expect(said()).toEqual([['Tumor', 8, 2], ['Second', 1, 1]]));
    expect(tumorsLeft(planData(), currentStage(), meshes()).unread).toEqual([]);
  });

  it('is asked for by itself when it has come while others of the structure were being read', async () => {
    const answers: ((versions: MeshVersion[]) => void)[] = [];
    const ask = vi.spyOn(api.meshes, 'versions').mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    readTissue([{ meshId: 'tumor', versionId: 'tumor-v2' }]);
    readTissue([{ meshId: 'tumor', versionId: 'tumor-v2' }, { meshId: 'tumor', versionId: 'tumor-v3' }]);
    expect(ask).toHaveBeenCalledTimes(2);
    // The first answer is from before there was a third version.
    answers[0]([stored('tumor-v2', half)]);
    await vi.waitFor(() => expect(useTissue.getState().known).toMatchObject({ 'tumor-v2': half }));
    expect(useTissue.getState().known).not.toHaveProperty('tumor-v3');
    answers[1]([stored('tumor-v2', half), stored('tumor-v3', half)]);
    await vi.waitFor(() => expect(useTissue.getState().known).toMatchObject({ 'tumor-v3': half }));
  });

  it('stays open when the server cannot be reached, and says nothing when the server has no such version', async () => {
    const ask = vi.spyOn(api.meshes, 'versions').mockRejectedValueOnce(new ApiError(0, 'network_error', 'The server cannot be reached.')).mockRejectedValue(new ApiError(404, 'not_found', 'Not found.'));
    const { unread } = tumorsLeft(planData(), currentStage(), meshes());
    readTissue(unread);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(said()[0]).toEqual(['Tumor', 8, null]);
    readTissue(unread);
    await vi.waitFor(() => expect(said()[0]).toEqual(['Tumor', 8, null, UNRECORDED_NOTICE]));
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('can be operated on meanwhile. What is made of it is known as soon as it is, and stored with that', async () => {
    vi.spyOn(api.meshes, 'versions').mockResolvedValue([stored('tumor-v2', half)]);
    await transformBy(grow(2), 'Scale');
    await debulk();
    expect(said()[0]).toEqual(['Tumor', 8, null]);
    const { version_id } = shownNow();
    expect(tumorsLeft(planData(), currentStage(), meshes()).unread).toMatchObject([{ meshId: 'tumor', versionId: 'tumor-v2' }]);
    expect(await recordFor(localVersions.get(version_id)!.tissue)).toEqual({ scale: 16, tumors: ['tumor'], other: false });
    expect(said()[0]).toEqual(['Tumor', 8, round(ml(shape(version_id)) / 16)]);
  });

  it('in the first step leaves the original open as well', () => {
    place(planData().stages[0].id, 'tumor', { version_id: 'tumor-v2' });
    expect(said()).toEqual([['Tumor', null, null], ['Second', 1, null]]);
    noteVersions([stored('tumor-v2', half)]);
    expect(said()).toEqual([['Tumor', 2, 2], ['Second', 1, 1]]);
  });
});

describe('what is stored with a surface', () => {
  const part = (id: string, versionId: string, more: Partial<Mesh> = {}): Mesh => structure(id, { origin: 'simulation', structure: 'tumor', left_behind_ids: [], reconstruction_ids: [], current_version: { id: versionId } as MeshVersion, original_version: { id: versionId } as MeshVersion, ...more });

  it('follows from where it comes, also after the structures have got their final ids', async () => {
    await openBench({ ...PARTS, tumor: joined([box([20, 20, 10], 2, [0, 0, -5]), box([20, 20, 10], 2, [0, 0, 15])]) }, MESHES);
    await separateParts();
    const local = currentStage().objects.find((o) => !(o.mesh_id in PARTS))!;
    // Saving gives the part its final ids while it is being worked on.
    const ids = new Map([[local.mesh_id, 'part-9'], [local.version_id, 'surface-9']]);
    const tissue = (await recordFor(localVersions.get(local.version_id)!.tissue))!;
    noteFinalIds(ids);
    useCase.setState({ meshes: meshes().map((m) => (m.id === local.mesh_id ? part('part-9', 'surface-9') : m)) });
    noteVersions([{ id: 'surface-9', mesh_id: 'part-9', kind: 'simulated', quality: { tissue } } as unknown as MeshVersion]);
    applyIds(ids);
    expect(said()[0]).toEqual(['Tumor', 8, 8]);
    choose('part-9');
    await mergeMeshes('second');
    expect(said()).toEqual([['Tumor and Second', 9, 9]]);
    expect(await recordFor(localVersions.get(shownNow('part-9').version_id)!.tissue)).toEqual({ scale: 1, tumors: ['tumor', 'second'], other: false, pieces: [...tissue.pieces!, ['second']] });
  });

  it('names no tumor that the case has lost since, which is other tissue then', async () => {
    await mergeMeshes('second');
    const held = heldBy(shownNow());
    expect(await recordFor(held)).toEqual({ scale: 1, tumors: ['tumor', 'second'], other: false });
    useCase.setState({ meshes: meshes().filter((m) => m.id !== 'second') });
    expect(await recordFor(held)).toEqual({ scale: 1, tumors: ['tumor'], other: true });
  });

  it('is never all of a tumor when it has more pieces than the server takes', async () => {
    const pieces = Array.from({ length: 65 }, (_, i) => ['tumor', `cut-${i}.0`]);
    expect(await recordFor([{ scale: 1, tumors: ['tumor'], other: false, pieces }])).toEqual({ scale: 1, tumors: ['tumor'], other: false, pieces: [['tumor', expect.stringMatching(/^\?.+\.0$/)]] });
  });

  it('is the structure itself for what was built from voxels, also from those of a simulated surface', () => {
    const built = structure('built', { origin: 'simulation', structure: 'tumor', source_method: 'manual' });
    expect(recordOf(built, 'built-v1')).toEqual({ scale: 1, tumors: ['built'], other: false });
    expect(recordOf(structure('tumor'), 'tumor-v1')).toEqual({ scale: 1, tumors: ['tumor'], other: false });
    expect(recordOf(structure('edema'), 'edema-v1')).toEqual({ scale: 1, tumors: [], other: false });
    noteVersions([{ id: 'built-v2', kind: 'simulated', quality: { built_from: {} } } as unknown as MeshVersion, { id: 'built-v3', kind: 'edited', quality: {} } as unknown as MeshVersion]);
    for (const id of ['built-v2', 'built-v3']) expect(recordOf(built, id)).toEqual({ scale: 1, tumors: ['built'], other: false });
  });
});
