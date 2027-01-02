import { describe, expect, it } from 'vitest';
import type { Mesh, Operation, PlanData, PlanStage, StageObject } from '@/lib/api/types';
import { remapIds } from './ids';
import { activeStage, adoptMeshes, clearAdjusted, duplicateStage, exchangeVersion, handOf, initialPlanData, insertStage, isOutdated, markAdjusted, mergeUpdated, moveStage, placeByHand, referencedIds, removeStage, stageStart, startingVersion, updateObject, updateStage } from './plan-data';

const mesh = (id: string, structure: string, version = `${id}-v1`): Mesh =>
  ({ id, structure, plan_id: null, color: '#ffffff', opacity: 1, current_version: { id: version }, original_version: { id: `${id}-v1` } }) as unknown as Mesh;
const meshes = [mesh('skull', 'skull'), mesh('brain', 'brain'), mesh('lobe', 'frontal_lobe_left'), mesh('art', 'arteries')];
const area = mesh('hand', 'functional_area');
const operation = (changes: Operation['changes']): Operation => ({ id: 'op', type: 'craniotomy', label: '', at: '', params: {}, changes, metrics: [] });

describe('plan data', () => {
  it('starts with the anatomy, hides repeated parts and marks critical structures', () => {
    const data = initialPlanData(meshes);
    expect(activeStage(data).objects.map((o) => o.visible)).toEqual([true, true, false, true]);
    expect(data.critical_mesh_ids).toEqual(['art']);
    expect(initialPlanData([...meshes, area]).critical_mesh_ids).toEqual(['art', 'hand']);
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

  it('leaves the length of a cut with the flap that was reflected along it when the incision goes', () => {
    const metric = (key: string, value: number) => ({ key, label: key, value, unit: 'mm' as const, basis: 'simulated' as const });
    const line = [[0, 0, 0], [30, 0, 0], [30, 40, 0]];
    const incision = (params: Record<string, unknown>, ...metrics: Operation['metrics']): Operation => ({ ...operation([]), type: 'incision', params, metrics });
    const steps: [string, Operation][] = [
      ['Cut', incision({ line, flap: false }, metric('incision_length', 70), metric('layer_thickness', 6))],
      ['Flap', incision({ line, flap: true, cutBefore: true }, metric('layer_thickness', 6), metric('flap_area', 6))],
      // Along another line, cut and reflected in one go.
      ['Another flap', incision({ line: line.slice(1), flap: true }, metric('incision_length', 40), metric('flap_area', 1))],
      ['Craniotomy', operation([])],
    ];
    let data = initialPlanData(meshes);
    for (const [name, done] of steps) {
      data = insertStage(data, activeStage(data).id, name, 'custom');
      data = updateStage(data, activeStage(data).id, (stage) => ({ ...stage, operations: [done] }));
    }
    const [, cut, flap, another, craniotomy] = data.stages;
    const left = removeStage(data, cut.id).stages;
    expect(left.map((stage) => stage.name)).toEqual(['Initial anatomy', 'Flap', 'Another flap', 'Craniotomy']);
    // The skin of that step still has the cut in it.
    expect(left[1].operations[0].metrics).toEqual([metric('incision_length', 70), metric('layer_thickness', 6), metric('flap_area', 6)]);
    expect(left.slice(2)).toEqual([another, craniotomy]);
    // Nothing goes over from a step that holds no incision, or from the flap to the incision.
    expect(removeStage(data, craniotomy.id).stages[2]).toBe(flap);
    expect(removeStage(data, flap.id).stages[1]).toBe(cut);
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
    // Another version starts in its own place: the earlier position does not carry over. What was there before is told.
    const before = { mesh_id: 'skull', before_version_id: 'skull-v1' };
    expect(stage.adjusted).toEqual([{ ...before, version: true }, { mesh_id: 'brain', reset: true, before_version_id: 'brain-v1' }]);
    const skull = stage.objects.find((o) => o.mesh_id === 'skull')!;
    expect([skull.version_id, skull.flap, skull.transform]).toEqual(['skull-v7', null, fresh.objects[0].transform]);
    expect(handOf(stage)).toEqual([{ ...before, version_id: 'skull-v7' }, { mesh_id: 'brain', reconstruction: true, before_version_id: 'brain-v1' }]);

    // Moved after the version was chosen: both are kept, the version first.
    const then = placeByHand(stage, [{ mesh_id: 'skull', transform: moved }], () => null);
    expect(handOf(then)![0]).toEqual({ ...before, version_id: 'skull-v7', transform: moved });
    const again = placeByHand(fresh, handOf(then)!, () => 'brain-v2');
    expect(again.objects.find((o) => o.mesh_id === 'skull')).toMatchObject({ version_id: 'skull-v7', transform: moved });
    expect(again.objects.find((o) => o.mesh_id === 'brain')!.version_id).toBe('brain-v2');
    // Chosen again, it still tells what was there at first. A plan that was stored without that goes on without it.
    const other = (from: PlanStage) => placeByHand(from, [{ mesh_id: 'skull', version_id: 'skull-v8' }], () => null).adjusted!.find((mark) => mark.mesh_id === 'skull');
    expect(other(then)).toEqual({ ...before, version: true });
    expect(other({ ...then, adjusted: [{ mesh_id: 'skull', version: true }] })).toEqual({ mesh_id: 'skull', version: true });
    expect(other({ ...fresh, adjusted: [{ mesh_id: 'skull', moved: true }] })).toEqual({ ...before, version: true });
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
    const stage = { ...fresh, adjusted: [{ mesh_id: 'local-1', reset: true as const, before_version_id: 'local-4' }], operations: [{ ...operation([]), hand: [{ mesh_id: 'local-1', version_id: 'local-2', before_version_id: 'local-3' }] }] };
    const mapped = remapIds(stage, new Map([['local-1', 'M'], ['local-2', 'V'], ['local-3', 'W'], ['local-4', 'X']]));
    expect(mapped.adjusted).toEqual([{ mesh_id: 'M', reset: true, before_version_id: 'X' }]);
    expect(mapped.operations[0].hand).toEqual([{ mesh_id: 'M', version_id: 'V', before_version_id: 'W' }]);
    // The versions chosen by hand, and those that were there before, count as used by the plan, so they are stored and kept.
    const data: PlanData = { ...initialPlanData([]), stages: [mapped] };
    expect([...referencedIds(data).versions]).toEqual(expect.arrayContaining(['V', 'W', 'X']));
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

describe('steps made from another surface than the one below them', () => {
  const anatomy = [...meshes, mesh('tumor', 'tumor')];
  const rebuilt = [...meshes, mesh('tumor', 'tumor', 'tumor-v2')];
  const versionOf = (data: PlanData, stage: number, meshId: string) => data.stages[stage].objects.find((o) => o.mesh_id === meshId)?.version_id;
  const outdated = (data: PlanData) => data.stages.map((stage) => isOutdated(data, stage));
  /** What a step looks like after its operation gave a structure another version. */
  const work = (stage: PlanStage, meshId: string, from: string, to: string, hand?: Operation['hand']): PlanStage =>
    ({ ...updateObject(stage, meshId, { version_id: to }), operations: [{ ...operation([{ mesh_id: meshId, before_version_id: from, after_version_id: to }]), ...(hand && { hand }) }] });
  /** The anatomy, a craniotomy and the resection of a tumor; each step was built on the one before it. */
  function planned(): PlanData {
    let data = initialPlanData(anatomy);
    data = insertStage(data, data.stages[0].id, 'Craniotomy', 'craniotomy');
    data = updateStage(data, data.stages[1].id, (stage) => work(stage, 'skull', 'skull-v1', 'skull-open'));
    data = insertStage(data, data.stages[1].id, 'Resection', 'resection');
    // Each time is another one, as when the steps are made one after the other.
    data = { ...data, stages: data.stages.map((stage, i) => ({ ...stage, updated_at: `t${i}`, based_on: i ? { stage_id: data.stages[i - 1].id, updated_at: `t${i - 1}` } : null })) };
    return updateStage(data, data.stages[2].id, (stage) => work(stage, 'tumor', 'tumor-v1', 'tumor-rest'));
  }

  it('marks the step that worked on a surface which the case replaced while the plan was open', () => {
    const data = planned();
    expect(outdated(data)).toEqual([false, false, false]);
    const adopted = adoptMeshes(data, rebuilt, anatomy);
    // The first step moves on to the new surface. The resection still shows what was left of the old one.
    expect([0, 1, 2].map((stage) => versionOf(adopted, stage, 'tumor'))).toEqual(['tumor-v2', 'tumor-v2', 'tumor-rest']);
    expect(outdated(adopted)).toEqual([false, false, true]);
    // Computing steps again tells by these times what was changed by hand meanwhile.
    expect(adopted.stages.map((stage) => stage.updated_at)).toEqual(['t0', 't1', 't2']);
    expect(adoptMeshes(adopted, rebuilt, rebuilt)).toBe(adopted);
    // Another surface that the case replaces later does not take the mark away.
    const later = adoptMeshes(adopted, [mesh('skull', 'skull'), mesh('brain', 'brain', 'brain-v2'), ...rebuilt.slice(2)], rebuilt);
    expect(versionOf(later, 2, 'brain')).toBe('brain-v2');
    expect(outdated(later)).toEqual([false, false, true]);

    // Run again on the new surface, the step is up to date.
    const again = updateStage(later, later.stages[2].id, (stage) => ({ ...work(stage, 'tumor', 'tumor-v2', 'tumor-rest-2'), based_on: { stage_id: later.stages[1].id, updated_at: 't1' }, updated_at: 't3' }));
    expect(outdated(again)).toEqual([false, false, false]);
    expect(adoptMeshes(again, rebuilt, rebuilt)).toBe(again);
  });

  it('marks what was computed from a surface that the case replaced meanwhile', () => {
    const data = planned();
    const before = data.stages;
    const computed = before.with(2, { ...work(before[2], 'tumor', 'tumor-v1', 'tumor-rest-1b'), based_on: { stage_id: before[1].id, updated_at: 't1' }, updated_at: 'computed' });
    const merged = (current: PlanData): PlanData => ({ ...current, stages: mergeUpdated(current.stages, before, computed).stages });
    expect(outdated(merged(data))).toEqual([false, false, false]);
    const result = merged(adoptMeshes(data, rebuilt, anatomy));
    expect([0, 2].map((stage) => versionOf(result, stage, 'tumor'))).toEqual(['tumor-v2', 'tumor-rest-1b']);
    expect(outdated(result)).toEqual([false, false, true]);
    // A surface that this step did not work on may have been replaced.
    const other = merged(adoptMeshes(data, [mesh('skull', 'skull'), mesh('brain', 'brain', 'brain-v2'), ...anatomy.slice(2)], anatomy));
    expect(versionOf(other, 2, 'brain')).toBe('brain-v2');
    expect(outdated(other)).toEqual([false, false, false]);
  });

  it('keeps the mark when another structure is corrected after the one the step was made from', () => {
    const skull = exchangeVersion(planned(), 'skull', 'skull-v1', 'skull-v2', 'c1');
    expect([0, 1, 2].map((stage) => versionOf(skull, stage, 'skull'))).toEqual(['skull-v2', 'skull-open', 'skull-open']);
    expect(outdated(skull)).toEqual([false, true, false]);
    // The craniotomy shows the tumor unchanged, and so do the steps around it.
    const both = exchangeVersion(skull, 'brain', 'brain-v1', 'brain-v2', 'c2');
    expect([0, 1, 2].map((stage) => versionOf(both, stage, 'brain'))).toEqual(['brain-v2', 'brain-v2', 'brain-v2']);
    expect(outdated(both)).toEqual([false, true, false]);
  });

  it('leaves steps as up to date, or out of date, as they were when what they are built on changes in the same way', () => {
    const data = planned();
    const corrected = exchangeVersion(data, 'brain', 'brain-v1', 'brain-v2', 'c1');
    expect(outdated(corrected)).toEqual([false, false, false]);
    expect(corrected.stages.map((stage) => stage.updated_at)).toEqual(['c1', 'c1', 'c1']);
    // Something was moved by hand in the first step, which put the second one out of date.
    const moved = updateStage(data, data.stages[0].id, (stage) => ({ ...markAdjusted(stage, 'art', 'moved'), updated_at: 'by hand' }));
    expect(outdated(moved)).toEqual([false, true, false]);
    expect(outdated(exchangeVersion(moved, 'brain', 'brain-v1', 'brain-v2', 'c1'))).toEqual([false, true, false]);
    // A step that is put back to where it was built is up to date again, corrected or not.
    const last = data.stages[2].id;
    const aside = moveStage(data, last, 1);
    expect(outdated(aside)).toEqual([false, true, true]);
    expect(outdated(moveStage(exchangeVersion(aside, 'brain', 'brain-v1', 'brain-v2', 'c1'), last, 2))).toEqual([false, false, false]);
  });

  it('marks a step that worked on the surface also when it shows the reconstruction again', () => {
    const data = planned();
    // The user puts the tumor back in the resection step; a cavity made from it stays there.
    const reset = updateStage(data, data.stages[2].id, (stage) => placeByHand(stage, [{ mesh_id: 'tumor', reconstruction: true }], () => 'tumor-v1'));
    const corrected = exchangeVersion(reset, 'tumor', 'tumor-v1', 'tumor-v2', 'c1');
    expect(versionOf(corrected, 2, 'tumor')).toBe('tumor-v2');
    expect(outdated(corrected)).toEqual([false, false, true]);
    expect(outdated(adoptMeshes(reset, rebuilt, anatomy))).toEqual([false, false, true]);
  });

  it('finds such steps in a plan that was stored without the mark', () => {
    // The first step has moved on to version 2, the resection was made from version 1, and nothing says so.
    const data = planned();
    const stored = { ...data, stages: data.stages.map((stage, i) => (i < 2 ? updateObject(stage, 'tumor', { version_id: 'tumor-v2' }) : stage)) };
    expect(outdated(stored)).toEqual([false, false, false]);
    expect(outdated(adoptMeshes(stored, rebuilt))).toEqual([false, false, true]);
    // The plan as it should be stays the same.
    expect(adoptMeshes(data, anatomy)).toBe(data);
    // Also when the case has another surface by now, as long as the steps agree among themselves.
    expect(adoptMeshes(data, rebuilt)).toBe(data);
    // Versions set by hand before the operation are set again before it is repeated. A position is no version.
    const byHand = (hand: NonNullable<Operation['hand']>) => adoptMeshes(updateStage(data, data.stages[2].id, (stage) => work(stage, 'tumor', 'tumor-other', 'tumor-rest', hand)), anatomy);
    expect(outdated(byHand([{ mesh_id: 'tumor', version_id: 'tumor-other' }]))).toEqual([false, false, false]);
    expect(outdated(byHand([{ mesh_id: 'tumor', reconstruction: true }]))).toEqual([false, false, false]);
    expect(outdated(byHand([{ mesh_id: 'tumor', transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1] as StageObject['transform'] }]))).toEqual([false, false, true]);
  });

  it('knows the version a plan started from, as long as the first step shows it unchanged', () => {
    const data = planned();
    expect(startingVersion(data, 'tumor')).toBe('tumor-v1');
    expect(startingVersion(data, 'gone')).toBeNull();
    const first = data.stages[0].id;
    expect(startingVersion(updateStage(data, first, (stage) => work(stage, 'tumor', 'tumor-v1', 'tumor-cut')), 'tumor')).toBeNull();
    expect(startingVersion(updateStage(data, first, (stage) => placeByHand(stage, [{ mesh_id: 'tumor', version_id: 'tumor-sim' }], () => null)), 'tumor')).toBeNull();
    // Moved, or put back to the reconstruction of the time, it is still the reconstruction.
    expect(startingVersion(updateStage(data, first, (stage) => placeByHand(stage, [{ mesh_id: 'tumor', reconstruction: true }], () => 'tumor-v1')), 'tumor')).toBe('tumor-v1');
    expect(startingVersion(updateStage(data, first, (stage) => markAdjusted(stage, 'tumor', 'moved')), 'tumor')).toBe('tumor-v1');
  });
});
