import { describe, expect, it } from 'vitest';
import type { Mesh, Operation, PlanData, Trajectory } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { initialPlanData, insertStage, updateStage } from './plan-data';
import { formatFigure, planFigures, storedVolumes, type VolumeOf } from './plans';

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

  it('counts an incision once when a flap is reflected along it later', () => {
    const line = [[0, 0, 92], [10, 0, 91.5], [20, 0, 89.8]];
    const incision = { ...operation('incision', { incision_length: 120 }), params: { line, flap: false } };
    // The operation says by itself that it cut nothing, or, when it was stored before it could, it repeats the line.
    const reflected = { ...operation('incision', {}), params: { line, flap: true, cutBefore: true } };
    const before = { ...operation('incision', { incision_length: 120 }), params: { line: line.map((p) => [...p]), flap: true } };
    expect(planFigures(planWith(incision, reflected), MESHES, volumeOf).incision).toBe(120);
    expect(planFigures(planWith(incision, before), MESHES, volumeOf).incision).toBe(120);
    // A flap cut in one go elsewhere is an incision of its own, and so is a second cut.
    const elsewhere = { ...operation('incision', { incision_length: 90 }), params: { line: [[0, 40, 80], [0, 50, 75]], flap: true } };
    expect(planFigures(planWith(incision, before, elsewhere, { ...incision, params: { line: [[5, 5, 91]], flap: false }, metrics: operation('incision', { incision_length: 30 }).metrics }), MESHES, volumeOf).incision).toBe(240);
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

  it('counts tissue that the structures of a corridor share once', () => {
    // An automatic brain contains the edema: 10.2 mL of tissue are gone, not 16.6.
    const corridor = operation('corridor', { 'removed:brain': 10.2, 'removed:edema': 6.4, removed: 10.2 });
    expect(planFigures(planWith(corridor), [...MESHES, mesh('edema', 'edema', 60)], volumeOf).tissue).toBe(10.2);
    // One structure: the operation has no total.
    expect(planFigures(planWith(operation('corridor', { 'removed:brain': 3 })), MESHES, volumeOf).tissue).toBe(3);
    // A total that includes tumor is not the tissue removed.
    expect(planFigures(planWith(operation('corridor', { 'removed:brain': 3, 'removed:tumor': 2, removed: 4 })), MESHES, volumeOf).tissue).toBe(3);
  });

  it('counts a bone flap that is taken away as bone removed, and not one that the last step shows', () => {
    const flap = mesh('flap', 'bone_flap', 12, { origin: 'simulation', parent_mesh_id: 'skull' });
    const craniotomy = (params: Record<string, unknown>): Operation =>
      ({ ...operation('craniotomy', { opening_inner_area: 22, flap_volume: 12, bone_lost: 3 }), params, changes: [{ mesh_id: 'skull', before_version_id: 'skull-v1', after_version_id: 'skull-v2' }, { mesh_id: 'flap', before_version_id: null, after_version_id: 'flap-v1' }] });
    const withFlap = (visible: boolean | null, params: Record<string, unknown>): PlanData => {
      const data = planWith(craniotomy(params));
      return visible === null ? data : updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: [...s.objects, { ...s.objects[0], mesh_id: 'flap', version_id: 'flap-v1', visible }] }));
    };
    // "Take away" makes the flap without showing it.
    expect(planFigures(withFlap(false, { flap: 'remove' }), [...MESHES, flap], volumeOf).boneRemoved).toBe(15);
    expect(planFigures(withFlap(true, { flap: 'lift' }), [...MESHES, flap], volumeOf).boneRemoved).toBe(3);
    // Taken away at first and put back in the last step: it does not count. Lifted at first and taken away later: it counts.
    expect(planFigures(withFlap(true, { flap: 'remove' }), [...MESHES, flap], volumeOf).boneRemoved).toBe(3);
    expect(planFigures(withFlap(false, { flap: 'lift' }), [...MESHES, flap], volumeOf).boneRemoved).toBe(15);
    // A step that no longer holds the flap at all
    expect(planFigures(withFlap(null, { flap: 'lift' }), [...MESHES, flap], volumeOf).boneRemoved).toBe(15);
    // Operations that do not say which structure they made: what was chosen for the flap decides.
    const bare = (flapOption: string) => ({ ...operation('craniotomy', { flap_volume: 12, bone_lost: 3 }), params: { flap: flapOption } });
    expect(planFigures(planWith(bare('remove')), MESHES, volumeOf).boneRemoved).toBe(15);
    expect(planFigures(planWith(bare('in-place')), MESHES, volumeOf).boneRemoved).toBe(3);
  });

  describe('of a plan whose tumor surface was replaced in the case since', () => {
    /** The case now has version 2 of the tumor, 30 mL. The plan was made with version 1 of 20 mL and resects it down to 4 mL. */
    const rebuilt = [MESHES[0], MESHES[1], mesh('tumor', 'tumor', 30, { name: 'Glioma', current_version: { id: 'tumor-v2', volume_ml: 30 } } as unknown as Partial<Mesh>)];
    const volumes: VolumeOf = ({ version_id }) => ({ 'tumor-v1': 20, 'tumor-v2': 30, 'tumor-resected': 4 })[version_id] ?? null;
    const resected = (): PlanData => {
      const data = planWith();
      return updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'tumor-resected' } : o)) }));
    };

    it('measures the extent against the surface in its first step, as the report does', () => {
      const figures = planFigures(resected(), rebuilt, volumes);
      expect(figures.residual).toBe(4);
      expect(figures.extent).toBeCloseTo(80, 9);
      expect(figures.replacedTumors).toEqual(['Glioma']);
      // A plan in which nothing is resected yet has an extent of 0, not of a third.
      expect(planFigures(planWith(), rebuilt, volumes)).toMatchObject({ extent: 0, residual: 20, replacedTumors: ['Glioma'] });
    });

    it('does not mark a plan that shows the surface the case has', () => {
      expect(planFigures(resected(), MESHES, volumes).replacedTumors).toBeUndefined();
      // The open plan has a correction that is not stored yet: that one counts as the reconstruction.
      expect(planFigures(resected(), rebuilt, volumes, () => 'tumor-v1').replacedTumors).toBeUndefined();
    });
  });

  it('counts a resized tumor of a stored plan with the volume it is shown with', () => {
    const stored = storedVolumes([{ id: 'tumor-v1', volume_ml: 20 }, { id: 'open-v1', volume_ml: null }]);
    const twice = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 5, 6, 7, 1];
    const moved = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1];
    expect(stored({ version_id: 'tumor-v1', transform: IDENTITY })).toBe(20);
    expect(stored({ version_id: 'tumor-v1', transform: moved })).toBe(20);
    expect(stored({ version_id: 'tumor-v1', transform: twice })).toBe(160);
    expect(stored({ version_id: 'open-v1', transform: IDENTITY })).toBeNull();
    expect(stored({ version_id: 'unknown', transform: IDENTITY })).toBeNull();
    // Shrunk to half its width in the last step: an eighth is left.
    let data = planWith();
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, transform: twice.map((v, i) => (i < 12 ? v / 4 : v)) } : o)) }));
    expect(planFigures(data, MESHES, stored)).toMatchObject({ residual: 2.5, extent: 87.5 });
  });

  it('writes the extent of resection as the report does', () => {
    expect(formatFigure('extent', { extent: 99.6, residual: 0.16 })).toBe('> 99%');
    expect(formatFigure('extent', { extent: 100, residual: 0 })).toBe('100%');
    expect(formatFigure('extent', { extent: 0.3, residual: 19.94 })).toBe('< 1%');
    expect(formatFigure('extent', { extent: 0, residual: 20 })).toBe('0%');
    expect(formatFigure('extent', { extent: 80, residual: 4 })).toBe('80%');
    expect(formatFigure('residual', { extent: 80, residual: 4 })).toBe('4.00 mL');
    expect(formatFigure('boneOpening', { boneOpening: 18.04 })).toBe('18.0 cm²');
    expect(formatFigure('path', {})).toBeNull();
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
