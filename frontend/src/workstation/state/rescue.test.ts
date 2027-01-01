/** What can be kept of a plan whose shapes are gone. Nothing is made up in their place. */
import { describe, expect, it } from 'vitest';
import type { Matrix4Elements, Measurement, Operation, PlanData, PlanStage, StageObject } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { changedSince } from './kept';
import { createStage } from './plan-data';
import { withoutLost } from './rescue';

const object = (meshId: string, versionId: string, more: Partial<StageObject> = {}): StageObject => ({ mesh_id: meshId, version_id: versionId, visible: true, flap: null, ...more }) as StageObject;
type Change = [meshId: string, before: string | null, after: string | null];
const operation = (label: string, changes: Change[], more: Partial<Operation> = {}): Operation =>
  ({ id: label, type: 'carve', label, at: '', params: {}, metrics: [], changes: changes.map(([mesh_id, before_version_id, after_version_id]) => ({ mesh_id, before_version_id, after_version_id })), ...more });
const step = (name: string, objects: StageObject[], operations: Operation[] = [], more: Partial<PlanStage> = {}): PlanStage => ({ ...createStage(name, 'custom', null, objects), id: name, operations, ...more });
const plan = (stages: PlanStage[], active = stages.at(-1)!.id): PlanData => ({ schema: 1, stages, active_stage_id: active, viewpoints: [], critical_mesh_ids: [] });
const changesOf = (stage: PlanStage) => stage.operations.map((op) => op.changes.map((change) => [change.mesh_id, change.before_version_id, change.after_version_id]));

