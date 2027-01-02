import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Mesh, Operation, PlanStage, StageObject, Vec3 } from '@/lib/api/types';
import type { GeometryClient } from '@/lib/geometry/client';
import { GeometryError, type ToolSolid } from '@/lib/geometry/contract';
import { createGeometryEngine } from '@/lib/geometry/engine';
import { enclosedVolume } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { CallStopped, connect, serve, type WorkerLike } from '@/lib/geometry/rpc';
import { solidProblems } from '@/lib/geometry/testing/inspect';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { burrDepth } from '@/lib/surgery/depth';
import { surgeryOps } from '@/lib/surgery/worker-ops';
import { translation } from '@/lib/vec';
import { watchCalls } from '../calculations';
import { live } from '../engine/live';
import * as sessionModule from '../session';
import { carve, drop, finish, isCarving, rest, useCarving } from './carving';
import { findMesh, useCase } from './case';
import { drillReference, referenceSurface } from './drill-reference';
import { undoStep } from './history';
import { busy, pending, runOperation, updateFollowing, useBusy } from './operations';
import { changeData, changeStage, currentStage, openPlan, planData, setByHand } from './plan';
import { resect } from './surgery';

// A workstation without a browser: the plan and the surfaces in memory, the worker's functions run in this thread.
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

async function open(parts: Record<string, MeshData>): Promise<sessionModule.MeshStore> {
  const engine = { ...createGeometryEngine(), ...surgeryOps } as unknown as GeometryClient;
  const { signal } = new AbortController();
  const meshes = new sessionModule.MeshStore(engine, signal);
  (sessionModule as unknown as { bench: { current: unknown } }).bench.current = { geometry: engine, background: engine, meshes, signal };
  const records = Object.keys(parts).map((id) => ({
    id, name: id, structure: id, group: 'anatomy', plan_id: null, origin: 'segmentation', color: '#ffffff', opacity: 1, parent_mesh_id: null,
    current_version: { id: `${id}-v1`, triangle_count: 0 }, original_version: { id: `${id}-v1` }, left_behind_ids: [], reconstruction_ids: [`${id}-v1`], version_count: 1,
  })) as unknown as Mesh[];
  useCase.setState({ meshes: records, readOnly: false });
  openPlan(null, records);
  for (const [id, data] of Object.entries(parts)) await meshes.put(`${id}-v1`, data);
  return meshes;
}
const ball = (center: Vec3, radius: number): ToolSolid => ({ kind: 'capsule', a: center, b: center, radius });
/** Strokes, and the pause after them that stores them. */
async function strokes(meshIds: string[], label: string, step: 'skull_base_drilling' | 'resection', ...tools: ToolSolid[]): Promise<void> {
  for (const tool of tools) carve(meshIds, tool, label, step);
  await finish();
}
const value = (operation: Operation, key: string): number | undefined => operation.metrics.find((m) => m.key === key)?.value;
const shown = (stage: PlanStage, meshId: string): MeshData => sessionModule.session().meshes.exact(stage.objects.find((o) => o.mesh_id === meshId)!.version_id)!;
const cavitiesOf = (stage: PlanStage) => stage.objects.filter((o) => findMesh(o.mesh_id)?.structure === 'cavity');

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});

