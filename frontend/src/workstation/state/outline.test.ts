import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Operation, PlanStage, Vec3 } from '@/lib/api/types';
import { createGeometryEngine } from '@/lib/geometry/engine';
import { enclosedVolume } from '@/lib/geometry/measure';
import { boundsOf, type MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { solidIntervals } from '@/lib/surgery/chart';
import { dist, normalize, scale } from '@/lib/vec';
import { session } from '../session';
import { useCase } from './case';
import { addStep, openBench, showStep } from './edit.fixtures';
import { runOperation, updateFollowing } from './operations';
import { applyOutline, drawOutline, lastIncision, lengthOf, moveControl, outlineDraft, placeShape, reflectLastIncision, refreshOutline, setDraft, type OutlineDraft } from './outline';
import { changeData, currentStage, planData } from './plan';
import { isOutdated, moveStage, removeStage } from './plan-data';
import { planFigures } from './plans';
import { detachMuscle, incise, type IncisionParams, type MuscleParams } from './surgery';
import { DEFAULTS, setOptions } from './tool-options';
import { setView, view } from './view';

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

it('after a cut the piece that it made is selected, and no other', async () => {
  await openBench({ scalp: shell(92, 86) });
  const draft = (directions: Vec3[]): OutlineDraft => ({ tool: 'incision', meshId: 'scalp', placed: null, controls: [], closing: null, closed: false, line: directions.map((n) => scale(n, 92)), normals: directions, burrHoles: [], free: [0, 0, 1] });
  const flaps = () => currentStage().objects.filter((o) => o.flap).map((o) => o.mesh_id);
  setOptions('incision', { action: 'flap', widthMm: 1.5 });
  setDraft(draft(normals));
  expect(await applyOutline()).toBe(true);
  const [first] = flaps();
  expect(view().selectedMesh).toBe(first);

  // Only cut open, on the other side of the head.
  setView({ selectedMesh: 'scalp' });
  setOptions('incision', { action: 'incise' });
  setDraft(draft(normals.map(([x, y, z]): Vec3 => [x, y, -z])));
  expect(await applyOutline()).toBe(true);
  expect(view().selectedMesh).toBe('scalp');
  await reflectLastIncision();
  expect(flaps()).toHaveLength(2);
  expect(view().selectedMesh).toBe(flaps()[1]);
});

describe('an incision that is made longer', () => {
  /** A straight line of the skin from `from` to `to`, in mm along it */
  const straight = (from: number, to: number): Pick<IncisionParams, 'line' | 'normals'> => {
    const along = Array.from({ length: 60 }, (_, i): Vec3 => { const angle = (from + ((to - from) * i) / 59) / 92; return [Math.sin(angle), 0, Math.cos(angle)]; });
    return { line: along.map((n) => scale(n, 92)), normals: along };
  };
  const cut = (from: number, to: number) => runOperation(incise, { ...INCISION, ...straight(from, to) }, 'Cutting');

  it('adds only what was still closed, and counts in full where it only crosses another one', async () => {
    await openBench({ scalp: shell(92, 86) });
    await cut(0, 60);
    await cut(0, 120);
    expect(incisionMm()! / 120).toBeCloseTo(1, 1);
    await openBench({ scalp: shell(92, 86) });
    await cut(-50, 50);
    await cut(-60, 60);
    expect(incisionMm()! / 120).toBeCloseTo(1, 1);
    const crossing = straight(-40, 40);
    const turned = ([x, , z]: Vec3): Vec3 => [0, x, z];
    await runOperation(incise, { ...INCISION, line: crossing.line.map(turned), normals: crossing.normals.map(turned) }, 'Cutting');
    expect(incisionMm()! / 200).toBeCloseTo(1, 1);
  }, 30_000);

  it('is cut to its end by the flap that was made along it, when its own step is deleted', async () => {
    await openBench({ scalp: shell(92, 86) });
    // Two thirds of the horseshoe in one step, the whole of it in the next, and the flap in a third one.
    await runOperation(incise, { ...INCISION, line: INCISION.line.slice(0, 40), normals: INCISION.normals.slice(0, 40) }, 'Cutting');
    addStep('Longer');
    await runOperation(incise, INCISION, 'Cutting');
    const longer = currentStage().id;
    addStep('Flap');
    await reflectLastIncision();
    const flap = currentStage();
    expect(value(flap.operations[0], 'incision_length')).toBeUndefined();
    expect(incisionMm()! / LENGTH).toBeCloseTo(1, 1);
    const before = flapOf(flap);
    changeData('Delete step', (data) => removeStage(data, longer));
    expect(await updateFollowing(planData().stages[0].id)).toMatchObject({ kept: [] });
    const after = planData().stages.at(-1)!;
    expect(value(after.operations[0], 'incision_length')! / (LENGTH / 3)).toBeCloseTo(1, 1);
    expect(incisionMm()! / LENGTH).toBeCloseTo(1, 1);
    // The rest of the line was cut as wide as the incision would have: as much skin is left, and as much is in the flap.
    expect(flapOf(after).flap / before.flap).toBeCloseTo(1, 3);
    expect(flapOf(after).skin / before.skin).toBeCloseTo(1, 4);
  }, 30_000);
});

describe('an incision that is meant to be opened', () => {
  const placed = async (change: Partial<typeof DEFAULTS.incision>) => {
    await openBench({ scalp: shell(92, 86) });
    setOptions('incision', { ...DEFAULTS.incision, ...change });
    placeShape('incision', 'scalp', [0, 0, 92], [0, 0, 1]);
  };
  const skin = (): MeshData => surface(currentStage().objects.find((o) => o.mesh_id === 'scalp')!.version_id);
  /** How far apart the edges are, straight across from the front of the head to its back. */
  const openedMm = (): number => {
    const open = (mm: number) => !solidIntervals(skin(), [0, 0, 0], [0, Math.sin(mm / 92), Math.cos(mm / 92)]).length;
    let [front, back] = [0, 0];
    while (front < 60 && open(front)) front += 0.1;
    while (back < 60 && open(-back)) back += 0.1;
    return 2 * 92 * Math.sin((front + back) / 2 / 92);
  };

  it('is cut and held open, also after one of its points was dragged, and no flap is made of it', async () => {
    // From side to side over the top of the head.
    await placed({ preset: 'linear', sizeMm: 80, rotationDeg: 90 });
    const [end] = outlineDraft()!.controls;
    moveControl(0, scale(normalize([end[0], end[1] + 4, end[2]]), 92));
    expect(outlineDraft()!.placed).toBeNull();
    expect(await applyOutline()).toBe(true);
    const [incision] = currentStage().operations;
    expect(incision).toMatchObject({ label: 'Incision', params: { flap: false, spreadMm: 30 } });
    expect(currentStage().objects).toHaveLength(1);
    expect(Math.abs(openedMm() - 30)).toBeLessThan(1);
    // Beside a straight line there is nothing to turn back.
    expect(lastIncision()).toBeNull();

    // Computed again, it is the same wound.
    const before = skin();
    expect(await updateFollowing(planData().stages[0].id)).toMatchObject({ kept: [] });
    expect(skin().positions).toEqual(before.positions);
  }, 30_000);

  it('says how wide it really is where its line bends both ways, and nothing where it is as wide as it was set', async () => {
    /** Straight across the middle, square to the line */
    const acrossMm = ({ params }: Operation): number => {
      const line = params.line as Vec3[];
      const [before, after] = [line[(line.length >> 1) - 1], line[(line.length >> 1) + 1]];
      const square = Math.atan2(after[0] - before[0], before[1] - after[1]);
      const open = (way: number, mm: number) => !solidIntervals(skin(), [0, 0, 0], [Math.cos(way) * Math.sin(mm / 92), Math.sin(way) * Math.sin(mm / 92), Math.cos(mm / 92)]).length;
      const edge = (way: number): Vec3 => { let mm = 0; while (mm < 90 && open(way, mm)) mm += 0.1; return scale([Math.cos(way) * Math.sin(mm / 92), Math.sin(way) * Math.sin(mm / 92), Math.cos(mm / 92)], 92); };
      return dist(edge(square), edge(square + Math.PI));
    };
    for (const [sizeMm, spreadMm] of [[60, 60], [100, 60], [60, 30]]) {
      await placed({ preset: 's-shape', sizeMm, spreadMm });
      expect(await applyOutline()).toBe(true);
      const [incision] = currentStage().operations;
      const told = value(incision, 'open_width')!;
      expect(told, `${sizeMm}, ${spreadMm}`).toBeLessThan(spreadMm * 0.9);
      expect(Math.abs(told - acrossMm(incision)), `${told} and ${acrossMm(incision)}`).toBeLessThan(1);
      expect(toast.info).toHaveBeenCalledWith(`Square to its line the wound is ${Math.round(told)} mm wide and not ${spreadMm} mm: the line runs at an angle to the way its edges are drawn apart.`);
    }
    // Held open by as much as it is long, a wound is nearly round: the shortest way through its middle is a slanting one.
    for (const [preset, sizeMm, spreadMm] of [['linear', 60, 60], ['linear', 40, 40], ['retrosigmoid', 40, 35], ['linear', 90, 40], ['curvilinear', 90, 40]] as const) {
      await placed({ preset, sizeMm, spreadMm });
      vi.mocked(toast.info).mockClear();
      expect(await applyOutline()).toBe(true);
      const [incision] = currentStage().operations;
      expect(acrossMm(incision), `${preset}, ${sizeMm}`).toBeGreaterThan(spreadMm - 1);
      expect(value(incision, 'open_width'), `${preset}, ${sizeMm}`).toBeUndefined();
      expect(toast.info).not.toHaveBeenCalledWith(expect.stringMatching(/ mm wide and not /));
    }
  }, 120_000);

  it('can be turned into a flap afterwards only if it goes around one, and is not held open', async () => {
    const offered: Record<string, boolean> = {};
    for (const [name, change] of Object.entries({
      straight: { preset: 'linear', sizeMm: 80, spreadMm: 0 }, curved: { preset: 'curvilinear', sizeMm: 90, spreadMm: 0 }, 'curved and held open': { preset: 'curvilinear', sizeMm: 90, spreadMm: 20 },
      'bent both ways': { preset: 's-shape', sizeMm: 90, spreadMm: 0 }, horseshoe: { preset: 'c-shape', sizeMm: 60, action: 'incise' },
    } as Record<string, Partial<typeof DEFAULTS.incision>>)) {
      await placed(change);
      expect(await applyOutline(), name).toBe(true);
      offered[name] = lastIncision() !== null;
    }
    expect(offered).toEqual({ straight: false, curved: true, 'curved and held open': false, 'bent both ways': false, horseshoe: true });
  }, 60_000);
});

describe('the superficial layer of the muscle', () => {
  const dissect = (at: 1 | -1, technique: MuscleParams['technique']): MuscleParams =>
    ({ meshId: 'muscle', hinge: [[-20, -20, 83 * at], [20, -20, 83 * at]], outward: [0, 0, at], free: [0, 1, 0], technique, layerMm: 2, angleDeg: 80, bendMm: 12 });
  const layer = () => currentStage().objects.at(-1)!.flap!;
  const plate = (at: 1 | -1) => box([60, 60, 6], 12, [0, 0, 80 * at]);

  it('turns with the scalp flap that lay over it, and lies against its inner side', async () => {
    await openBench({ scalp: shell(92, 86), muscle: plate(1) });
    await runOperation(incise, { ...INCISION, flap: true }, 'Cutting the flap');
    const scalp = currentStage().objects.at(-1)!;
    await runOperation(detachMuscle, dissect(1, 'interfascial'), 'Detaching the muscle');
    const { rest_version_id: own, ...pose } = layer();
    const { rest_version_id: other, ...turned } = scalp.flap!;
    expect(own).not.toBe(other);
    expect(pose).toEqual(turned);
    // The operation says how it was turned, and not how the settings would have turned it.
    const [operation] = currentStage().operations;
    expect(operation.params).toMatchObject({ angleDeg: 110, bendMm: turned.bend_radius_mm });
    expect(value(operation, 'muscle_base')).toBeUndefined();
    // It has left the muscle, like the scalp above it.
    const height = (versionId: string) => surface(versionId).positions.filter((_, i) => i % 3 === 2).reduce((a, b, _, all) => a + b / all.length, 0);
    expect(height(currentStage().objects.at(-1)!.version_id)).toBeGreaterThan(height(own) + 15);

    // The muscle itself has a base of its own.
    await runOperation(detachMuscle, dissect(1, 'submuscular'), 'Detaching the muscle');
    expect(layer()).toMatchObject({ hinge: [[-20, -20, 83], [20, -20, 83]], angle_deg: 80, bend_radius_mm: 12 });
  }, 30_000);

  it('turns about the line that was drawn where no scalp flap lay over it', async () => {
    await openBench({ scalp: shell(92, 86), muscle: plate(-1) });
    await runOperation(incise, { ...INCISION, flap: true }, 'Cutting the flap');
    await runOperation(detachMuscle, dissect(-1, 'interfascial'), 'Detaching the muscle');
    expect(layer()).toMatchObject({ hinge: [[-20, -20, -83], [20, -20, -83]], angle_deg: 80, bend_radius_mm: 12 });
    expect(value(currentStage().operations[0], 'muscle_base')).toBeCloseTo(40, 6);
  }, 30_000);

  it('goes with the flap that covered most of it, wherever its own base lies, and says which way it turned', async () => {
    const said = () => vi.mocked(toast.info).mock.calls.map(([title]) => title).filter((title) => title.startsWith('Fascia'));
    const open = async (): Promise<void> => {
      vi.mocked(toast.info).mockClear();
      // The muscle reaches 30 mm further down than the flap, whose base lies in y = -30.
      await openBench({ scalp: shell(92, 86), muscle: box([60, 90, 6], 12, [0, -15, 80]) });
      await runOperation(incise, { ...INCISION, flap: true }, 'Cutting the flap');
    };
    const at = (y: number, free: 1 | -1): MuscleParams => ({ ...dissect(1, 'subfascial'), hinge: [[-20, y, 83], [20, y, 83]], free: [0, free, 0] });
    // A line below the flap: nine tenths of the layer above it lay under the flap.
    await open();
    await runOperation(detachMuscle, at(-37, 1), 'Detaching the muscle');
    expect(layer().angle_deg).toBe(110);
    expect(said()).toEqual([expect.stringMatching(/ It turns with Scalp flap, which lay over most of it\.$/)]);
    // What lies below this line was under the flap only for a quarter.
    await open();
    await runOperation(detachMuscle, at(-20, -1), 'Detaching the muscle');
    expect(layer()).toMatchObject({ hinge: [[-20, -20, 83], [20, -20, 83]], angle_deg: 80, bend_radius_mm: 12 });
    expect(said()).toEqual([expect.stringMatching(/ No scalp flap lay over most of it, so it turns about the line\.$/)]);
  }, 30_000);
});

describe('a cross on the dura', () => {
  it('is as long as its arms together, without the way back to the middle', async () => {
    await openBench({ dura: shell(75, 74) });
    for (const sizeMm of [20, 30, 40, 60]) {
      setOptions('dura', { ...DEFAULTS.dura, shape: 'cruciate', sizeMm });
      placeShape('dura', 'dura', [0, 0, 75], [0, 0, 1]);
      expect(lengthOf(outlineDraft()!) / (2 * sizeMm), `${sizeMm}`).toBeCloseTo(1, 1);
    }
    setOptions('dura', { ...DEFAULTS.dura, shape: 'circle', sizeMm: 40 });
    placeShape('dura', 'dura', [0, 0, 75], [0, 0, 1]);
    expect(lengthOf(outlineDraft()!) / (Math.PI * 40)).toBeCloseTo(1, 1);
  });

  it('is placed only where all its arms lie on dura', async () => {
    const dura = (await createGeometryEngine().subtractTools(shell(75, 74), [{ kind: 'frustum', a: [0, 0, 85], b: [0, 0, 60], radiusA: 15, radiusB: 15 }])).mesh;
    await openBench({ dura });
    setOptions('dura', { ...DEFAULTS.dura, shape: 'cruciate', sizeMm: 40 });
    const place = (mm: number) => {
      const normal: Vec3 = [Math.sin(mm / 75), 0, Math.cos(mm / 75)];
      placeShape('dura', 'dura', scale(normal, 75), normal);
    };
    // One arm ends in the opening that is there.
    for (const mm of [20, 26, 32]) {
      place(mm);
      expect(outlineDraft()!.controls, `${mm} mm`).toEqual([]);
      expect(toast.info).toHaveBeenLastCalledWith('The shape does not fit there', expect.anything());
    }
    place(60);
    expect(outlineDraft()!.controls).toHaveLength(5);
    expect(await applyOutline()).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
  }, 30_000);

  it('takes the place of another shape only if it fits there, and is not cut in a size that the settings no longer say', async () => {
    const dura = (await createGeometryEngine().subtractTools(shell(75, 74), [{ kind: 'frustum', a: [0, 0, 85], b: [0, 0, 60], radiusA: 15, radiusB: 15 }])).mesh;
    await openBench({ dura });
    const normal: Vec3 = [Math.sin(26 / 75), 0, Math.cos(26 / 75)];
    const set = (change: Partial<typeof DEFAULTS.dura>) => { setOptions('dura', change); refreshOutline(); };
    const before = currentStage().objects[0].version_id;
    for (const [shape, sizeMm, next] of [['circle', 16, { shape: 'cruciate', sizeMm: 40 }], ['straight', 16, { shape: 'cruciate', sizeMm: 40 }], ['cruciate', 12, { sizeMm: 40 }]] as [typeof DEFAULTS.dura.shape, number, Partial<typeof DEFAULTS.dura>][]) {
      setDraft(null);
      setOptions('dura', { ...DEFAULTS.dura, shape, sizeMm, widthMm: 6 });
      placeShape('dura', 'dura', scale(normal, 75), normal);
      expect(outlineDraft()!.line.length, shape).toBeGreaterThan(1);
      set(next);
      expect(toast.info).toHaveBeenLastCalledWith('The shape does not fit there', expect.anything());
      expect(outlineDraft(), shape).toMatchObject({ controls: [], line: [] });
      expect(await applyOutline(), shape).toBe(false);
      expect(currentStage().objects[0].version_id).toBe(before);
      // Made smaller again, it is back at its place.
      set({ sizeMm: 12 });
      expect(outlineDraft()!.controls, shape).toHaveLength(5);
    }
    expect(await applyOutline()).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
  }, 30_000);
});

describe('a line cut into the muscle', () => {
  // On the side of the head, 6 mm thick: its outer face lies in x = 83.
  const open = async () => {
    await openBench({ scalp: shell(92, 86), muscle: box([6, 60, 60], 12, [80, 0, 0]) });
    setOptions('muscle', { ...DEFAULTS.muscle, action: 'cut' });
  };
  const draw = (...points: [number, number][]) => drawOutline('muscle', 'muscle', points.map(([y, z]) => [83, y, z]), false);
  const versionOf = (id: string) => currentStage().objects.find((o) => o.mesh_id === id)!.version_id;
  const muscleAt = (y: number, z: number): boolean => solidIntervals(surface(versionOf('muscle')), [100, y, z], [-1, 0, 0]).length > 0;

  it('opens the muscle alone, and is no incision of the skin', async () => {
    await open();
    const scalp = versionOf('scalp');
    setOptions('muscle', { spreadMm: 10 });
    draw([-15, 5], [0, 5], [15, 5]);
    expect(await applyOutline()).toBe(true);
    const step = currentStage();
    expect(step.kind).toBe('muscle_dissection');
    expect(step.operations).toMatchObject([{ type: 'muscle_incision', label: 'Muscle incision', params: { layers: ['muscle'], flap: false, spreadMm: 10 } }]);
    expect(value(step.operations[0], 'incision_length')).toBeCloseTo(30, 0);
    expect(versionOf('scalp')).toBe(scalp);
    expect(step.objects).toHaveLength(2);
    expect([muscleAt(0, 5), muscleAt(0, 9), muscleAt(0, 1)]).toEqual([false, false, false]);
    expect([muscleAt(0, 11), muscleAt(0, -1), muscleAt(20, 5)]).toEqual([true, true, true]);
    expect(incisionMm()).toBeUndefined();
    expect(lastIncision()).toBeNull();
    // Computed again, it is the same cut.
    const before = surface(versionOf('muscle'));
    expect(await updateFollowing(planData().stages[0].id)).toMatchObject({ kept: [] });
    expect(surface(versionOf('muscle')).positions).toEqual(before.positions);
  }, 30_000);

  it('can meet another one, as in a T', async () => {
    await open();
    draw([-15, 5], [15, 5]);
    expect(await applyOutline()).toBe(true);
    draw([0, 5], [0, -20]);
    expect(await applyOutline()).toBe(true);
    expect([muscleAt(-10, 5), muscleAt(10, 5), muscleAt(0, 5), muscleAt(0, -10)]).toEqual([false, false, false, false]);
    expect([muscleAt(-3, 0), muscleAt(3, 0), muscleAt(0, 9), muscleAt(0, -24)]).toEqual([true, true, true, true]);
  }, 30_000);

  it('leaves a cuff on the bone when the muscle is detached below it', async () => {
    await open();
    // As far as the pointer finds muscle. The edges lie at 30 mm, and the cut goes through them.
    draw([-28, 15], [0, 15], [27, 15]);
    expect(outlineDraft()!.line[0][1]).toBeLessThan(-30);
    expect(outlineDraft()!.line.at(-1)![1]).toBeGreaterThan(30);
    expect(await applyOutline()).toBe(true);
    setOptions('muscle', { action: 'detach' });
    draw([-25, -15], [25, -15]);
    expect(await applyOutline()).toBe(true);
    expect([muscleAt(0, 25), muscleAt(-28, 20), muscleAt(0, -20)]).toEqual([true, true, true]);
    expect([muscleAt(0, 10), muscleAt(0, -10)]).toEqual([false, false]);
    const flap = currentStage().objects.find((o) => o.flap)!;
    expect(boundsOf(surface(flap.flap!.rest_version_id)).max[2]).toBeLessThan(15);
    expect(enclosedVolume(surface(flap.flap!.rest_version_id))!).toBeGreaterThan(9000);
    // Computed again, the cuff stays as well.
    expect(await updateFollowing(planData().stages[0].id)).toMatchObject({ kept: [] });
    expect([muscleAt(0, 25), muscleAt(0, 10)]).toEqual([true, false]);
  }, 30_000);

  it('says so where a cut leaves no separate part, so that nothing stays on the bone', async () => {
    await open();
    draw([0, 20], [0, 0]);
    expect(await applyOutline()).toBe(true);
    await detach();
    expect(muscleAt(10, 25)).toBe(false);
    expect(toast.info).toHaveBeenCalledWith('Muscle was cut before, but that left no separate part above this line. Nothing stays on the bone as a cuff.');
  }, 30_000);

  const detach = async (): Promise<void> => {
    setOptions('muscle', { action: 'detach' });
    draw([-25, -15], [25, -15]);
    expect(await applyOutline()).toBe(true);
  };
  const flapTop = (): number => boundsOf(surface(currentStage().objects.find((o) => o.flap && o.mesh_id !== 'scalp')!.flap!.rest_version_id)).max[2];

  it('counts where the plan holds it, and not where it was when the muscle was detached first', async () => {
    await open();
    draw([-28, 5], [0, 5], [27, 5]);
    expect(await applyOutline()).toBe(true);
    const first = currentStage().id;
    addStep('Detach');
    await detach();
    const step = currentStage().id;
    expect(flapTop()).toBeLessThan(5);
    // The cut is made 12 mm higher instead, in a step of its own.
    changeData('Delete step', (data) => ({ ...removeStage(data, first), active_stage_id: data.stages[0].id }));
    setOptions('muscle', { action: 'cut' });
    draw([-28, 17], [0, 17], [27, 17]);
    expect(await applyOutline()).toBe(true);
    expect(await updateFollowing(planData().stages[0].id)).toMatchObject({ kept: [] });
    showStep(step);
    expect([muscleAt(0, 25), muscleAt(0, 10), muscleAt(0, 0)]).toEqual([true, false, false]);
    expect(flapTop()).toBeLessThan(17);
    expect(flapTop()).toBeGreaterThan(15);
    // Without any cut all of it is turned back.
    changeData('Delete step', (data) => removeStage(data, data.stages[1].id));
    expect(await updateFollowing(planData().stages[0].id)).toMatchObject({ kept: [] });
    showStep(step);
    expect(flapTop()).toBeCloseTo(30, 3);
  }, 30_000);

  it('leaves a cuff also when it was cut together with the skin, or is held open', async () => {
    // The line lies on the skin, 8 to 15 mm above the muscle.
    await openBench({ scalp: shell(98, 86), muscle: box([6, 60, 60], 12, [80, 0, 0]) });
    const line = Array.from({ length: 41 }, (_, i): Vec3 => { const [y, z] = [-40 + i * 2, 15]; return [Math.sqrt(98 ** 2 - y ** 2 - z ** 2), y, z]; });
    await runOperation(incise, { ...INCISION, line, normals: line.map((p) => normalize(p)), layers: ['scalp', 'muscle'] }, 'Cutting');
    await detach();
    expect(muscleAt(0, 25)).toBe(true);
    expect(flapTop()).toBeLessThan(15);
    const volumeOf = () => value(currentStage().operations.at(-1)!, 'reflected_volume')!;
    // What is left of the muscle is what lies below the base and the cuff: 6 x 60 mm, from the cut up to the edge at 30 mm.
    const cuff = 6 * 60 * (30 - (15 * 80) / Math.hypot(95.6, 15) - 0.7);
    const below = 6 * 60 * (30 - 15 + (3 * 0.59) / 0.807);
    expect(enclosedVolume(surface(versionOf('muscle')))! / (cuff + below)).toBeCloseTo(1, 1);
    expect(volumeOf()).toBeLessThan(9.3);
    expect(toast.info).not.toHaveBeenCalledWith(expect.stringContaining('no separate part'));
    const [whole, label] = [volumeOf(), currentStage().operations.at(-1)!.metrics[0].label];
    expect(label).toBe('Reflected volume');

    // Held open, the muscle beside the cut is pushed together: what is turned back is smaller, and that is said.
    await open();
    setOptions('muscle', { spreadMm: 12 });
    draw([-28, 15], [0, 15], [27, 15]);
    expect(await applyOutline()).toBe(true);
    await detach();
    expect(muscleAt(0, 27)).toBe(true);
    expect(volumeOf()).toBeLessThan(whole - 0.1);
    expect(currentStage().operations.at(-1)!.metrics[0].label).toBe('Reflected volume, pushed together beside the open cut');
    expect(toast.info).toHaveBeenCalledWith('A cut in Muscle is held open. The tissue beside it is pushed together, so the reflected volume is smaller than that of the muscle itself.');
  }, 30_000);
});
