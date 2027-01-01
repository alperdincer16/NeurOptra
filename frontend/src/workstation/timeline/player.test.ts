import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Case, Plan, PlanStage, StageObject, Vec3 } from '@/lib/api/types';
import { dist, IDENTITY, multiply, rotationAbout, transformPoint, translation } from '@/lib/vec';
import { useCase } from '../state/case';
import { changeStage, currentStage, openPlan, usePlan } from '../state/plan';
import { initialPlanData, insertStage } from '../state/plan-data';
import { startAutosave } from '../state/sync';
import { scaling } from '../tools/gizmo';
import { blendStages, player, usePlayer } from './player';

/** What is sent to the server while steps are looked at */
const stored = vi.hoisted(() => [] as { id: string; revision: number }[]);
vi.mock('@/lib/api/client', async (original) => ({
  ...(await original<typeof import('@/lib/api/client')>()),
  api: {
    plans: {
      async save(id: string, body: { revision: number }) {
        stored.push({ id, revision: body.revision });
        return { id, case_id: 'case', name: 'Plan 1', revision: body.revision + 1, is_preferred: false, description: null, approach: null, updated_at: '', data: null };
      },
    },
  },
}));
/** The surfaces in memory, for the tests that need some */
const surfaces = vi.hoisted(() => ({ current: null as null | Record<string, unknown> }));
vi.mock('../session', () => ({ hasSession: () => surfaces.current !== null, session: () => ({ meshes: { rename: () => undefined, ...surfaces.current } }) }));

describe('going through the steps', () => {
  let stop: () => void = () => undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    vi.stubGlobal('window', { location: { href: 'https://neuroptra.test/cases/case/workstation' }, history: { replaceState: () => undefined }, addEventListener: () => undefined, removeEventListener: () => undefined });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined });
    stored.length = 0;
    useCase.setState({ status: 'ready', case: { id: 'case' } as Case, readOnly: false, meshes: [], plans: [] });
    const first = initialPlanData([]);
    const data = insertStage(first, first.stages[0].id, 'Craniotomy', 'craniotomy');
    openPlan({ id: 'plan', case_id: 'case', name: 'Plan 1', description: null, approach: null, revision: 4, is_preferred: false, updated_at: '', data } as Plan, []);
    stop = startAutosave();
  });
  afterEach(() => {
    stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('stores nothing: looking at a step is not a change of the plan', async () => {
    const [first, second] = usePlan.getState().document.data.stages;
    expect(currentStage().id).toBe(second.id);
    player.show(first.id);
    expect(currentStage().id).toBe(first.id);
    expect(usePlan.getState().status).toBe('saved');
    player.show(second.id);
    // Well past the moment at which changes are saved by themselves
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stored).toEqual([]);
    expect(usePlan.getState()).toMatchObject({ status: 'saved', meta: { revision: 4 } });
    expect(currentStage().id).toBe(second.id);
  });

  it('leaves a change that is not saved yet to be saved', async () => {
    const [first] = usePlan.getState().document.data.stages;
    changeStage('Edit notes', (stage) => ({ ...stage, notes: 'Mine' }));
    player.show(first.id);
    expect(usePlan.getState().status).toBe('dirty');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stored).toEqual([{ id: 'plan', revision: 4 }]);
    expect(usePlan.getState()).toMatchObject({ status: 'saved', meta: { revision: 5 } });
  });
});