describe('drilling bone', () => {
  /** A block of 40 x 40 x 20 mm; its upper face lies in z = 10. */
  const bone = box([40, 40, 20], 4);
  const disc = (Math.PI * 16) / 100;

  it('stores the volume and the surface that was removed, and keeps to the surface from before drilling after a pause', async () => {
    await open({ skull: bone });
    const anatomy = currentStage();
    await strokes(['skull'], 'Drill sphenoid wing', 'skull_base_drilling', ball([0, 0, 10], 4));
    // The first strokes begin the step.
    const drilling = currentStage();
    expect(drilling.id).not.toBe(anatomy.id);
    expect(drilling.operations).toHaveLength(1);
    const [first] = drilling.operations;
    expect(first).toMatchObject({ type: 'carve', label: 'Drill sphenoid wing', params: { targets: ['skull'], resumed: [] } });
    expect(first.metrics.map((m) => [m.key, m.label, m.unit, m.basis])).toEqual([
      ['removed', 'Volume removed', 'mL', 'simulated'],
      ['removed_area', 'Bone surface removed, as it was before drilling', 'cm²', 'simulated'],
    ]);
    expect(value(first, 'removed')! * 1000 / ((2 / 3) * Math.PI * 64)).toBeCloseTo(1, 1);
    expect(value(first, 'removed_area')! / disc).toBeGreaterThan(0.98);
    expect(value(first, 'removed_area')! / disc).toBeLessThan(1.02);

    // After a pause, deeper in the same pit: bone is removed, but none of the surface as it was.
    await strokes(['skull'], 'Drill sphenoid wing', 'skull_base_drilling', ball([0, 0, 8], 4));
    expect(currentStage().id).toBe(drilling.id);
    const [, deeper] = currentStage().operations;
    expect(deeper.params).toMatchObject({ resumed: ['skull'] });
    expect(value(deeper, 'removed')).toBeGreaterThan(0.05);
    expect(value(deeper, 'removed_area')).toBeCloseTo(0, 3);

    // And beside it: only what the first pit had left of the new disc.
    await strokes(['skull'], 'Drill sphenoid wing', 'skull_base_drilling', ball([3, 0, 10], 4));
    const [, , beside] = currentStage().operations;
    const lens = 32 * Math.acos(3 / 8) - 1.5 * Math.sqrt(64 - 9);
    expect(value(beside, 'removed_area')! / ((Math.PI * 16 - lens) / 100)).toBeGreaterThan(0.97);
    expect(value(beside, 'removed_area')! / ((Math.PI * 16 - lens) / 100)).toBeLessThan(1.03);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();

    // Computed again on the anatomy, the step reports the same; the tool is then made of more facets than while the hand moves.
    const before = currentStage().operations.map((o) => o.metrics.map((m) => m.value));
    expect(await updateFollowing(anatomy.id)).toMatchObject({ updated: [drilling.name], kept: [] });
    const again = currentStage().operations;
    expect(again.map((o) => o.metrics.map((m) => m.key))).toEqual([['removed', 'removed_area'], ['removed', 'removed_area'], ['removed', 'removed_area']]);
    again.forEach((o, i) => o.metrics.forEach((m, k) => expect(m.value).toBeCloseTo(before[i][k], 2)));
    expect(again.map((o) => (o.params as { resumed?: string[] }).resumed)).toEqual([[], ['skull'], ['skull']]);
  });

  it('keeps the surface from before drilling as what the depth limit is measured from, after the strokes are stored', async () => {
    const meshes = await open({ skull: bone });
    await strokes(['skull'], 'Drill', 'skull_base_drilling', ball([0, 0, 9], 2.5));
    await strokes(['skull'], 'Drill', 'skull_base_drilling', ball([0, 0, 7], 2.5));
    // The pit is 5.5 mm deep and part of the surface the step shows.
    const stage = currentStage();
    expect(stage.operations).toHaveLength(2);
    const reference = drillReference(stage, 'skull')!;
    expect(reference).toMatchObject({ versionId: 'skull-v1', resumed: true });
    const before = referenceSurface(reference);
    expect(before).toBe(bone);
    expect(shown(stage, 'skull')).not.toBe(bone);
    // A bite of 1 mm below the floor of the pit reaches 6.5 mm below the surface as it was.
    expect(burrDepth(ball([0, 0, 6], 2.5), [0, 0, -1], [before as MeshData])).toBeCloseTo(6.5, 2);

    // A surface that is not in memory is fetched; until it is there, the limit has nothing to be measured from.
    const load = vi.spyOn(meshes, 'load').mockReturnValue(new Promise(() => undefined));
    expect(referenceSurface({ versionId: 'elsewhere', transform: reference.transform, resumed: true })).toBe('loading');
    expect(load).toHaveBeenCalledWith({ id: 'elsewhere', triangle_count: 0 }, 0);
  });

  it('says when the surface from before drilling cannot be loaded', async () => {
    const meshes = await open({ skull: bone });
    vi.spyOn(meshes, 'load').mockRejectedValue(new Error('gone'));
    const lost = { versionId: 'lost', transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], resumed: true };
    expect(referenceSurface(lost)).toBe('loading');
    await Promise.resolve();
    await Promise.resolve();
    expect(referenceSurface(lost)).toBe('failed');
  });

  it('counts bone that two shown structures share once, in volume and surface', async () => {
    // A skull that was segmented on its own contains the base that was segmented in a later run. Both are shown.
    await open({ skull: bone, skull_base: box([20, 20, 20], 4) });
    const anatomy = currentStage();
    const half = ((2 / 3) * Math.PI * 64) / 1000;
    await strokes(['skull', 'skull_base'], 'Drill', 'skull_base_drilling', ball([0, 0, 10], 4));
    // On the rim of the base, which loses half of what the skull loses there.
    await strokes(['skull', 'skull_base'], 'Drill', 'skull_base_drilling', ball([10, 0, 10], 4));
    const { operations } = currentStage();
    expect(operations.map((o) => o.changes.map((c) => c.mesh_id))).toEqual([['skull', 'skull_base'], ['skull', 'skull_base']]);
    for (const operation of operations) {
      expect(value(operation, 'removed')! / half).toBeCloseTo(1, 1);
      expect(value(operation, 'removed_area')! / disc).toBeCloseTo(1, 1);
    }
    expect(useCarving.getState().lastRemovedMl).toBeCloseTo(value(operations[1], 'removed')!, 6);

    expect(await updateFollowing(anatomy.id)).toMatchObject({ kept: [] });
    const again = currentStage().operations;
    expect(again.map((o) => o.id)).not.toEqual(operations.map((o) => o.id));
    again.forEach((o, i) => o.metrics.forEach((m, k) => expect(m.value).toBeCloseTo(operations[i].metrics[k].value, 2)));
  });

  it('counts bone once that two parts of one structure share, in volume and surface', async () => {
    // Two blocks that are 40 mm wide each and share 20 mm
    await open({ skull: mergeMeshes([bone, box([40, 40, 20], 1, [20, 0, 0])]) });
    await strokes(['skull'], 'Drill', 'skull_base_drilling', ball([10, 0, 10], 4));
    const [drilled] = currentStage().operations;
    expect(value(drilled, 'removed')! * 1000 / ((2 / 3) * Math.PI * 64)).toBeCloseTo(1, 1);
    expect(value(drilled, 'removed_area')! / disc).toBeCloseTo(1, 1);
    // And after a pause, where one of them ends inside the other
    await strokes(['skull'], 'Drill', 'skull_base_drilling', ball([0, 12, 10], 4));
    const [, second] = currentStage().operations;
    expect(value(second, 'removed')! * 1000 / ((2 / 3) * Math.PI * 64)).toBeCloseTo(1, 1);
    expect(value(second, 'removed_area')! / disc).toBeCloseTo(1, 1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('keeps strokes on one bone apart from those on both, so that they take out the same when computed again', async () => {
    await open({ left: box([20, 20, 20], 4, [-10, 0, 0]), right: box([20, 20, 20], 4, [10, 0, 0]) });
    const anatomy = currentStage().id;
    // The right bone is not known yet at the first stroke, which reaches into both.
    carve(['left'], ball([0, -5, 10], 4), 'Drill', 'skull_base_drilling');
    carve(['left', 'right'], ball([0, 5, 10], 4), 'Drill', 'skull_base_drilling');
    await finish();
    const volumes = () => ['left', 'right'].map((id) => enclosedVolume(shown(currentStage(), id))!);
    const quarter = (Math.PI * 64) / 3;
    const made = volumes();
    expect((8000 - made[0]) / (2 * quarter)).toBeCloseTo(1, 1);
    expect((8000 - made[1]) / quarter).toBeCloseTo(1, 1);
    expect(currentStage().operations.map((o) => o.params.targets)).toEqual([['left'], ['left', 'right']]);
    expect(await updateFollowing(anatomy)).toMatchObject({ kept: [] });
    volumes().forEach((volume, i) => expect(volume / made[i]).toBeCloseTo(1, 3));
  });

  it('adds up what bones beside each other lose', async () => {
    await open({ vertebra_l3: box([20, 40, 20], 4, [-10, 0, 0]), vertebra_l4: box([20, 40, 20], 4, [10, 0, 0]) });
    await strokes(['vertebra_l3', 'vertebra_l4'], 'Drill', 'skull_base_drilling', ball([0, 0, 10], 4));
    const [operation] = currentStage().operations;
    expect(operation.changes).toHaveLength(2);
    expect(value(operation, 'removed')! / (((2 / 3) * Math.PI * 64) / 1000)).toBeCloseTo(1, 1);
  });

  it('reports no surface for what is not bone', async () => {
    await open({ brain: bone });
    await strokes(['brain'], 'Aspirate', 'resection', ball([0, 0, 10], 4));
    expect(currentStage().operations[0].metrics.map((m) => m.key)).toEqual(['removed']);
    expect(cavitiesOf(currentStage())).toHaveLength(0);
  });
});

describe('aspirating a tumor', () => {
  const tumor = icosphere(15, 16);
  const volume = (mesh: MeshData): number => enclosedVolume(mesh)!;

  it('leaves one resection cavity, which grows with the strokes after a pause', async () => {
    await open({ tumor });
    const anatomy = currentStage();
    await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([0, 0, 15], 6));
    let stage = currentStage();
    expect(cavitiesOf(stage)).toHaveLength(1);
    const [cavity] = cavitiesOf(stage);
    expect(findMesh(cavity.mesh_id)).toMatchObject({ name: 'Resection cavity', structure: 'cavity', parent_mesh_id: 'tumor', origin: 'simulation' });
    expect(volume(shown(stage, cavity.mesh_id))).toBeCloseTo(value(stage.operations[0], 'removed')! * 1000, 0);

    await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([4, 0, 12], 6), ball([-15, 0, 0], 4));
    stage = currentStage();
    expect(stage.operations).toHaveLength(2);
    expect(cavitiesOf(stage).map((o) => o.mesh_id)).toEqual([cavity.mesh_id]);
    expect(solidProblems(shown(stage, cavity.mesh_id))).toEqual([]);
    expect(volume(shown(stage, cavity.mesh_id)) + volume(shown(stage, 'tumor'))).toBeCloseTo(volume(tumor), 0);
    expect(volume(shown(stage, cavity.mesh_id))).toBeCloseTo((value(stage.operations[0], 'removed')! + value(stage.operations[1], 'removed')!) * 1000, 0);
    // The second operation changed the cavity; it did not make another one.
    expect(stage.operations[1].changes.map((c) => [c.mesh_id, c.before_version_id === null])).toEqual([['tumor', false], [cavity.mesh_id, false]]);
    expect(toast.error).not.toHaveBeenCalled();

    // Computed again, the step keeps the one cavity as the same structure.
    const size = volume(shown(stage, cavity.mesh_id));
    expect(await updateFollowing(anatomy.id)).toMatchObject({ updated: [stage.name] });
    stage = planData().stages.find((s) => s.id === stage.id)!;
    expect(cavitiesOf(stage).map((o) => o.mesh_id)).toEqual([cavity.mesh_id]);
    expect(volume(shown(stage, cavity.mesh_id))).toBeCloseTo(size, 0);
  });

  it('is left as it was by a resection that is stopped while its part joins the cavity', async () => {
    await open({ tumor });
    await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([0, 0, 15], 6));
    const before = planData();
    vi.spyOn(sessionModule.session().geometry, 'boolean').mockRejectedValueOnce(new CallStopped());
    expect(await runOperation(resect, { meshId: 'tumor', method: 'complete', rimMm: 0, corridor: null, around: [] }, 'Resecting')).toBeNull();
    expect(planData()).toBe(before);
    expect(toast.info).toHaveBeenCalledWith('Resecting was stopped', { description: 'Nothing was changed.' });
  });

  it('opens the brain around it, which fills the same place, with every stroke', async () => {
    // As segmented: one filled body in which the tumor lies.
    const brain = icosphere(30, 20);
    await open({ tumor, brain });
    const anatomy = currentStage();
    const lost = () => volume(brain) - volume(shown(currentStage(), 'brain'));
    const removed = () => currentStage().operations.reduce((sum, o) => sum + value(o, 'removed')! * 1000, 0);
    await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([0, 0, 15], 6));
    expect(removed()).toBeGreaterThan(300);
    expect(lost()).toBeCloseTo(removed(), 0);
    await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([4, 0, 12], 6), ball([-15, 0, 0], 4));
    expect(lost()).toBeCloseTo(removed(), 0);
    expect(solidProblems(shown(currentStage(), 'brain'))).toEqual([]);
    expect(currentStage().operations.map((o) => (o.params as { around?: string[] }).around)).toEqual([['brain'], ['brain']]);
    // What the brain lost is where the tumor was: the volume removed is that of the tumor.
    expect(removed()).toBeCloseTo(volume(tumor) - volume(shown(currentStage(), 'tumor')), 0);
    expect(toast.error).not.toHaveBeenCalled();
    expect(await updateFollowing(anatomy.id)).toMatchObject({ kept: [] });
    expect(lost()).toBeCloseTo(removed(), 0);
  });

  it('opens the brain where the tumor was, also when the cavity was moved or locked since', async () => {
    const brain = icosphere(30, 20);
    const set = (meshId: string, change: Partial<StageObject>) => changeStage('Set', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === meshId ? { ...o, ...change } : o)) }));
    const lost = () => volume(brain) - volume(shown(currentStage(), 'brain'));
    const removed = () => volume(tumor) - volume(shown(currentStage(), 'tumor'));
    const aside = translation([0, 18, 0]);
    const ways: Record<string, (cavity: string) => void> = {
      // Beside the tumor, still inside the brain.
      moved: (cavity) => setByHand('Move', { mesh_id: cavity, transform: aside }),
      // Taken out while the brain was hidden, which has kept what was removed then.
      locked: (cavity) => { set(cavity, { locked: true }); set('brain', { visible: true }); },
    };
    for (const [way, change] of Object.entries(ways)) {
      await open({ tumor, brain });
      const anatomy = currentStage();
      if (way === 'locked') set('brain', { visible: false });
      await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([0, 0, 15], 6));
      const [first] = cavitiesOf(currentStage());
      change(first.mesh_id);
      await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([4, 0, 12], 6));
      expect(lost(), way).toBeCloseTo(removed(), 0);
      // That cavity stays as it was left. What is removed from then on is one cavity more.
      const [untouched, next, ...none] = cavitiesOf(currentStage());
      expect(untouched, way).toEqual({ ...first, ...(way === 'moved' ? { transform: aside } : { locked: true }) });
      expect(none, way).toEqual([]);
      await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([-15, 0, 0], 4));
      expect(lost(), way).toBeCloseTo(removed(), 0);
      expect(cavitiesOf(currentStage()).map((o) => o.mesh_id), way).toEqual([first.mesh_id, next.mesh_id]);
      expect(volume(shown(currentStage(), first.mesh_id)) + volume(shown(currentStage(), next.mesh_id)), way).toBeCloseTo(removed(), 0);
      expect(solidProblems(shown(currentStage(), 'brain')), way).toEqual([]);

      await runOperation(resect, { meshId: 'tumor', method: 'complete', rimMm: 0, corridor: null, around: ['brain'] }, 'Resecting');
      const complete = () => {
        expect(lost(), way).toBeCloseTo(volume(tumor), 0);
        expect(cavitiesOf(currentStage()).reduce((sum, o) => sum + volume(shown(currentStage(), o.mesh_id)), 0), way).toBeCloseTo(volume(tumor), 0);
      };
      complete();
      expect(await updateFollowing(anatomy.id), way).toMatchObject({ kept: [], changed: [] });
      complete();
      expect(toast.error).not.toHaveBeenCalled();
    }
  }, 60_000);

  it('is known to the tumor as its hollow also when both were moved together', async () => {
    await open({ tumor });
    const debulk = (rimMm: number) => runOperation(resect, { meshId: 'tumor', method: 'debulk', rimMm, corridor: null, around: [] }, 'Debulking');
    await debulk(8);
    const [cavity] = cavitiesOf(currentStage());
    for (const mesh_id of ['tumor', cavity.mesh_id]) setByHand('Move', { mesh_id, transform: translation([0.5, 0, 6]) });
    await debulk(3);
    // A rim around a ball with a radius of 15 mm, and none around its hollow
    expect(volume(shown(currentStage(), 'tumor')) / ((4 / 3) * Math.PI * (15 ** 3 - 12 ** 3))).toBeCloseTo(1, 1);
    expect(vi.mocked(toast.info).mock.calls.flat()).not.toContainEqual(expect.stringContaining('fit together'));
    expect(toast.error).not.toHaveBeenCalled();
  }, 60_000);

  it('keeps the strokes when the brain cannot be opened, and leaves a locked or hidden one alone', async () => {
    // Not closed: a surface with a hole in it is no solid.
    const whole = icosphere(30, 20);
    const torn = { positions: whole.positions, indices: whole.indices.slice(3) };
    await open({ tumor, brain: torn });
    await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([0, 0, 15], 6));
    await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([0, 0, 12], 6));
    expect(currentStage().operations.map((o) => o.changes.some((c) => c.mesh_id === 'brain'))).toEqual([false, false]);
    expect(currentStage().operations.every((o) => value(o, 'removed')! > 0.05)).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
    // Said once, not after every pause.
    expect(vi.mocked(toast.info).mock.calls.map(([title]) => title)).toEqual(['What was removed is not cut out of brain. brain has 1 hole. Use Repair > Fill holes first.']);

    for (const change of [{ locked: true }, { visible: false }]) {
      await open({ tumor, brain: whole });
      changeStage('Set', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'brain' ? { ...o, ...change } : o)) }));
      await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([0, 0, 15], 6));
      expect(currentStage().operations[0].changes.map((c) => c.mesh_id)).toEqual(['tumor', cavitiesOf(currentStage())[0].mesh_id]);
    }
  });

  it('keeps the strokes when the brain cannot be loaded', async () => {
    const meshes = await open({ tumor, brain: icosphere(30, 20) });
    const { exact } = meshes;
    vi.spyOn(meshes, 'exact').mockImplementation((id) => (id === 'brain-v1' ? null : exact.call(meshes, id)));
    vi.spyOn(meshes, 'load').mockRejectedValue(new Error('offline'));
    await strokes(['tumor'], 'Aspirate tumor', 'resection', ball([0, 0, 15], 6));
    const [operation] = currentStage().operations;
    expect(operation.changes.map((c) => c.mesh_id)).toEqual(['tumor', cavitiesOf(currentStage())[0].mesh_id]);
    // When the step is computed again, the brain is opened after all.
    expect(operation.params).toMatchObject({ around: ['brain'] });
    expect(vi.mocked(toast.error).mock.calls.map(([title]) => title)).toEqual(['What was removed is not cut out of brain and edema']);
  });

  it('takes a tumor out of the step of which it leaves nothing, also when the step is computed again', async () => {
    // A small remnant beside the tumor, taken with one touch of a wide tip.
    const remnant = icosphere(3, 6, [0, 0, 25]);
    await open({ tumor, tumor_remnant: remnant });
    const anatomy = currentStage();
    await strokes(['tumor', 'tumor_remnant'], 'Aspirate tumor', 'resection', ball([0, 0, 25], 6));
    const check = () => {
      const stage = currentStage();
      // An empty surface would be left otherwise, which the server does not store.
      expect(stage.objects.map((o) => o.mesh_id)).toEqual(['tumor', cavitiesOf(stage)[0].mesh_id]);
      expect(stage.operations[0].changes.find((c) => c.mesh_id === 'tumor_remnant')).toMatchObject({ before_version_id: 'tumor_remnant-v1', after_version_id: null });
      expect(value(stage.operations[0], 'removed')! * 1000).toBeCloseTo(volume(remnant), 1);
      expect(volume(shown(stage, cavitiesOf(stage)[0].mesh_id))).toBeCloseTo(volume(remnant), 1);
    };
    check();
    expect(await updateFollowing(anatomy.id)).toMatchObject({ kept: [] });
    check();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('refuses strokes on a surface that the case replaced before they were stored', async () => {
    const meshes = await open({ tumor });
    carve(['tumor'], ball([0, 0, 15], 6), 'Aspirate tumor', 'resection');
    await meshes.put('tumor-v2', icosphere(18, 16));
    changeStage('Follow the case', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: 'tumor-v2' })) }));
    await finish();
    expect(planData().stages).toHaveLength(1);
    expect(currentStage().objects.map((o) => o.version_id)).toEqual(['tumor-v2']);
    expect(toast.error).toHaveBeenCalledWith('The last strokes were not kept', expect.objectContaining({ message: 'The structure was changed while the tool was running. Try again.' }));
  });
});

