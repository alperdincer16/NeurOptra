import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Operation, PlanStage, Vec3 } from '@/lib/api/types';
import { enclosedVolume } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { scale } from '@/lib/vec';
import { session } from '../session';
import { useCase } from './case';
import { openBench } from './edit.fixtures';
import { runOperation, updateFollowing } from './operations';
import { applyOutline, lastIncision, outlineDraft, reflectLastIncision, setDraft, type OutlineDraft } from './outline';
import { changeData, currentStage, planData } from './plan';
import { isOutdated, moveStage, removeStage } from './plan-data';
import { planFigures } from './plans';
import { incise, type IncisionParams } from './surgery';
import { setOptions } from './tool-options';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const shell = (outer: number, inner: number): MeshData => {
  const inside = icosphere(inner, 16);
  return mergeMeshes([icosphere(outer, 16), { positions: inside.positions, indices: inside.indices.map((_, i, all) => all[i - (i % 3) + [0, 2, 1][i % 3]]) }]);
};
/** A horseshoe of 40 mm on a head of 92 mm, open towards the back, where the base of the flap lies: 280 degrees of a circle. */
const normals = Array.from({ length: 60 }, (_, i): Vec3 => {
  const [turn, tilt] = [((-50 + (280 * i) / 59) * Math.PI) / 180, 40 / 92];
  return [Math.cos(turn) * Math.sin(tilt), Math.sin(turn) * Math.sin(tilt), Math.cos(tilt)];
});
const INCISION: IncisionParams = { line: normals.map((n) => scale(n, 92)), normals, layers: ['scalp'], closed: false, closing: null, widthMm: 1.5, flap: false, angleDeg: 110, bendMm: 14 };
const LENGTH = (280 / 360) * 2 * Math.PI * 92 * Math.sin(40 / 92);

const surface = (versionId: string): MeshData => session().meshes.exact(versionId)!;
const value = (operation: Operation, key: string): number | undefined => operation.metrics.find((m) => m.key === key)?.value;
/** The one flap of a step, as it was cut, and what the skin has left there, in mL. */
function flapOf(stage: PlanStage): { flap: number; skin: number } {
  const flap = stage.objects.find((o) => o.flap)!;
  return { flap: enclosedVolume(surface(flap.flap!.rest_version_id))! / 1000, skin: enclosedVolume(surface(stage.objects.find((o) => o.mesh_id === 'scalp')!.version_id))! / 1000 };
}
const incisionMm = (): number | undefined => planFigures(planData(), useCase.getState().meshes, () => null).incision;

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
  setOptions('incision', { angleDeg: 110, bendRadiusMm: 14 });
});