describe('the way from one step to the next', () => {
  const flap = (more: Partial<StageObject> = {}): StageObject =>
    ({ mesh_id: 'flap', version_id: 'flap-1', visible: true, opacity: 1, color: '#e8d9b5', wireframe: false, locked: false, transform: IDENTITY, flap: null, material: 'bone', ...more });
  const step = (object: StageObject) => ({ objects: [object], camera: null }) as unknown as PlanStage;
  const between = (a: StageObject, b: StageObject, t: number): StageObject => blendStages(step(a), step(b), t, null).objects[0];
  const UP: Vec3 = [0, 0, 1];
  /** Middle of the structure, away from the origin of the case like any real one */
  const MIDDLE: Vec3 = [60, -20, 30];
  const EDGE: Vec3 = [100, 20, 30];
  const angleOf = (transform: number[]): number => (Math.acos(Math.min(1, Math.max(-1, (transform[0] + transform[5] + transform[10] - 1) / 2))) * 180) / Math.PI;
  const volumeOf = (transform: number[]): number => new THREE.Matrix4().fromArray(transform).determinant();
  const awayFrom = (a: number[], b: number[]): number => Math.max(...[MIDDLE, EDGE].map((p) => dist(transformPoint(a, p), transformPoint(b, p))));

  beforeEach(() => {
    surfaces.current = { peek: () => ({ gpu: { sphere: { center: MIDDLE, radius: 40 } } }) };
  });
  afterEach(() => {
    surfaces.current = null;
  });

  it('turns a structure where it lies, without shrinking it', () => {
    for (const degrees of [45, 90, 120, 180]) {
      const turned = flap({ transform: rotationAbout(MIDDLE, UP, (degrees * Math.PI) / 180) });
      for (const t of [0.25, 0.5, 0.75]) {
        const { transform } = between(flap(), turned, t);
        expect(volumeOf(transform), `${degrees}° at ${t}`).toBeCloseTo(1, 6);
        expect(angleOf(transform)).toBeCloseTo(degrees * t, 4);
        expect(dist(transformPoint(transform, MIDDLE), MIDDLE)).toBeLessThan(1e-6);
      }
    }
  });

  it('moves it in a straight line, and lets it grow evenly', () => {
    const start = flap({ transform: translation([10, 0, 0]) });
    const aside = flap({ transform: multiply(translation([10, 40, 0]), rotationAbout(MIDDLE, UP, Math.PI)) });
    const { transform } = between(start, aside, 0.25);
    expect(dist(transformPoint(transform, MIDDLE), [70, -10, 30])).toBeLessThan(1e-6);
    const doubled = flap({ transform: scaling({ pivot: MIDDLE, axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }, null, 2) });
    expect(volumeOf(between(flap(), doubled, 0.5).transform)).toBeCloseTo(1.5 ** 3, 6);
  });

  it('rests exactly where a step has it, also when it was turned and then stretched along one axis', () => {
    // The two together shear the structure, and a shear is neither a turn nor a size.
    const sheared = flap({ transform: multiply(scaling({ pivot: MIDDLE, axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] }, 0, 1.4), rotationAbout(MIDDLE, UP, Math.PI / 6)) });
    const other = flap({ transform: rotationAbout(MIDDLE, [1, 0, 0], 1) });
    for (const [a, b] of [[sheared, other], [other, sheared]]) {
      expect(awayFrom(between(a, b, 0).transform, a.transform)).toBeLessThan(1e-6);
      expect(awayFrom(between(a, b, 1).transform, b.transform)).toBeLessThan(1e-6);
      // No jump on arrival
      expect(awayFrom(between(a, b, 0.001).transform, a.transform)).toBeLessThan(0.2);
      expect(awayFrom(between(a, b, 0.999).transform, b.transform)).toBeLessThan(0.2);
    }
    expect(between(sheared, { ...sheared, opacity: 0.5 }, 0.5)).toMatchObject({ transform: sheared.transform, opacity: 0.75 });
  });

  it('keeps the look of a step until half way, and that of the only step that shows the structure', () => {
    const red = { color: '#c0392b', wireframe: false, material: 'bone' } as const;
    const green = { color: '#2fa36b', wireframe: true, material: 'tissue' } as const;
    for (const t of [0, 0.3, 0.49]) expect(between(flap(red), flap(green), t), `at ${t}`).toMatchObject(red);
    for (const t of [0.51, 0.7, 1]) expect(between(flap(red), flap(green), t), `at ${t}`).toMatchObject(green);
    for (const t of [0.1, 0.9]) {
      expect(between(flap(red), flap({ ...green, visible: false }), t)).toMatchObject({ ...red, visible: true });
      expect(between(flap({ ...red, visible: false }), flap(green), t)).toMatchObject({ ...green, visible: true });
    }
  });
});

describe('a structure that only one of two steps shows', () => {
  it('stays where that step has it, for nobody has seen where the other one keeps it', () => {
    surfaces.current = { peek: () => null };
    const tumor = (more: Partial<StageObject>): StageObject => ({ mesh_id: 'tumor', version_id: 'tumor-1', visible: true, opacity: 1, color: '#c0392b', wireframe: false, locked: false, transform: IDENTITY, flap: null, ...more });
    const step = (object: StageObject) => ({ objects: [object], camera: null }) as unknown as PlanStage;
    const aside = translation([40, 0, 0]);
    for (const t of [0.1, 0.5, 0.9]) {
      expect(blendStages(step(tumor({})), step(tumor({ visible: false, transform: aside })), t, null).objects[0]).toMatchObject({ transform: IDENTITY, opacity: 1 - t });
      expect(blendStages(step(tumor({ visible: false })), step(tumor({ transform: aside })), t, null).objects[0]).toMatchObject({ transform: aside, opacity: t });
    }
    surfaces.current = null;
  });
});

describe('playing', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    const first = initialPlanData([]);
    openPlan({ id: 'plan', case_id: 'case', name: 'Plan 1', revision: 4, data: insertStage(first, first.stages[0].id, 'Craniotomy', 'craniotomy') } as Plan, []);
  });
  afterEach(() => {
    player.cancel();
    surfaces.current = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts after 20 seconds at the latest, however many surfaces are still to come', async () => {
    const skull = (version_id: string): StageObject => ({ mesh_id: 'skull', version_id, visible: true, opacity: 1, color: '#ffffff', wireframe: false, locked: false, transform: IDENTITY, flap: null });
    changeStage('Fill', (stage) => ({ ...stage, objects: ['a', 'b', 'c', 'd', 'e'].map(skull) }));
    // One surface every 15 seconds
    const arrived = new Set<string>();
    let line = Promise.resolve();
    surfaces.current = {
      peek: () => null, error: () => null, exact: (id: string) => arrived.has(id),
      load: ({ id }: { id: string }) => (line = line.then(() => new Promise<void>((resolve) => setTimeout(() => (arrived.add(id), resolve()), 15_000)))),
    };
    void player.toggle();
    await vi.advanceTimersByTimeAsync(19_000);
    expect(usePlayer.getState().playing).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(usePlayer.getState().playing).toBe(true);
  });

  it('does not start in another case that was opened while the surfaces were on their way', async () => {
    changeStage('Fill', (stage) => ({ ...stage, objects: [{ mesh_id: 'skull', version_id: 'skull-v1', visible: true, opacity: 1, color: '#ffffff', wireframe: false, locked: false, transform: IDENTITY, flap: null }] }));
    surfaces.current = { peek: () => null, error: () => null, exact: () => false, load: () => new Promise(() => undefined) };
    useCase.setState({ case: { id: 'case' } as Case });
    void player.toggle();
    useCase.setState({ case: { id: 'other' } as Case });
    await vi.advanceTimersByTimeAsync(21_000);
    expect(usePlayer.getState().playing).toBe(false);
  });
});