describe('a plan without the shapes that are lost', () => {
  it('stays as it is when none of them is in it', () => {
    const data = plan([step('Initial', [object('skull', 's1')]), step('Craniotomy', [object('skull', 's2')], [operation('Opening', [['skull', 's1', 's2']])])]);
    expect(withoutLost(data, new Set(['other']))).toEqual({ data, left: [], measurements: [] });
  });

  it('loses the steps that show one, and names them', () => {
    const data = plan([step('Initial', [object('skull', 's1')]), step('Craniotomy', [object('skull', 's2')]), step('Resection', [object('skull', 's1'), object('tumor', 't2')])], 'Craniotomy');
    const { data: kept, left } = withoutLost(data, new Set(['s2']));
    expect([kept.stages.map((stage) => stage.name), left]).toEqual([['Initial', 'Resection'], ['Craniotomy']]);
    // The step that was open is gone: the last one that is left is shown.
    expect(kept.active_stage_id).toBe('Resection');
    expect(withoutLost(data, new Set(['t2'])).data.active_stage_id).toBe('Craniotomy');
  });

  it('counts the flat shape of a flap, what a step began with and what was set by hand', () => {
    const flap = object('flap', 'turned', { flap: { hinge: [[0, 0, 0], [10, 0, 0]], normal: [0, 0, 1], direction: [0, 1, 0], rest_version_id: 'flat', angle_deg: 60, bend_radius_mm: 4 } });
    const cases: [PlanStage, string][] = [
      [step('Flap', [flap]), 'flat'],
      [step('Opening', [object('skull', 's2')], [operation('Opening', [['skull', 's1', 's2']])]), 's1'],
      [step('By hand', [object('skull', 's2')], [operation('Opening', [['skull', 's1', 's2']], { hand: [{ mesh_id: 'tumor', version_id: 't2' }] })]), 't2'],
    ];
    for (const [stage, lost] of cases) expect(withoutLost(plan([step('Initial', []), stage]), new Set([lost])).left).toEqual([stage.name]);
  });

  it('closes the gap when a shape between two operations is lost', () => {
    const stage = step('Drilling', [object('skull', 's4')], [operation('First', [['skull', 's1', 's2']]), operation('Second', [['skull', 's2', 's3']]), operation('Third', [['skull', 's3', 's4']])]);
    const kept = (...lost: string[]) => changesOf(withoutLost(plan([stage]), new Set(lost)).data.stages[0]);
    expect(kept('s2')).toEqual([[], [['skull', 's1', 's3']], [['skull', 's3', 's4']]]);
    expect(kept('s3')).toEqual([[['skull', 's1', 's2']], [], [['skull', 's2', 's4']]]);
    expect(kept('s2', 's3')).toEqual([[], [], [['skull', 's1', 's4']]]);
  });

  it('forgets lost shapes of what the step does not show, and in the sources of a measurement', () => {
    const measured = { id: 'm', mesh_version_ids: ['s2', 'p1'] } as Measurement;
    const stage = step('Drilling', [object('skull', 's2')], [operation('Separate', [['skull', 's1', 's2'], ['part', null, 'p1']])], { measurements: [measured] });
    const { data, left } = withoutLost(plan([stage]), new Set(['p1']));
    expect([left, changesOf(data.stages[0]), data.stages[0].measurements[0].mesh_version_ids]).toEqual([[], [[['skull', 's1', 's2']]], ['s2']]);
  });

  it('keeps the place of a surface with it, whichever of two is lost', () => {
    const at = (x: number) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1] as Matrix4Elements;
    const between = { id: 'm', type: 'distance', label: '', mesh_version_ids: ['p1', 's2'], mesh_transforms: [at(0), at(8)] } as unknown as Measurement;
    const stage = step('Drilling', [object('skull', 's2', { transform: at(8) })], [], { measurements: [between] });
    const kept = (lost: string) => withoutLost(plan([stage]), new Set([lost])).data.stages[0].measurements[0];
    expect(kept('p1')).toMatchObject({ mesh_version_ids: ['s2'], mesh_transforms: [at(8)] });
    // The skull lies where it was measured.
    expect(changedSince(kept('p1'), stage)).toBeNull();
    const other = step('Drilling', [object('part', 'p1')], [], { measurements: [between] });
    expect(withoutLost(plan([other]), new Set(['s2'])).data.stages[0].measurements[0]).toMatchObject({ mesh_version_ids: ['p1'], mesh_transforms: [at(0)] });
  });

  it('loses what was measured of a surface that is lost, and names it', () => {
    const measured = (type: Measurement['type'], label: string, ...versions: string[]) => ({ id: label || type, type, label, mesh_version_ids: versions }) as Measurement;
    const tract = { ...measured('clearance', 'Margin of Approach to Tract'), trajectory_id: 'path' };
    const stage = step('Resection', [object('skull', 's2')], [], {
      measurements: [
        measured('clearance', 'Distance from Skull to Tumor', 's2', 't1'), measured('clearance', 'Distance from Skull to Brain', 's2', 'b1'), tract,
        measured('surface_area', '', 't1'), measured('derived', 'Exposed surface of Tumor', 't1'), measured('distance', 'Across', 't1'),
      ],
    });
    const { data, left, measurements } = withoutLost(plan([step('Opening', [object('tumor', 't1')], [], { measurements: [measured('clearance', 'Gone with its step', 't1')] }), stage]), new Set(['t1']));
    expect(left).toEqual(['Opening']);
    expect(data.stages[0].measurements.map((m) => m.label)).toEqual(['Distance from Skull to Brain', 'Margin of Approach to Tract', 'Across']);
    expect(measurements).toEqual(['Distance from Skull to Tumor', 'Surface area', 'Exposed surface of Tumor']);
  });

  it('leaves it to an exposure to say that what was in the way has changed', () => {
    const exposure = { id: 'm', type: 'derived', label: 'Exposed surface of Tumor', basis: 'simulated', mesh_version_ids: ['t2'], mesh_transforms: [[...IDENTITY]], in_the_way: { mesh_version_ids: ['b1'], mesh_transforms: [[...IDENTITY]] } } as unknown as Measurement;
    const stage = step('Resection', [object('tumor', 't2', { transform: IDENTITY }), object('brain', 'b2', { transform: IDENTITY })], [], { measurements: [exposure] });
    const [kept] = withoutLost(plan([stage]), new Set(['b1'])).data.stages[0].measurements;
    expect(changedSince(kept, stage)).toEqual({ of: 'cover', how: 'changed', versionId: 'b1' });
  });

  it('is empty when no step can stay', () => {
    const { data, left } = withoutLost(plan([step('Initial', [object('skull', 's1')])]), new Set(['s1']));
    expect([data.stages, data.active_stage_id, left]).toEqual([[], null, ['Initial']]);
  });
});
