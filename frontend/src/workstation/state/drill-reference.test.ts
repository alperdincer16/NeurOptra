import { describe, expect, it } from 'vitest';
import type { HandMark, HandState, Operation, PlanStage, StageObject } from '@/lib/api/types';
import { createGeometryEngine } from '@/lib/geometry/engine';
import { box } from '@/lib/geometry/testing/shapes';
import { removeTools } from '@/lib/surgery/removal';
import { IDENTITY, translation } from '@/lib/vec';
import { drillReference, surfaceRemoved } from './drill-reference';

const object = (meshId: string, versionId: string, transform = IDENTITY): StageObject =>
  ({ mesh_id: meshId, version_id: versionId, visible: true, opacity: 1, color: '#ffffff', wireframe: false, locked: false, transform, flap: null });
const operation = (type: string, changes: [string, string | null, string | null][], hand?: HandState[]): Operation =>
  ({ id: `${type}-${changes[0]?.[2]}`, type, label: type, at: '', params: {}, metrics: [], changes: changes.map(([mesh_id, before_version_id, after_version_id]) => ({ mesh_id, before_version_id, after_version_id })), ...(hand && { hand }) });
const step = (objects: StageObject[], operations: Operation[], adjusted?: HandMark[]): Pick<PlanStage, 'objects' | 'operations' | 'adjusted'> => ({ objects, operations, adjusted });

describe('where drilling began in a step', () => {
  it('is the surface the step shows when nothing has been drilled in it', () => {
    expect(drillReference(step([object('skull', 'v1')], []), 'skull')).toEqual({ versionId: 'v1', transform: IDENTITY, resumed: false });
    expect(drillReference(step([object('skull', 'v1')], []), 'brain')).toBeNull();
    // Drilled in the step before: this step shows what was left, and begins with it.
    expect(drillReference(step([object('skull', 'v3')], [operation('carve', [['tumor', 't1', 't2']])]), 'skull')).toMatchObject({ versionId: 'v3', resumed: false });
  });

  it('is the surface before the first of the drill operations that followed one another', () => {
    const drilled = [operation('carve', [['skull', 'v1', 'v2']]), operation('carve', [['tumor', 't1', 't2']]), operation('carve', [['skull', 'v2', 'v3'], ['tumor', 't2', 't3']])];
    expect(drillReference(step([object('skull', 'v3'), object('tumor', 't3')], drilled), 'skull')).toEqual({ versionId: 'v1', transform: IDENTITY, resumed: true });
    expect(drillReference(step([object('skull', 'v3'), object('tumor', 't3')], drilled), 'tumor')).toEqual({ versionId: 't1', transform: IDENTITY, resumed: true });
    // An operation on other structures in between does not begin anew.
    const between = [operation('carve', [['skull', 'v1', 'v2']]), operation('corridor', [['brain', 'b1', 'b2']]), operation('carve', [['skull', 'v2', 'v3']])];
    expect(drillReference(step([object('skull', 'v3')], between), 'skull')).toMatchObject({ versionId: 'v1', resumed: true });
  });

  it('begins anew after another operation on the structure', () => {
    const operations = [operation('carve', [['skull', 'v1', 'v2']]), operation('craniotomy', [['skull', 'v2', 'v3'], ['flap', null, 'f1']]), operation('carve', [['skull', 'v3', 'v4']])];
    expect(drillReference(step([object('skull', 'v4')], operations), 'skull')).toEqual({ versionId: 'v3', transform: IDENTITY, resumed: true });
    expect(drillReference(step([object('skull', 'v3')], operations.slice(0, 2)), 'skull')).toEqual({ versionId: 'v3', transform: IDENTITY, resumed: false });
    // A piece the step made itself and that was drilled afterwards
    const made = [operation('craniotomy', [['flap', null, 'f1']]), operation('carve', [['flap', 'f1', 'f2']])];
    expect(drillReference(step([object('flap', 'f2')], made), 'flap')).toMatchObject({ versionId: 'f1', resumed: true });
  });

  it('begins anew with what was set by hand', () => {
    const moved = translation([5, 0, 0]);
    const first = operation('carve', [['skull', 'v1', 'v2']]);
    // Moved since the drill stopped: the next strokes begin with the surface where it lies now.
    expect(drillReference(step([object('skull', 'v2', moved)], [first], [{ mesh_id: 'skull', moved: true }]), 'skull')).toEqual({ versionId: 'v2', transform: moved, resumed: false });
    // Another version chosen by hand, also one the drill had left earlier
    expect(drillReference(step([object('skull', 'v2')], [first, operation('carve', [['skull', 'v2', 'v3']])], [{ mesh_id: 'skull', version: true }]), 'skull')).toEqual({ versionId: 'v2', transform: IDENTITY, resumed: false });
    // Drilled after it had been moved: the series goes back to that operation, which worked on the moved bone.
    const operations = [first, operation('carve', [['skull', 'v2', 'v3']], [{ mesh_id: 'skull', transform: moved }]), operation('carve', [['skull', 'v3', 'v4']], [{ mesh_id: 'brain', transform: moved }])];
    expect(drillReference(step([object('skull', 'v4')], operations), 'skull')).toEqual({ versionId: 'v2', transform: moved, resumed: true });
    // Something set by hand for another structure does not matter.
    expect(drillReference(step([object('skull', 'v2')], [first], [{ mesh_id: 'brain', moved: true }]), 'skull')).toMatchObject({ versionId: 'v1', resumed: true });
  });
});

describe('surface that a removed part took along', () => {
  const bone = box([40, 40, 20], 4);
  const ball = (z: number, radius = 4) => ({ kind: 'capsule' as const, a: [0, 0, z] as [number, number, number], b: [0, 0, z] as [number, number, number], radius });
  const removedBy = async (tool: Parameters<typeof removeTools>[1][number], from = bone) => {
    const [part] = (await removeTools([from], [tool])).parts;
    if (typeof part === 'string') throw new Error(part);
    return part;
  };

  it('counts the faces on the surface, not the faces the tool made', async () => {
    const half = await removedBy(ball(10));
    expect(surfaceRemoved(half.removed, bone) / (Math.PI * 16)).toBeGreaterThan(0.98);
    expect(surfaceRemoved(half.removed, bone) / (Math.PI * 16)).toBeLessThan(1.02);
    // The whole surface of the part is far more: the disc and the half sphere.
    expect((await createGeometryEngine().measure(half.removed)).areaMm2 / (Math.PI * 16)).toBeGreaterThan(2.8);
    const inside = await removedBy(ball(0));
    expect(surfaceRemoved(inside.removed, bone)).toBe(0);
  });

  it('refers to the surface it is given: the pit of an earlier stroke is not surface of the bone as it was', async () => {
    const first = await removedBy(ball(10));
    const deeper = await removedBy(ball(8), first.mesh);
    expect(deeper.removedMm3).toBeGreaterThan(50);
    expect(surfaceRemoved(deeper.removed, bone)).toBeCloseTo(0, 2);
    // Against the surface that the first stroke left, the floor of its pit counts.
    expect(surfaceRemoved(deeper.removed, first.mesh)).toBeGreaterThan(40);
  });
});