describe('a flap that is reflected along the last incision', () => {
  // Skin with an inner surface, and a head that is filled down to the skull and beyond.
  const heads: Record<string, Record<string, MeshData>> = { 'a layer of skin': { scalp: shell(92, 86) }, 'a filled head': { scalp: icosphere(92, 16), skull: shell(86, 80) } };

  for (const [name, parts] of Object.entries(heads)) {
    it(`keeps its cut when the step of the incision is deleted: ${name}`, async () => {
      await openBench(parts);
      await runOperation(incise, { ...INCISION, flap: true }, 'Cutting the flap');
      const once = { ...flapOf(currentStage()), area: value(currentStage().operations[0], 'flap_area')! };

      await openBench(parts);
      const start = currentStage().id;
      await runOperation(incise, INCISION, 'Cutting');
      const incision = currentStage();
      await reflectLastIncision();
      const reflected = currentStage();
      expect(planData().stages.map((s) => s.kind)).toEqual(['initial', 'scalp_incision', 'scalp_reflection']);
      expect(lastIncision()).toBeNull();
      // The incision made the cut, and says how long it is.
      expect(value(incision.operations[0], 'incision_length')).toBeCloseTo(LENGTH, 0);
      expect(value(reflected.operations[0], 'incision_length')).toBeUndefined();
      expect(incisionMm()).toBeCloseTo(LENGTH, 0);

      // The skin of the step still has the cut in it: its length is no smaller than before.
      changeData('Delete step', (data) => removeStage(data, incision.id));
      expect(planData().stages).toHaveLength(2);
      expect(isOutdated(planData(), planData().stages[1])).toBe(true);
      expect(incisionMm()).toBeCloseTo(LENGTH, 0);

      // Computed again on skin that nothing has opened, the flap is cut free along the line, as in one operation: this time, and every time after.
      expect(reflected.operations[0].params).toHaveProperty('cutBefore', true);
      for (let round = 0; round < 2; round++) {
        expect(await updateFollowing(start)).toMatchObject({ updated: [reflected.name], kept: [] });
        const [again] = planData().stages[1].operations;
        const { flap, skin } = flapOf(planData().stages[1]);
        expect(flap / once.flap).toBeCloseTo(1, 2);
        expect(skin / once.skin).toBeCloseTo(1, 4);
        expect(value(again, 'flap_area')! / once.area).toBeCloseTo(1, 2);
        expect(value(again, 'incision_length')).toBeCloseTo(LENGTH, 0);
        expect(JSON.parse(JSON.stringify(again.params))).not.toHaveProperty('cutBefore');
        expect(incisionMm()).toBeCloseTo(LENGTH, 0);
      }
      expect(toast.error).not.toHaveBeenCalled();
    }, 90_000);

    it(`is computed again with its incision when the steps change places: ${name}`, async () => {
      await openBench(parts);
      const start = currentStage().id;
      await runOperation(incise, INCISION, 'Cutting');
      const incision = currentStage();
      await reflectLastIncision();
      const reflected = currentStage();
      const before = flapOf(reflected);
      // Behind the flap, back in front of it, and behind it again, each time computed twice.
      for (const to of [2, 1, 2]) {
        changeData('Move step', (data) => moveStage(data, incision.id, to));
        for (let round = 0; round < 2; round++) {
          expect(await updateFollowing(start)).toMatchObject({ updated: to === 2 ? [reflected.name, incision.name] : [incision.name, reflected.name], kept: [], changed: [] });
          expect(toast.error).not.toHaveBeenCalled();
          const [, first, second] = planData().stages;
          expect(first.id).toBe(to === 2 ? reflected.id : incision.id);
          // The one that comes first makes the cut, and says how long it is.
          expect(value(first.operations[0], 'incision_length')).toBeCloseTo(LENGTH, 0);
          expect(value(second.operations[0], 'incision_length')).toBeUndefined();
          expect(incisionMm()).toBeCloseTo(LENGTH, 0);
          // Skin and flap are in the end what they were.
          expect(flapOf(second).flap / before.flap).toBeCloseTo(1, 2);
          expect(flapOf(second).skin / before.skin).toBeCloseTo(1, 4);
          expect(isOutdated(planData(), second)).toBe(false);
        }
        // An incision that found the line open has changed nothing, and there is nothing to reflect along it.
        const last = planData().stages[2];
        if (to === 2) expect(last.operations[0]).toMatchObject({ changes: [], metrics: [] });
        changeData('Go to step', (data) => ({ ...data, active_stage_id: last.id }));
        expect(lastIncision()).toBeNull();
      }

      // Without the step of the flap, which made the cut now, the step of the incision still shows skin with the cut in it.
      changeData('Delete step', (data) => removeStage(data, reflected.id));
      expect(incisionMm()).toBeCloseTo(LENGTH, 0);
      expect(await updateFollowing(start)).toMatchObject({ updated: [incision.name] });
      expect(incisionMm()).toBeCloseTo(LENGTH, 0);
      expect(planData().stages[1].operations[0].changes.map((c) => c.mesh_id)).toEqual(['scalp']);
      expect(lastIncision()).not.toBeNull();
    }, 180_000);
  }

  it('is not cut a second time by the same incision, and says so', async () => {
    await openBench(heads['a layer of skin']);
    const drawn: OutlineDraft = { tool: 'incision', meshId: 'scalp', placed: null, controls: INCISION.line, closing: null, closed: false, line: INCISION.line, normals, burrHoles: [], free: [0, 0, 1] };
    setOptions('incision', { action: 'incise', widthMm: INCISION.widthMm });
    setDraft(drawn);
    expect(await applyOutline()).toBe(true);
    expect(outlineDraft()).toBeNull();
    const cut = planData();
    setDraft(drawn);
    expect(await applyOutline()).toBe(false);
    expect(planData()).toBe(cut);
    expect(toast.info).toHaveBeenCalledExactlyOnceWith('Scalp is open along this line already and stays as it is.');
    expect(toast.error).not.toHaveBeenCalled();
    // The line is still there, to be put elsewhere.
    expect(outlineDraft()).toEqual(drawn);
    setDraft(null);
    // The first one can still be turned into a flap.
    await reflectLastIncision();
    expect(incisionMm()).toBeCloseTo(LENGTH, 0);

    // A line that goes on where the old one ends is cut.
    const longer = Array.from({ length: 66 }, (_, i): Vec3 => {
      const [turn, tilt] = [((-50 + (280 * i) / 59) * Math.PI) / 180, 40 / 92];
      return [Math.cos(turn) * Math.sin(tilt), Math.sin(turn) * Math.sin(tilt), Math.cos(tilt)];
    });
    await openBench(heads['a layer of skin']);
    await runOperation(incise, INCISION, 'Cutting');
    const skin = () => enclosedVolume(surface(currentStage().objects[0].version_id))!;
    const before = skin();
    await runOperation(incise, { ...INCISION, line: longer.map((n) => scale(n, 92)), normals: longer }, 'Cutting');
    expect(before - skin()).toBeGreaterThan(0.8 * ((6 * LENGTH) / 59) * 1.5 * 6);
  }, 60_000);

  it('leaves the cut to the incision for as long as the plan holds it, however often the steps are computed again', async () => {
    await openBench(heads['a layer of skin']);
    const start = currentStage().id;
    await runOperation(incise, INCISION, 'Cutting');
    await reflectLastIncision();
    const before = flapOf(currentStage());
    for (let round = 0; round < 2; round++) {
      expect(await updateFollowing(start)).toMatchObject({ kept: [] });
      const [, incision, reflected] = planData().stages;
      expect(value(incision.operations[0], 'incision_length')).toBeCloseTo(LENGTH, 0);
      expect(value(reflected.operations[0], 'incision_length')).toBeUndefined();
      expect(incisionMm()).toBeCloseTo(LENGTH, 0);
      expect(flapOf(reflected).flap).toBeCloseTo(before.flap, 2);
      expect(flapOf(reflected).skin).toBeCloseTo(before.skin, 2);
    }
  });
});
