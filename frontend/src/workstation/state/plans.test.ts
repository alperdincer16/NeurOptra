import { describe, expect, it } from 'vitest';
import type { Mesh, Operation, PlanData, Trajectory } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { initialPlanData, insertStage, updateStage } from './plan-data';
import { planFigures, type VolumeOf } from './plans';

const mesh = (id: string, structure: string, volume_ml: number, more: Partial<Mesh> = {}): Mesh =>
  ({ id, structure, plan_id: null, origin: 'segmentation', color: '#ffffff', opacity: 1, parent_mesh_id: null, current_version: { id: `${id}-v1`, volume_ml }, original_version: { id: `${id}-v1`, volume_ml }, ...more }) as unknown as Mesh;
const MESHES = [mesh('skull', 'skull', 600), mesh('brain', 'brain', 1200), mesh('tumor', 'tumor', 20)];
const VOLUMES: Record<string, number> = { 'skull-v1': 600, 'brain-v1': 1200, 'tumor-v1': 20, 'tumor-v2': 5, 'piece-v1': 4 };
const volumeOf: VolumeOf = ({ version_id }) => VOLUMES[version_id] ?? null;
const operation = (type: string, metrics: Record<string, number>, meshIds: string[] = []): Operation =>
  ({ id: type, type, label: '', at: '', params: {}, changes: meshIds.map((mesh_id) => ({ mesh_id, before_version_id: null, after_version_id: null })), metrics: Object.entries(metrics).map(([key, value]) => ({ key, label: key, value, unit: 'mL', basis: 'simulated' })) }) as Operation;
/** A plan whose second step has these operations. */
function planWith(...operations: Operation[]): PlanData {
  const data = initialPlanData(MESHES);
  const next = insertStage(data, data.stages[0].id, 'Surgery', 'resection');
  return updateStage(next, next.stages[1].id, (s) => ({ ...s, operations }));
}

describe('figures of a plan', () => {
  it('adds up openings and removed volumes by tissue', () => {
    const figures = planFigures(planWith(
      operation('incision', { incision_length: 120 }), operation('incision', { incision_length: 30 }),
      operation('craniotomy', { opening_inner_area: 18, opening_area: 21, bone_lost: 1.5 }),
      operation('dura', { dural_opening: 12 }),
      operation('corridor', { 'removed:brain': 3, 'removed:tumor': 2, removed: 5 }),
      operation('carve', { removed: 0.5 }, ['skull']),
      operation('carve', { removed: 0.25 }, ['brain']),
      // Bone and brain in one stroke: nobody can tell how much of which
      operation('carve', { removed: 9 }, ['skull', 'brain']),
    ), MESHES, volumeOf);
    expect(figures).toMatchObject({ incision: 150, boneOpening: 18, boneRemoved: 2, dura: 12, tissue: 3.25 });
  });

  it('says nothing about work that is not planned', () => {
    const figures = planFigures(planWith(), MESHES, volumeOf);
    expect(figures).toEqual({ extent: 0, residual: 20 });
  });

  it('measures the resection in the last step and counts separated parts until they are taken out', () => {
    let data = planWith();
    const piece = mesh('piece', 'tumor', 4, { origin: 'simulation', parent_mesh_id: 'tumor' });
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: [...s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'tumor-v2' } : o)), { ...s.objects[0], mesh_id: 'piece', version_id: 'piece-v1' }] }));
    const whole = planFigures(data, [...MESHES, piece], volumeOf);
    expect(whole.residual).toBe(9);
    expect(whole.extent).toBeCloseTo(55, 9);
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'piece' ? { ...o, visible: false } : o)) }));
    expect(planFigures(data, [...MESHES, piece], volumeOf)).toMatchObject({ residual: 5, extent: 75 });
    // Hiding the tumor itself is not removing it.
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, visible: false } : o)) }));
    expect(planFigures(data, [...MESHES, piece], volumeOf).extent).toBe(75);
    // A tumor removed in one piece is gone from the step.
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.filter((o) => o.mesh_id === 'skull') }));
    expect(planFigures(data, [...MESHES, piece], volumeOf)).toMatchObject({ residual: 0, extent: 100 });
  });

  it('gives no extent while a volume is unknown', () => {
    let data = planWith();
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'not-measured' } : o)) }));
    const figures = planFigures(data, MESHES, volumeOf);
    expect(figures.extent).toBeUndefined();
    expect(figures.residual).toBeUndefined();
  });

  it('takes the length of the preferred path, with its bends', () => {
    const path = (id: string, preferred: boolean): Trajectory => ({ id, preferred, points: [[0, 0, 0], [30, 40, 0], [30, 40, 10]] }) as unknown as Trajectory;
    let data = planWith();
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, trajectories: [path('a', false)] }));
    expect(planFigures(data, MESHES, volumeOf).path).toBeUndefined();
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, trajectories: [path('a', false), path('b', true)] }));
    expect(planFigures(data, MESHES, volumeOf).path).toBe(60);
    expect(data.stages[1].objects[0].transform).toEqual(IDENTITY);
  });
});
