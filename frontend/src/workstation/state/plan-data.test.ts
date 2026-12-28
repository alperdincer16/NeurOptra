import { describe, expect, it } from 'vitest';
import type { Mesh, Operation, PlanData } from '@/lib/api/types';
import { remapIds } from './ids';
import { activeStage, adoptMeshes, duplicateStage, initialPlanData, insertStage, isOutdated, moveStage, referencedIds, removeStage, stageStart, updateStage } from './plan-data';

const mesh = (id: string, structure: string, version = `${id}-v1`): Mesh =>
  ({ id, structure, plan_id: null, color: '#ffffff', opacity: 1, current_version: { id: version }, original_version: { id: `${id}-v1` } }) as unknown as Mesh;
const meshes = [mesh('skull', 'skull'), mesh('brain', 'brain'), mesh('lobe', 'frontal_lobe_left'), mesh('art', 'arteries')];
const operation = (changes: Operation['changes']): Operation => ({ id: 'op', type: 'craniotomy', label: '', at: '', params: {}, changes, metrics: [] });

describe('plan data', () => {
  it('starts with the anatomy, hides repeated parts and marks critical structures', () => {
    const data = initialPlanData(meshes);
    expect(activeStage(data).objects.map((o) => o.visible)).toEqual([true, true, false, true]);
    expect(data.critical_mesh_ids).toEqual(['art']);
  });

  it('adds, copies, moves and removes stages without touching the first', () => {
    let data = initialPlanData(meshes);
    const first = data.stages[0].id;
    data = insertStage(data, first, 'Incision', 'scalp_incision');
    data = insertStage(data, activeStage(data).id, 'Craniotomy', 'craniotomy');
    expect(data.stages.map((s) => s.name)).toEqual(['Initial anatomy', 'Incision', 'Craniotomy']);
    data = moveStage(data, data.stages[2].id, 1);
    expect(data.stages.map((s) => s.name)).toEqual(['Initial anatomy', 'Craniotomy', 'Incision']);
    expect(moveStage(data, data.stages[1].id, 0)).toBe(data);
    expect(removeStage(data, first)).toBe(data);
    data = duplicateStage(data, data.stages[1].id);
    expect(new Set(data.stages.map((s) => s.id)).size).toBe(4);
    data = removeStage(data, data.active_stage_id!);
    expect(activeStage(data).name).toBe('Craniotomy');
  });

  it('flags stages built on something that changed later', () => {
    let data = initialPlanData(meshes);
    data = insertStage(data, data.stages[0].id, 'A', 'craniotomy');
    data = insertStage(data, data.stages[1].id, 'B', 'dural_opening');
    expect(data.stages.some((s) => isOutdated(data, s))).toBe(false);
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, updated_at: 'later' }));
    expect(data.stages.map((s) => isOutdated(data, s))).toEqual([false, false, true]);
    data = moveStage(data, data.stages[2].id, 1);
    expect(isOutdated(data, data.stages[1])).toBe(true);
  });

  it('finds the state before the first operation of a stage', () => {
    let data = initialPlanData(meshes);
    const id = data.stages[0].id;
    data = updateStage(data, id, (s) => ({
      ...s,
      objects: [...s.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, version_id: 'skull-v3' } : o)), { ...s.objects[0], mesh_id: 'flap', version_id: 'flap-v2' }],
      operations: [
        operation([{ mesh_id: 'skull', before_version_id: 'skull-v1', after_version_id: 'skull-v2' }, { mesh_id: 'flap', before_version_id: null, after_version_id: 'flap-v1' }]),
        operation([{ mesh_id: 'skull', before_version_id: 'skull-v2', after_version_id: 'skull-v3' }, { mesh_id: 'flap', before_version_id: 'flap-v1', after_version_id: 'flap-v2' }]),
      ],
    }));
    const start = stageStart(data.stages[0]);
    expect(start.find((o) => o.mesh_id === 'skull')!.version_id).toBe('skull-v1');
    expect(start.some((o) => o.mesh_id === 'flap')).toBe(false);
  });

  it('follows changes of the case but keeps simulated versions', () => {
    let data = initialPlanData(meshes);
    data = insertStage(data, data.stages[0].id, 'A', 'craniotomy');
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, version_id: 'skull-sim' } : o)) }));
    const next = [mesh('skull', 'skull', 'skull-v2'), meshes[1], meshes[3], mesh('tumor', 'tumor')];
    const adopted = adoptMeshes(data, next, meshes);
    expect(adopted.stages[0].objects.map((o) => o.version_id)).toEqual(['skull-v2', 'brain-v1', 'art-v1', 'tumor-v1']);
    expect(adopted.stages[1].objects.map((o) => o.version_id)).toEqual(['skull-sim', 'brain-v1', 'art-v1', 'tumor-v1']);
    expect(adoptMeshes(adopted, next, next)).toBe(adopted);
  });

  it('does not put back anatomy that was removed in a stage', () => {
    let data = initialPlanData(meshes);
    data = insertStage(data, data.stages[0].id, 'Resection', 'resection');
    const [first, second] = data.stages;
    data = updateStage(data, second.id, (s) => ({ ...s, objects: s.objects.filter((o) => o.mesh_id !== 'brain'), operations: [operation([{ mesh_id: 'brain', before_version_id: 'brain-v1', after_version_id: null }])] }));
    // Saving hands out final ids, which renews the list of meshes without adding anatomy.
    expect(adoptMeshes(data, meshes.map((m) => ({ ...m })), meshes)).toBe(data);
    const adopted = adoptMeshes(data, [...meshes, mesh('tumor', 'tumor')], meshes);
    expect(adopted.stages.find((s) => s.id === first.id)!.objects.map((o) => o.mesh_id)).toContain('brain');
    expect(adopted.stages.find((s) => s.id === second.id)!.objects.map((o) => o.mesh_id)).toEqual(['skull', 'lobe', 'art', 'tumor']);
    // Also when the only stage that showed it is gone.
    const alone = { ...data, stages: data.stages.slice(1) };
    expect(adoptMeshes(alone, meshes, meshes)).toBe(alone);
  });

  it('replaces local ids everywhere and keeps untouched parts identical', () => {
    let data = initialPlanData([...meshes]);
    data = updateStage(data, data.stages[0].id, (s) => ({ ...s, operations: [operation([{ mesh_id: 'local-m', before_version_id: null, after_version_id: 'local-v' }])], notes: 'local-v' }));
    const mapped: PlanData = remapIds(data, new Map([['local-m', 'M'], ['local-v', 'V']]));
    expect(mapped.stages[0].operations[0].changes[0]).toEqual({ mesh_id: 'M', before_version_id: null, after_version_id: 'V' });
    expect(mapped.stages[0].objects).toBe(data.stages[0].objects);
    expect(referencedIds(mapped).versions.has('V')).toBe(true);
  });
});