describe('strokes made while the last ones are being stored', () => {
  const tumor = icosphere(15, 16);
  const brain = icosphere(30, 20);
  const volume = (mesh: MeshData): number => enclosedVolume(mesh)!;
  const aspirate = (...tools: ToolSolid[]): void => tools.forEach((tool) => carve(['tumor'], tool, 'Aspirate tumor', 'resection'));
  const [first, second, third] = [ball([0, 0, 15], 6), ball([4, 0, 12], 6), ball([-15, 0, 0], 4)];
  const lost = (stage: PlanStage, meshId: string, whole: MeshData) => volume(whole) - volume(shown(stage, meshId));
  const packed = (operation: Operation) => (operation.params as unknown as { strokes: number[] }).strokes;

  it('are shown at once and removed after that, as when the hand had waited', async () => {
    await open({ tumor, brain });
    aspirate(first);
    await finish();
    aspirate(second, third);
    await finish();
    const waited = lost(currentStage(), 'tumor', tumor);

    await open({ tumor, brain });
    aspirate(first);
    const stored = finish();
    expect(useCarving.getState().writing).toBe(true);
    aspirate(second, third);
    // The tool finds its way through what is gone.
    expect(live.objects.get('tumor')?.carve?.slice(-2)).toEqual([second, third].map((tool) => expect.objectContaining({ radius: (tool as { radius: number }).radius })));
    await stored;
    const stage = currentStage();
    expect(planData().stages.map((s) => s.operations.length)).toEqual([0, 2]);
    expect(stage.operations.map(packed)).toEqual([[0, 0, 15, 0, 0, 15, 6, 0], [4, 0, 12, 4, 0, 12, 6, 0, -15, 0, 0, -15, 0, 0, 4, 0]]);
    expect(lost(stage, 'tumor', tumor) / waited).toBeCloseTo(1, 3);
    expect(lost(stage, 'brain', brain)).toBeCloseTo(lost(stage, 'tumor', tumor), 0);
    expect(cavitiesOf(stage)).toHaveLength(1);
    expect([isCarving(), pending.current, live.objects.size, useCarving.getState().active, useCarving.getState().writing]).toEqual([false, null, 0, false, false]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('wait for the next pause of the hand', async () => {
    await open({ tumor });
    const { geometry } = sessionModule.session();
    const { carverCommit } = geometry;
    let go = (): void => undefined;
    const ready = new Promise<void>((resolve) => (go = resolve));
    const storing = vi.spyOn(geometry, 'carverCommit').mockImplementationOnce(async (...args) => {
      await ready;
      return carverCommit(...args);
    });
    aspirate(first);
    rest();
    await vi.waitFor(() => expect(storing).toHaveBeenCalled(), { timeout: 5000 });
    aspirate(second);
    rest();
    go();
    await vi.waitFor(() => expect(currentStage().operations).toHaveLength(1), { timeout: 5000 });
    expect(isCarving()).toBe(true);
    // The hand goes on: one operation for all that was done until it rests.
    aspirate(third);
    rest();
    await vi.waitFor(() => expect(currentStage().operations).toHaveLength(2), { timeout: 5000 });
    await finish();
    expect(currentStage().operations.map((o) => packed(o).length / 8)).toEqual([1, 2]);
  }, 20_000);

  it('keep the name they were made with, also the one that begins with another name', async () => {
    await open({ skull: box([40, 40, 20], 4) });
    carve(['skull'], ball([-8, 0, 10], 4), 'Drill sphenoid wing', 'skull_base_drilling');
    carve(['skull'], ball([8, 0, 10], 4), 'Drill anterior clinoid process', 'skull_base_drilling');
    carve(['skull'], ball([8, 0, 9], 4), 'Drill anterior clinoid process', 'skull_base_drilling');
    carve(['skull'], ball([0, 12, 10], 4), 'Drill sphenoid wing', 'skull_base_drilling');
    await finish();
    expect(currentStage().operations.map((o) => [o.label, packed(o).length / 8])).toEqual([['Drill sphenoid wing', 1], ['Drill anterior clinoid process', 2], ['Drill sphenoid wing', 1]]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('are not held up by a stroke on a structure that is locked', async () => {
    await open({ tumor, bone: box([4, 4, 4]) });
    const lock = (locked: boolean) => changeStage(locked ? 'Lock' : 'Unlock', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, locked })) }));
    lock(true);
    aspirate(first);
    await finish();
    expect([isCarving(), pending.current, useCarving.getState().active, useCarving.getState().writing]).toEqual([false, null, false, false]);
    lock(false);
    aspirate(second);
    await finish();
    expect(currentStage().operations.map(packed)).toEqual([[4, 0, 12, 4, 0, 12, 6, 0]]);
    // Nor does a hole stay on the screen where none was made.
    aspirate(ball([0, 0, 60], 3));
    const stored = finish();
    lock(true);
    carve(['bone'], ball([4, 0, 0], 2), 'Drill', 'skull_base_drilling');
    await stored;
    expect(currentStage().operations).toHaveLength(1);
    expect(live.objects.size).toBe(0);
  });

  it('are the only ones that can still be taken back', async () => {
    await open({ tumor });
    aspirate(first);
    const stored = finish();
    aspirate(second);
    drop();
    expect(live.objects.get('tumor')?.carve ?? []).toHaveLength(1);
    aspirate(third);
    await stored;
    expect(currentStage().operations.map(packed)).toEqual([[0, 0, 15, 0, 0, 15, 6, 0], [-15, 0, 0, -15, 0, 0, 4, 0]]);
  });

  it('are missed by an undo while there are only strokes that are being stored, and that is said', async () => {
    await open({ tumor });
    aspirate(first);
    const stored = finish();
    expect(useCarving.getState().writing).toBe(true);
    undoStep();
    expect(toast.info).toHaveBeenCalledWith('The last strokes are still being stored', { description: 'They can be undone in a moment.' });
    await stored;
    expect(currentStage().operations).toHaveLength(1);
    // Nothing is waiting any more: now it does what it says.
    undoStep();
    expect(currentStage().operations).toHaveLength(0);
    expect(toast.info).toHaveBeenCalledTimes(1);
  });

  it('are not kept either when the last ones could not be, and that is said', async () => {
    const meshes = await open({ tumor });
    aspirate(first);
    await meshes.put('tumor-v2', icosphere(18, 16));
    changeStage('Follow the case', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: 'tumor-v2' })) }));
    const stored = finish();
    aspirate(second);
    await stored;
    expect(planData().stages).toHaveLength(1);
    expect(vi.mocked(toast.error).mock.calls.map(([title]) => title)).toEqual(['The last strokes were not kept']);
    expect([isCarving(), pending.current, live.objects.size]).toEqual([false, null, 0]);
  });

  it('are gone with the step they were made in', async () => {
    await open({ tumor, bone: box([4, 4, 4]) });
    aspirate(first);
    await finish();
    const step = currentStage().id;
    aspirate(second);
    const stored = finish();
    carve(['bone'], ball([4, 0, 0], 2), 'Drill', 'skull_base_drilling');
    changeData('Delete step', (data) => ({ ...data, stages: data.stages.filter((stage) => stage.id !== step), active_stage_id: data.stages[0].id }));
    await stored;
    expect(planData().stages.map((stage) => stage.operations.length)).toEqual([0]);
    expect([isCarving(), pending.current, live.objects.size]).toEqual([false, null, 0]);
  });

  it('go into the step they were made in when another one is shown by then', async () => {
    await open({ tumor });
    const anatomy = currentStage().id;
    aspirate(first);
    await finish();
    const step = currentStage().id;
    aspirate(second);
    const stored = finish();
    aspirate(third);
    changeData('Go to step', (data) => ({ ...data, active_stage_id: anatomy }), { undoable: false });
    await stored;
    const [untouched, stage] = planData().stages;
    expect(currentStage().id).toBe(anatomy);
    expect(untouched.operations).toHaveLength(0);
    expect(stage.id).toBe(step);
    expect(stage.operations.map((o) => packed(o).length / 8)).toEqual([1, 1, 1]);
    expect(live.objects.size).toBe(0);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe('strokes while another task is stopped', () => {
  const tumor = icosphere(15, 16);
  const bone = box([40, 40, 20], 4, [60, 0, 0]);
  const calls: string[] = [];
  /** Calls that wait here until they are let go */
  const held = new Map<string, Promise<void>>();
  function hold(method: string): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    held.set(method, promise);
    return () => {
      held.delete(method);
      resolve();
    };
  }
  /** As in the browser: one call after the other, and a new worker knows nothing of what the last one had open. */
  class OwnWorker implements WorkerLike {
    private ask = (_event: { data: unknown }): void => undefined;
    private hear = (_event: { data: unknown }): void => undefined;
    constructor() {
      const opened: number[] = [];
      const engine: Record<string, (...args: never[]) => unknown> = { ...createGeometryEngine(), ...surgeryOps };
      const served = Object.entries(engine).map(([name, run]) => [name, async (...args: unknown[]) => {
        await held.get(name);
        if (name.startsWith('carver') && name !== 'carverOpen') {
          const id = opened[(args[0] as number) - 1];
          if (id === undefined) throw new GeometryError('internal', 'The tool lost its connection to the structure. Start the stroke again.');
          args[0] = id;
        }
        const answer = await run(...(args as never[]));
        return name === 'carverOpen' ? { ...(answer as object), id: opened.push((answer as { id: number }).id) } : answer;
      }] as const);
      serve({ postMessage: (data) => this.hear({ data }), addEventListener: (_type, listener) => void (this.ask = listener) }, Object.fromEntries(served));
    }
    postMessage(data: unknown): void {
      calls.push((data as { method: string }).method);
      void Promise.resolve().then(() => this.ask({ data }));
    }
    terminate(): void { this.hear = () => undefined; }
    addEventListener(type: string, listener: OwnWorker['hear']): void { if (type === 'message') this.hear = listener; }
  }
  async function openWatched(parts: Record<string, MeshData>): Promise<void> {
    await open(parts);
    Object.assign(sessionModule.session(), { geometry: watchCalls(connect<GeometryClient>(() => new OwnWorker())) });
  }
  /** A task that waits for the server first, and calculates with what it gets */
  function start(): { calculate: () => void; over: Promise<unknown> } {
    const { promise, resolve } = Promise.withResolvers<void>();
    return { calculate: resolve, over: busy('Smoothing', () => promise.then(() => sessionModule.session().geometry.quality(tumor))) };
  }
  const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 20_000 });
  /** Stops the task that is running, and sees that it was. */
  async function stop(task: ReturnType<typeof start>): Promise<void> {
    await waitFor(() => expect(useBusy.getState().stop).not.toBeNull());
    useBusy.getState().stop!();
    await task.over;
    expect(vi.mocked(toast.info).mock.calls).toEqual([['Smoothing was stopped', { description: 'Nothing was changed.' }]]);
    vi.mocked(toast.info).mockClear();
  }
  const drill = (tool: ToolSolid): void => carve(['skull'], tool, 'Drill', 'skull_base_drilling');
  const removed = () => currentStage().operations.map((o) => value(o, 'removed')! * 1000);
  const half = (2 / 3) * Math.PI * 64;

  beforeEach(() => {
    calls.length = 0;
    held.clear();
    useBusy.setState({ label: null, stop: null });
  });

  it('are cut all the same', async () => {
    await openWatched({ tumor, skull: bone });
    const letGo = hold('quality');
    const task = start();
    task.calculate();
    await waitFor(() => expect(calls).toEqual(['quality']));
    // The engine would get to them after the task.
    drill(ball([60, 0, 10], 4));
    await waitFor(() => expect(calls).toEqual(['quality', 'carverOpen']));
    await stop(task);
    letGo();
    await finish();
    expect(removed()).toEqual([expect.closeTo(half, -2)]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([['small', 4], ['large', 90]])('go on where they were in a %s structure that the engine has forgotten', async (_size, n) => {
    await openWatched({ tumor, skull: box([40, 40, 20], n, [60, 0, 0]) });
    const task = start();
    await Promise.resolve();
    drill(ball([52, 0, 10], 4));
    await waitFor(() => expect(live.objects.get('skull')).toMatchObject({ carve: [], ...(n > 80 ? { block: {} } : { mesh: {} }) }));
    // The hand rests while the task is stopped.
    const letGo = hold('quality');
    task.calculate();
    await stop(task);
    letGo();
    drill(ball([68, 0, 10], 4));
    await finish();
    expect(removed()).toEqual([expect.closeTo(2 * half, -2)]);
    expect(toast.error).not.toHaveBeenCalled();
  }, 60_000);

  it('are stored all the same, and nobody is asked to stop that', async () => {
    const brain = icosphere(30, 20);
    await openWatched({ tumor, brain });
    const volume = (meshId: string) => enclosedVolume(shown(currentStage(), meshId))!;
    for (const [i, method] of ['carverOpen', 'carverCommit', 'measure', 'removeTools', 'boolean'].entries()) {
      const task = start();
      await Promise.resolve();
      calls.length = 0;
      const letGo = hold(method);
      carve(['tumor'], ball([0, i * 2, 15], 6), 'Aspirate tumor', 'resection');
      const stored = finish();
      await waitFor(() => expect(calls, method).toContain(method));
      expect(useBusy.getState(), method).toMatchObject({ label: 'Smoothing', stop: null });
      task.calculate();
      await stop(task);
      letGo();
      await stored;
      expect(currentStage().operations, method).toHaveLength(i + 1);
    }
    const stage = currentStage();
    expect(cavitiesOf(stage)).toHaveLength(1);
    const gone = removed().reduce((a, b) => a + b);
    expect(volume(cavitiesOf(stage)[0].mesh_id)).toBeCloseTo(gone, 0);
    expect(enclosedVolume(tumor)! - volume('tumor')).toBeCloseTo(gone, 0);
    expect(enclosedVolume(brain)! - volume('brain')).toBeCloseTo(gone, 0);
    expect(toast.error).not.toHaveBeenCalled();
  }, 60_000);
});
