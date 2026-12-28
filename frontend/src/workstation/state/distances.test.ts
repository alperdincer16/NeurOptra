import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeshData } from '@/lib/geometry/mesh';
import { icosphere, translated, tube } from '@/lib/geometry/testing/shapes';
import { translation } from '@/lib/vec';
import { fiber, markCritical, openBench, resetBench, serveSurface, showAs, streamlines } from './analysis.fixtures';
import { distanceMeaning, distanceSetup, distanceText, distanceTone, fiberText, groupDistances, isKept, keepDistance, keptAs, measureDistances, useDistances, type StepDistance, type StepDistances } from './distances';
import { currentStage, planData } from './plan';
import { view } from './view';

// A workstation without a browser: see analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

beforeEach(resetBench);

/** Measures the distances of the step that is shown and waits for them. */
async function measured(again = false): Promise<StepDistances> {
  measureDistances(distanceSetup(planData(), currentStage()), again);
  await vi.waitFor(() => {
    if (useDistances.getState().result?.status !== 'ready') throw new Error('still running');
  }, { timeout: 20_000, interval: 5 });
  return useDistances.getState().result!;
}
const rowTo = (result: StepDistances, id: string, from = 'tumor'): StepDistance | undefined => result.rows.find((row) => row.to.id === id && row.from.meshId === from);

/** A tumor of 20 mm around the origin */
const TUMOR = icosphere(10, 4);
/** A vessel of 2 mm along z whose axis passes the origin at this distance */
const vessel = (distance: number): MeshData => translated(tube(1, 40, 24, 8, true), [distance, 0, -20]);

describe('distance from a tumor to a critical structure', () => {
  it('is the gap between the two surfaces, pointed out below 5 mm', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(14) });
    const result = await measured();
    expect(result.unchecked).toEqual([]);
    const row = rowTo(result, 'arteries')!;
    expect(row.relation).toBe('apart');
    // 14 mm from the middle, minus 10 mm of tumor and 1 mm of vessel
    expect(row.distanceMm).toBeGreaterThan(2.8);
    expect(row.distanceMm).toBeLessThan(3.2);
    expect(Number(distanceText(row))).toBeCloseTo(3, 0);
    expect(distanceTone(row)).toBe('warn');
    expect(Math.hypot(...row.onFrom)).toBeCloseTo(10, 0);
    expect(row.onTo[0]).toBeCloseTo(13, 0);
    // Both surfaces are the reconstructions
    expect(row.basis).toBe('original');
    expect(row.from).toEqual({ meshId: 'tumor', versionId: 'tumor-v1', name: 'Tumor', kind: 'tumor', simulated: false });
  });

  it('reads as touching where the surfaces cross, never as a distance', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(3) });
    const row = rowTo(await measured(), 'arteries')!;
    expect(row).toMatchObject({ relation: 'touching', distanceMm: 0 });
    expect(distanceText(row)).toBe('touches');
    expect(distanceMeaning(row)).toBe('Tumor and Arteries touch or cross.');
    expect(distanceTone(row)).toBe('danger');
  });

  it('says that a structure lies inside the tumor instead of giving the gap between the surfaces', async () => {
    // A vessel of 4 mm wholly inside: its surface stays 5 mm away from the surface of the tumor
    await openBench({ tumor: TUMOR, arteries: icosphere(2, 3, [3, 0, 0]) });
    const row = rowTo(await measured(), 'arteries')!;
    expect(row.relation).toBe('inside');
    expect(distanceText(row)).toBe('inside');
    expect(distanceMeaning(row)).toBe('Arteries, or a part of it, lies inside Tumor.');
    expect(distanceTone(row)).toBe('danger');
    expect(keptAs(row)).toBeNull();
  });

  it('says that the tumor lies inside a structure', async () => {
    await openBench({ tumor: TUMOR, brainstem: icosphere(30, 3) });
    const row = rowTo(await measured(), 'brainstem')!;
    expect(row.relation).toBe('around');
    expect(distanceText(row)).toBe('tumor inside');
    expect(distanceMeaning(row)).toBe('Tumor lies inside Brainstem.');
    expect(distanceTone(row)).toBe('danger');
    expect(keptAs(row)).toBeNull();
  });

  it('writes a distance of less than a tenth of a millimeter as that, not as zero', () => {
    const row = { relation: 'apart', distanceMm: 0.02, from: { meshId: 'tumor', versionId: 'tumor-v1', name: 'Tumor', kind: 'tumor', simulated: false }, to: { id: 'arteries', versionId: 'arteries-v1', name: 'Arteries', color: '#fff', kind: 'mesh' } } as const;
    expect(distanceText(row)).toBe('< 0.1');
    expect(distanceTone(row)).toBe('warn');
    expect(distanceTone({ relation: 'apart', distanceMm: 5.2 })).toBe('ok');
  });
});

