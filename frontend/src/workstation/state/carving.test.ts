import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Mesh, Operation, PlanStage, Vec3 } from '@/lib/api/types';
import type { GeometryClient } from '@/lib/geometry/client';
import type { ToolSolid } from '@/lib/geometry/contract';
import { createGeometryEngine } from '@/lib/geometry/engine';
import { enclosedVolume } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { solidProblems } from '@/lib/geometry/testing/inspect';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { burrDepth } from '@/lib/surgery/depth';
import { surgeryOps } from '@/lib/surgery/worker-ops';
import * as sessionModule from '../session';
import { carve, finish } from './carving';
import { findMesh, useCase } from './case';
import { drillReference, referenceSurface } from './drill-reference';
import { updateFollowing } from './operations';
import { currentStage, openPlan, planData } from './plan';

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
    current_version: { id: `${id}-v1`, triangle_count: 0 }, original_version: { id: `${id}-v1` }, version_count: 1,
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
});
