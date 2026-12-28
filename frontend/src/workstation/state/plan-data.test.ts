import { describe, expect, it } from 'vitest';
import type { Mesh, Operation, PlanData, StageObject } from '@/lib/api/types';
import { remapIds } from './ids';
import { activeStage, adoptMeshes, clearAdjusted, duplicateStage, handOf, initialPlanData, insertStage, isOutdated, markAdjusted, mergeUpdated, moveStage, placeByHand, referencedIds, removeStage, stageStart, updateObject, updateStage } from './plan-data';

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

  it('remembers what was set by hand until an operation replaces the object', () => {
    const stage = activeStage(initialPlanData(meshes));
    expect(stage.adjusted).toBeUndefined();
    const moved = markAdjusted(stage, 'art', 'moved');
    const both = markAdjusted(markAdjusted(moved, 'skull', 'folded'), 'skull', 'moved');
    expect(both.adjusted).toEqual([{ mesh_id: 'art', moved: true }, { mesh_id: 'skull', folded: true, moved: true }]);
    expect(markAdjusted(both, 'art', 'moved')).toBe(both);
    expect(stage.adjusted).toBeUndefined();
    expect(clearAdjusted(both, ['skull']).adjusted).toEqual([{ mesh_id: 'art', moved: true }]);
    expect(clearAdjusted(both, ['brain'])).toBe(both);
    expect(clearAdjusted(stage, ['skull'])).toBe(stage);
  });

  it('reads back what is set by hand and sets it again on a stage computed anew', () => {
    const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1] as unknown as StageObject['transform'];
    const flap = { rest_version_id: 'flat', hinge: [[0, 0, 0], [1, 0, 0]], normal: [0, 0, 1], direction: [0, 1, 0], angle_deg: 150, bend_radius_mm: 4 } as StageObject['flap'];
    const fresh = activeStage(initialPlanData(meshes));
    expect(handOf(fresh)).toBeUndefined();

    let stage = placeByHand(fresh, [{ mesh_id: 'art', transform: moved }, { mesh_id: 'gone', transform: moved }], () => null);
    stage = markAdjusted(updateObject(stage, 'skull', { version_id: 'folded', flap }), 'skull', 'folded');
    const hand = handOf(stage)!;
    expect(hand).toEqual([{ mesh_id: 'art', transform: moved }, { mesh_id: 'skull', fold: { angle_deg: 150, bend_radius_mm: 4 } }]);

    // The same stage computed again from the anatomy: the position is back, the fold is left to the caller.
    const again = placeByHand(fresh, hand, () => null);
    expect(again.objects.find((o) => o.mesh_id === 'art')!.transform).toEqual(moved);
    expect(again.objects.find((o) => o.mesh_id === 'skull')).toBe(fresh.objects.find((o) => o.mesh_id === 'skull'));
    expect(again.adjusted).toEqual([{ mesh_id: 'art', moved: true }]);
    expect(fresh.objects.find((o) => o.mesh_id === 'art')!.transform).not.toEqual(moved);
  });

  it('keeps a version chosen by hand, and the reconstruction by what it is at the time', () => {
    const moved = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1] as unknown as StageObject['transform'];
    const fresh = activeStage(initialPlanData(meshes));
    let stage = placeByHand(fresh, [{ mesh_id: 'skull', transform: moved }], () => null);
    stage = placeByHand(stage, [{ mesh_id: 'skull', version_id: 'skull-v7' }, { mesh_id: 'brain', reconstruction: true }], () => 'brain-v1');
    // Another version starts in its own place: the earlier position does not carry over.
    expect(stage.adjusted).toEqual([{ mesh_id: 'skull', version: true }, { mesh_id: 'brain', reset: true }]);
    const skull = stage.objects.find((o) => o.mesh_id === 'skull')!;
    expect([skull.version_id, skull.flap, skull.transform]).toEqual(['skull-v7', null, fresh.objects[0].transform]);
    expect(handOf(stage)).toEqual([{ mesh_id: 'skull', version_id: 'skull-v7' }, { mesh_id: 'brain', reconstruction: true }]);

    // Moved after the version was chosen: both are kept, the version first.
    const then = placeByHand(stage, [{ mesh_id: 'skull', transform: moved }], () => null);
    expect(handOf(then)![0]).toEqual({ mesh_id: 'skull', version_id: 'skull-v7', transform: moved });
    const again = placeByHand(fresh, handOf(then)!, () => 'brain-v2');
    expect(again.objects.find((o) => o.mesh_id === 'skull')).toMatchObject({ version_id: 'skull-v7', transform: moved });
    expect(again.objects.find((o) => o.mesh_id === 'brain')!.version_id).toBe('brain-v2');
  });

  it('counts a stage with hand-set objects as work: copies start clean, later stages are flagged', () => {
    const data = initialPlanData(meshes);
    const first = updateStage(data, data.stages[0].id, (stage) => markAdjusted(stage, 'art', 'moved'));
    const copied = duplicateStage(first, first.stages[0].id);
    expect(copied.stages[0].adjusted).toEqual([{ mesh_id: 'art', moved: true }]);
    expect(copied.stages[1].adjusted).toBeUndefined();

    // Three stages; something is set by hand in the middle one, and then it is removed.
    let plan = insertStage(data, data.stages[0].id, 'A', 'custom');
    plan = insertStage(plan, plan.stages[1].id, 'B', 'custom');
    const middle = plan.stages[1].id;
    const lastIsOutdated = (data: PlanData) => isOutdated(data, data.stages.at(-1)!);
    expect(lastIsOutdated(plan)).toBe(false);
    // Nothing was done in the middle stage: the one after it continues from the first.
    expect(lastIsOutdated(removeStage(plan, middle))).toBe(false);
    const set = updateStage(plan, middle, (stage) => markAdjusted(stage, 'art', 'moved'));
    expect(lastIsOutdated(removeStage(set, middle))).toBe(true);
  });

  it('replaces temporary ids in what was set by hand', () => {
    const fresh = activeStage(initialPlanData([mesh('local-1', 'skull')]));
    const stage = { ...markAdjusted(fresh, 'local-1', 'moved'), operations: [{ ...operation([]), hand: [{ mesh_id: 'local-1', version_id: 'local-2' }] }] };
    const mapped = remapIds(stage, new Map([['local-1', 'M'], ['local-2', 'V']]));
    expect(mapped.adjusted).toEqual([{ mesh_id: 'M', moved: true }]);
    expect(mapped.operations[0].hand).toEqual([{ mesh_id: 'M', version_id: 'V' }]);
    // The version chosen by hand counts as used by the plan, so it is stored and kept.
    const data: PlanData = { ...initialPlanData([]), stages: [mapped] };
    expect(referencedIds(data).versions.has('V')).toBe(true);
  });

  it('writes recomputed stages into the plan as it is by then', () => {
    let plan = initialPlanData(meshes);
    plan = insertStage(plan, plan.stages[0].id, 'Craniotomy', 'craniotomy');
    plan = insertStage(plan, plan.stages[1].id, 'Dura', 'dural_opening');
    const before = plan.stages;
    const [first, second, third] = before;
    // The computation gave the second and third stage new geometry.
    const again = (stage: typeof second, version: string) => ({
      ...updateObject(stage, 'skull', { version_id: version }), operations: [operation([{ mesh_id: 'skull', before_version_id: 'skull-v1', after_version_id: version }])], updated_at: 'computed', adjusted: undefined,
    });
    const computed = [first, again(second, 'skull-a'), again(third, 'skull-b')];

    // Meanwhile: a note in the first stage, a note and a hidden brain in the second, a moved artery in the third.
    const meanwhile = [
      { ...first, notes: 'note 1' },
      { ...updateObject(second, 'brain', { visible: false }), notes: 'note 2' },
      { ...markAdjusted(updateObject(third, 'art', { transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1] }), 'art', 'moved'), updated_at: 'by hand' },
    ];
    const { stages, skipped } = mergeUpdated(meanwhile, before, computed);

    expect(stages[0]).toBe(meanwhile[0]);
    // Geometry and operations come from the computation, the rest from the plan as it is now.
    expect(stages[1].notes).toBe('note 2');
    expect(stages[1].objects.find((o) => o.mesh_id === 'skull')?.version_id).toBe('skull-a');
    expect(stages[1].objects.find((o) => o.mesh_id === 'brain')?.visible).toBe(false);
    expect(stages[1].operations).toHaveLength(1);
    expect(stages[1].updated_at).toBe('computed');
    // A stage whose geometry was changed meanwhile is kept as it is and named.
    expect(skipped).toEqual(['Dura']);
    expect(stages[2]).toBe(meanwhile[2]);

    // Without changes in between, the result is the computed list.
    expect(mergeUpdated(before, before, computed).stages).toEqual(computed);
    // A stage deleted meanwhile is not brought back; a new one is left alone.
    const added = { ...third, id: 'new', name: 'New' };
    const reordered = mergeUpdated([first, third, added], before, computed);
    expect(reordered.stages.map((stage) => stage.id)).toEqual([first.id, third.id, 'new']);
    expect(reordered.stages[1].objects.find((o) => o.mesh_id === 'skull')?.version_id).toBe('skull-b');
    expect(reordered.stages[2]).toBe(added);
  });

  it('keeps what the case changed while stages were computed again', () => {
    let plan = initialPlanData(meshes);
    plan = insertStage(plan, plan.stages[0].id, 'Craniotomy', 'craniotomy');
    plan = insertStage(plan, plan.stages[1].id, 'Dura', 'dural_opening');
    const before = plan.stages;
    // The computation gave the second and third stage a new skull and a bone flap.
    const flap: StageObject = { ...before[1].objects[0], mesh_id: 'local-flap', version_id: 'local-flap-v1' };
    const again = (stage: (typeof before)[number], version: string) => ({
      ...updateObject(stage, 'skull', { version_id: version }), objects: [...updateObject(stage, 'skull', { version_id: version }).objects, flap],
      operations: [operation([{ mesh_id: 'skull', before_version_id: 'skull-v1', after_version_id: version }, { mesh_id: 'local-flap', before_version_id: null, after_version_id: 'local-flap-v1' }])], updated_at: 'computed',
    });
    const computed = [before[0], again(before[1], 'skull-a'), again(before[2], 'skull-b')];

    // Meanwhile a surface job ended: the case gained vessels, lost the lobe, and has a new brain and a new skull.
    const now = [mesh('skull', 'skull', 'skull-v2'), mesh('brain', 'brain', 'brain-v2'), mesh('art', 'arteries'), mesh('veins', 'veins')];
    const live = adoptMeshes(plan, now, meshes).stages;
    expect(live[1].objects.map((o) => o.version_id)).toEqual(['skull-v2', 'brain-v2', 'art-v1', 'veins-v1']);

    const { stages, skipped } = mergeUpdated(live, before, computed);
    expect(skipped).toEqual([]);
    expect(stages[0]).toBe(live[0]);
    for (const [index, skull] of [[1, 'skull-a'], [2, 'skull-b']] as const) {
      const versions = Object.fromEntries(stages[index].objects.map((o) => [o.mesh_id, o.version_id]));
      // The skull was cut by the computation: its result stays. The brain was not touched: the new reconstruction stays.
      expect(versions).toEqual({ skull, brain: 'brain-v2', art: 'art-v1', 'local-flap': 'local-flap-v1', veins: 'veins-v1' });
      expect(stages[index].operations).toHaveLength(1);
    }
  });

  it('forgets a hand mark when an operation replaces the object', () => {
    const stage = markAdjusted(markAdjusted(activeStage(initialPlanData(meshes)), 'skull', 'reset'), 'art', 'moved');
    expect(clearAdjusted(stage, ['skull']).adjusted).toEqual([{ mesh_id: 'art', moved: true }]);
    expect(handOf(clearAdjusted(stage, ['skull', 'art']))).toBeUndefined();
  });
});