describe('what is measured in a step', () => {
  it('measures to critical structures only, and to hidden ones too, loading their surface when it is not in memory', async () => {
    const meshes = await openBench({ tumor: TUMOR, brain: icosphere(60, 3), arteries: vessel(14) }, { notLoaded: ['arteries'], hidden: ['arteries'] });
    expect(meshes.exact('arteries-v1')).toBeNull();
    const result = await measured();
    expect(result.rows.map((row) => row.to.id)).toEqual(['arteries']);
    expect(rowTo(result, 'arteries')!.distanceMm).toBeGreaterThan(2.8);
  });

  it('measures from the cavity and from what is left of the tumor, as the step shows them', async () => {
    const parts = { tumor: TUMOR, cavity: icosphere(6, 3, [2, 0, 0]), rest: icosphere(1, 2, [0, 9, 0]), gone: icosphere(1, 2, [0, -9, 0]), arteries: vessel(14) };
    const made = { origin: 'simulation', parent_mesh_id: 'tumor' } as const;
    await openBench(parts, { hidden: ['gone', 'cavity'], meshes: { cavity: made, rest: { ...made, structure: 'tumor' }, gone: { ...made, structure: 'tumor' } } });
    const setup = distanceSetup(planData(), currentStage());
    // A part that was taken out and hidden no longer counts; a hidden cavity is still a cavity
    expect(setup.sources.map((s) => [s.object.mesh_id, s.kind, s.simulated])).toEqual([['tumor', 'tumor', false], ['cavity', 'cavity', true], ['rest', 'tumor', true]]);
    expect(setup.targets.map((o) => o.mesh_id)).toEqual(['arteries']);
    const result = await measured();
    expect(groupDistances(result.rows).map((group) => group.from.name)).toEqual(['Tumor', 'Cavity', 'Rest']);
    // 14 mm from the origin is 12 mm from the middle of the cavity of 6 mm
    expect(rowTo(result, 'arteries', 'cavity')!.distanceMm).toBeGreaterThan(4.8);
    expect(rowTo(result, 'arteries', 'cavity')!.distanceMm).toBeLessThan(5.2);
    expect(rowTo(result, 'arteries', 'cavity')!.basis).toBe('simulated');
    expect(rowTo(result, 'arteries', 'rest')!.basis).toBe('simulated');
    expect(rowTo(result, 'arteries', 'tumor')!.basis).toBe('original');
  });

  it('follows a structure that a step has moved, and calls the distance simulated then', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(14) });
    const before = distanceSetup(planData(), currentStage());
    showAs('arteries', { transform: translation([2, 0, 0]) });
    const after = distanceSetup(planData(), currentStage());
    expect(after.key).not.toBe(before.key);
    const row = rowTo(await measured(), 'arteries')!;
    expect(row.distanceMm).toBeGreaterThan(4.8);
    expect(row.distanceMm).toBeLessThan(5.2);
    expect(row.basis).toBe('simulated');
  });

  it('has nothing to measure without a critical structure or a tract', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(14) });
    markCritical([]);
    const setup = distanceSetup(planData(), currentStage());
    expect(setup.targets).toEqual([]);
    expect(setup.tracts).toEqual([]);
    expect((await measured()).rows).toEqual([]);
  });

  it('names what it could not measure, and measures it when asked again', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(14), ventricles: icosphere(3, 3, [0, 30, 0]) }, { gone: ['arteries'] });
    const first = await measured();
    expect(first.unchecked).toEqual([{ name: 'Arteries', reason: 'The surface is not available.' }]);
    expect(first.rows.map((row) => row.to.id)).toEqual(['ventricles']);
    serveSurface('arteries-v1', vessel(14));
    const second = await measured(true);
    expect(second.unchecked).toEqual([]);
    expect(second.rows.map((row) => row.to.id).sort()).toEqual(['arteries', 'ventricles']);
  });

  it('lists the closest first, and what touches or lies inside before any distance', async () => {
    await openBench({ tumor: TUMOR, brainstem: icosphere(5, 3, [0, 40, 0]), arteries: vessel(14), veins: vessel(-3), ventricles: icosphere(2, 3, [0, 3, 0]) });
    const [group] = groupDistances((await measured()).rows);
    expect(group.rows.map((row) => [row.to.name, row.relation])).toEqual([['Veins', 'touching'], ['Ventricles', 'inside'], ['Arteries', 'apart'], ['Brainstem', 'apart']]);
    expect(group.rows[3].distanceMm).toBeGreaterThan(24.8);
    expect(distanceTone(group.rows[3])).toBe('ok');
  });
});

