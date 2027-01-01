import { createElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { MeshVersion, Vec3 } from '@/lib/api/types';
import type { ToolSolid } from '@/lib/geometry/contract';
import type { MeshData } from '@/lib/geometry/mesh';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { carve, rest } from '../state/carving';
import { findMesh } from '../state/case';
import { openBench, shownIn, showStep, structure } from '../state/edit.fixtures';
import { pending } from '../state/operations';
import { currentStage, planData, usePlan } from '../state/plan';
import { AnatomyPanel } from './anatomy';
import { MeshProperties } from './mesh-properties';
import { markupOf } from './panel.fixtures';

// A workstation without a browser: see state/edit.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});
vi.mock('../hooks', async (original) => {
  const { session } = await import('../session');
  return { ...(await original<typeof import('../hooks')>()), useMeshes: () => session().meshes, useImages: () => ({ state: () => null, peek: () => null, error: () => null }) };
});
// The elements are kept as they are made, to press them.
type Made = ReactElement<Record<string, unknown>>;
const stand = vi.hoisted(() => ({ made: [] as unknown[] }));
vi.mock('react/jsx-dev-runtime', async (original) => {
  const real = await original<{ jsxDEV: (...given: unknown[]) => unknown }>();
  return { ...real, jsxDEV: (...given: unknown[]) => {
    const element = real.jsxDEV(...given);
    stand.made.push(element);
    return element;
  } };
});

/** Opens a case with these structures, as the server describes them. */
const open = (parts: Record<string, MeshData>) =>
  openBench(parts, Object.keys(parts).map((id) => {
    const version = { id: `${id}-v1`, kind: 'original', number: 1, triangle_count: 0, area_cm2: 12, volume_ml: 4, quality: {} } as MeshVersion;
    return structure(id, { original_version: version, current_version: version });
  }));
/** Presses the lock of a structure: the one in the list on the left, or the one beside the name on the right */
function press(where: 'list' | 'properties', meshId: string): void {
  stand.made.length = 0;
  const mesh = findMesh(meshId)!;
  markupOf(where === 'list' ? createElement(AnatomyPanel) : createElement(MeshProperties, { mesh, object: shownIn(currentStage().id, meshId)! }));
  const label = where === 'list' ? new RegExp(`^(Lock|Unlock) ${mesh.name}$`) : /^(Lock|Unlock)$/;
  const [button] = (stand.made as Made[]).filter(({ type, props }) => type === 'button' && label.test(String(props['aria-label'])));
  (button.props.onClick as (event: unknown) => void)({ stopPropagation: () => undefined });
}
const ball = (center: Vec3, radius: number): ToolSolid => ({ kind: 'capsule', a: center, b: center, radius });
const drill = (meshIds: string[], at: Vec3): void => {
  carve(meshIds, ball(at, 4), 'Drill', 'skull_base_drilling');
  rest();
};
const settled = () => vi.waitFor(() => expect(pending.current).toBeNull(), { timeout: 10_000 });
/** The steps: the operations in each of them, and what it has locked */
const steps = () => planData().stages.map((stage) => [stage.operations.length, stage.objects.filter((o) => o.locked).map((o) => o.mesh_id)]);

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});

describe.each(['list', 'properties'] as const)('the lock in the %s', (where) => {
  it('locks and unlocks a structure at once', async () => {
    await open({ skull: box([40, 40, 20], 4) });
    press(where, 'skull');
    expect(steps()).toEqual([[0, ['skull']]]);
    press(where, 'skull');
    expect(steps()).toEqual([[0, []]]);
    expect(usePlan.getState().past.map((entry) => entry.label)).toEqual(['Lock', 'Unlock']);
  });

  it('comes after the strokes that were made before it, also before they are stored', async () => {
    await open({ skull: box([40, 40, 20], 4) });
    drill(['skull'], [0, 0, 10]);
    press(where, 'skull');
    await settled();
    expect(steps()).toEqual([[0, []], [1, ['skull']]]);
    // In the step that is there already, and while the strokes before are being stored.
    press(where, 'skull');
    drill(['skull'], [10, 0, 10]);
    const stored = pending.current!.finish();
    drill(['skull'], [-10, 0, 10]);
    press(where, 'skull');
    press(where, 'skull');
    await stored;
    await settled();
    expect(steps()).toEqual([[0, []], [3, ['skull']]]);
    expect(usePlan.getState().past.map((entry) => entry.label)).toEqual(['Drill', 'Lock', 'Unlock', 'Drill', 'Drill', 'Lock']);
    expect(toast.error).not.toHaveBeenCalled();
    // What begins now is refused.
    drill(['skull'], [0, 10, 10]);
    await pending.current?.finish();
    expect(steps()).toEqual([[0, []], [3, ['skull']]]);
  });

  it('leaves no entry for a structure that the strokes before it have taken out of the step', async () => {
    await open({ tumor: icosphere(5, 4), skull: box([40, 40, 20], 4, [0, 0, -40]) });
    carve(['tumor'], ball([0, 0, 0], 12), 'Aspirate tumor', 'resection');
    rest();
    press(where, 'tumor');
    await settled();
    expect(steps()).toEqual([[0, []], [1, []]]);
    expect(shownIn(currentStage().id, 'tumor')).toBeUndefined();
    expect(usePlan.getState().past.map((entry) => entry.label)).toEqual(['Aspirate tumor']);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('keeps the strokes on everything that was drilled at once', async () => {
    await open({ skull: box([40, 40, 20], 4), vertebra: box([40, 40, 20], 4) });
    drill(['skull', 'vertebra'], [0, 0, 10]);
    press(where, 'vertebra');
    await settled();
    expect(steps()).toEqual([[0, []], [1, ['vertebra']]]);
    expect(currentStage().operations[0].changes.map((change) => change.mesh_id).sort()).toEqual(['skull', 'vertebra']);
  });

  it('keeps the strokes that also open the brain around a tumor when the brain is locked', async () => {
    await open({ tumor: icosphere(10, 8), brain: icosphere(30, 8) });
    carve(['tumor'], ball([0, 0, 9], 4), 'Aspirate tumor', 'resection');
    rest();
    const stored = pending.current!.finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    press(where, 'brain');
    await stored;
    await settled();
    expect(steps()).toEqual([[0, []], [1, ['brain']]]);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

it('the lock stays with the step in which it was pressed when another one is chosen meanwhile', async () => {
  await open({ skull: box([40, 40, 20], 4) });
  drill(['skull'], [0, 0, 10]);
  await pending.current!.finish();
  const [first] = planData().stages;
  drill(['skull'], [10, 0, 10]);
  press('list', 'skull');
  showStep(first.id);
  await settled();
  expect(steps()).toEqual([[0, []], [2, ['skull']]]);
  expect(currentStage().id).toBe(first.id);
});