describe('distance from a tumor to the fibers of a tract', () => {
  /** Twenty straight fibers that pass the origin at 15.2 mm and more */
  const passing = Array.from({ length: 20 }, (_, i) => fiber((15.2 + 0.5 * i) * Math.cos(0.3 * i), (15.2 + 0.5 * i) * Math.sin(0.3 * i)));

  it('is the smallest gap between the surface and the fibers, with the fibers that come close', async () => {
    await openBench({ tumor: TUMOR }, { tracts: { cst: { lines: streamlines(passing), inFile: 150_000 } } });
    const row = rowTo(await measured(), 'cst')!;
    expect(row.relation).toBe('apart');
    expect(row.distanceMm).toBeGreaterThan(5.1);
    expect(row.distanceMm).toBeLessThan(5.3);
    // None passes through, none within 5 mm; the file holds more fibers than were sent
    expect(row.fibers).toEqual({ through: 0, within: 0, total: 20, inFile: 150_000 });
    expect(fiberText(row.fibers!)).toBe('20 fibers, none within 5 mm');
    expect(distanceTone(row)).toBe('ok');
    expect(row.to).toMatchObject({ kind: 'tract', versionId: null });
  });

  it('counts a fiber that passes through the tumor between two stored points far outside', async () => {
    const lines = streamlines([...passing, [[-30, 0, 0], [30, 0, 0]]]);
    await openBench({ tumor: TUMOR }, { tracts: { cst: { lines, loaded: false } } });
    const row = rowTo(await measured(), 'cst')!;
    expect(row).toMatchObject({ relation: 'touching', distanceMm: 0 });
    expect(row.fibers).toEqual({ through: 1, within: 1, total: 21, inFile: 21 });
    expect(distanceText(row)).toBe('crosses');
    expect(fiberText(row.fibers!)).toBe('1 of 21 fibers pass through');
    expect(distanceMeaning(row)).toBe('Fibers of cst pass through Tumor.');
    expect(distanceTone(row)).toBe('danger');
  });

  it('counts the fibers within 5 mm when none passes through', async () => {
    const lines = streamlines([...passing, fiber(12, 0), fiber(0, -13)]);
    await openBench({ tumor: TUMOR }, { tracts: { cst: { lines } } });
    const row = rowTo(await measured(), 'cst')!;
    expect(row.fibers).toMatchObject({ through: 0, within: 2, total: 22 });
    expect(fiberText(row.fibers!)).toBe('2 of 22 fibers within 5 mm');
    expect(distanceTone(row)).toBe('warn');
  });

  it('names a tract whose fibers cannot be loaded', async () => {
    await openBench({ tumor: TUMOR }, { tracts: { cst: { lines: streamlines(passing), gone: true } } });
    const result = await measured();
    expect(result.rows).toEqual([]);
    expect(result.unchecked).toEqual([{ name: 'cst', reason: 'The tract is not available.' }]);
  });
});

describe('keeping a distance in the step', () => {
  it('stores it as a clearance in millimeters with both points and both surfaces', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(14) });
    const row = rowTo(await measured(), 'arteries')!;
    expect(isKept(row, currentStage())).toBe(false);
    keepDistance(row);
    const [kept] = currentStage().measurements;
    expect(kept).toMatchObject({
      type: 'clearance', unit: 'mm', value: row.distanceMm, points: [row.onFrom, row.onTo], basis: 'original', source: 'model',
      mesh_version_ids: ['tumor-v1', 'arteries-v1'], label: 'Distance from Tumor to Arteries',
    });
    expect(currentStage().measurements).toHaveLength(1);
    expect(view().selectedMeasurement).toBe(kept.id);
    expect(isKept(row, currentStage())).toBe(true);
  });

  it('stores a distance on changed anatomy as simulated', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(14) });
    showAs('arteries', { transform: translation([2, 0, 0]) });
    keepDistance(rowTo(await measured(), 'arteries')!);
    expect(currentStage().measurements[0]).toMatchObject({ type: 'clearance', basis: 'simulated' });
  });

  it('names a distance of 0 as touching or crossing, and as fibers passing through', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(3) }, { tracts: { cst: { lines: streamlines([fiber(0, 0)]) } } });
    const result = await measured();
    expect(keptAs(rowTo(result, 'arteries')!)).toMatchObject({ type: 'clearance', value: 0, unit: 'mm', label: 'Tumor and Arteries touch or cross', mesh_version_ids: ['tumor-v1', 'arteries-v1'] });
    expect(keptAs(rowTo(result, 'cst')!)).toMatchObject({ type: 'clearance', value: 0, unit: 'mm', label: 'Fibers of cst pass through Tumor', mesh_version_ids: ['tumor-v1'] });
  });

  it('stores no distance where one lies inside the other', async () => {
    await openBench({ tumor: TUMOR, arteries: icosphere(2, 3, [3, 0, 0]) });
    keepDistance(rowTo(await measured(), 'arteries')!);
    expect(currentStage().measurements).toEqual([]);
  });
});
