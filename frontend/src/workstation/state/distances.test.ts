import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeshData } from '@/lib/geometry/mesh';
import { icosphere, translated, tube, warped, withoutFaces } from '@/lib/geometry/testing/shapes';
import { dist, IDENTITY, translation } from '@/lib/vec';
import { fiber, markCritical, openBench, resetBench, serveSurface, showAs, streamlines } from './analysis.fixtures';
import { findMesh, putMesh, useCase } from './case';
import { distanceMeaning, distanceSetup, distanceText, distanceTone, fiberText, groupDistances, isKept, keepDistance, keptAs, measureDistances, openMeaning, placeInDoubt, placeOfDistance, useDistances, type StepDistance, type StepDistances } from './distances';
import { currentStage, planData } from './plan';
import { setTractView } from './tracts';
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

describe('distance to or from what may not be in the right place', () => {
  const apart = { code: 'unregistered', severity: 'info', message: 'The files do not say it.' };
  /** A tumor on the T1, which is the reference series, and what belongs to a T2 that is not aligned */
  async function rows(tract: object, arteries: object = {}): Promise<{ cst: StepDistance; arteries: StepDistance }> {
    resetBench();
    await openBench({ tumor: TUMOR, arteries: vessel(18) }, { tracts: { cst: { lines: streamlines([fiber(20, 0)]) } }, meshes: { tumor: { segmentation_id: 'on-t1' }, arteries: { segmentation_id: 'on-t2', ...arteries } } });
    useCase.setState((s) => ({
      series: [{ id: 't1', warnings: [] }, { id: 't2', warnings: [apart] }] as never, segmentations: [{ id: 'on-t1', series_id: 't1' }, { id: 'on-t2', series_id: 't2' }] as never,
      tractograms: s.tractograms.map((known) => ({ ...known, series_id: 't2', unaligned: false, outdated: false, ...tract })),
    }));
    const result = await measured();
    return { cst: rowTo(result, 'cst')!, arteries: rowTo(result, 'arteries')! };
  }
  const shown = (row: StepDistance) => [distanceTone(row, placeOfDistance(row)), placeOfDistance(row)?.label ?? ''];

  it('is never all right: it says nothing about the patient', async () => {
    const { cst, arteries } = await rows({ unaligned: true });
    expect([shown(cst), shown(arteries)]).toEqual([['warn', 'Not aligned'], ['warn', 'Not aligned']]);
    expect(placeOfDistance(cst)!.description).toBe('cst: It was imported for images that are not aligned with the reference series, so nothing confirms where it lies.');
    expect(placeOfDistance(arteries)!.description).toMatch(/^Arteries: The structure was drawn on a series that may not be aligned with the reference series\./);
    // So says what is kept of it for the report
    expect(keptAs(cst)!.label).toBe('Distance from Tumor to cst (not aligned)');
    const moved = await rows({ outdated: true }, { segmentation_id: null, outdated: true, left_behind: true });
    expect([shown(moved.cst), shown(moved.arteries)]).toEqual([['warn', 'Out of date'], ['warn', 'Out of date']]);
  });

  it('is never all right either for a surface whose series was moved after it was built, also with its mask there', async () => {
    const { arteries } = await rows({}, { segmentation_id: 'on-t1', outdated: true, left_behind: true });
    expect(shown(arteries)).toEqual(['warn', 'Out of date']);
    expect(placeOfDistance(arteries)!.description).toBe('Arteries: Its series was moved after it was made or imported, so it lies where the series lay before. Create the surface again in Segment.');
    expect(keptAs(arteries)!.label).toBe('Distance from Tumor to Arteries (out of date)');
  });

  it('is in doubt for a piece as for the structure it was cut from, also once that is gone', async () => {
    const piece = (kept: object, more = {}) => ({ origin: 'simulation', segmentation_id: null, parent_mesh_id: 'gone', original_version: { id: 'arteries-v1', quality: { cut_from: kept } }, ...more });
    const mark = async (...of: Parameters<typeof piece>) => shown((await rows({}, piece(...of))).arteries);
    expect(await mark({ series_id: 't1' })).toEqual(['ok', '']);
    expect(await mark({ series_id: 't2' })).toEqual(['warn', 'Not aligned']);
    expect(await mark({ series_id: 't1' }, { outdated: true, left_behind: true })).toEqual(['warn', 'Out of date']);
    expect(await mark({ series_id: 't9', deleted: { aligned: false } })).toEqual(['warn', 'Not aligned']);
    // The structure was built again where its series lies now. The piece did not go there
    expect(await mark({ series_id: 't1', to_world: [] }, { parent_mesh_id: 'tumor', outdated: true, left_behind: true })).toEqual(['warn', 'Out of date']);
    expect(await mark({ series_id: 't1', to_world: [] }, { parent_mesh_id: 'tumor' })).toEqual(['ok', '']);
    // The structure had been built in two places before. The images are back in the first, and the piece may lie in the second
    expect(await mark({ series_id: 't1', places: [[], []] }, { parent_mesh_id: 'tumor' })).toEqual(['ok', '']);
    putMesh({ ...findMesh('tumor')!, outdated: true, left_behind: true });
    expect(placeInDoubt('arteries')!.label).toBe('Out of date');
    expect(await mark({ series_id: 't1', places: [[], []] }, { parent_mesh_id: 'tumor', outdated: true, left_behind: true })).toEqual(['warn', 'Out of date']);
  });

  it('is what it says for everything that is in its place, and for a surface whose mask alone has changed', async () => {
    const { cst, arteries } = await rows({ series_id: 't1' }, { segmentation_id: 'on-t1', outdated: true });
    expect([shown(cst), shown(arteries)]).toEqual([['ok', ''], ['ok', '']]);
    expect(keptAs(cst)!.label).toBe('Distance from Tumor to cst');
  });

  it('holds between two that belong to one series, wherever that lies', async () => {
    const { cst, arteries } = await rows({ unaligned: true });
    const between = { from: { ...arteries.from, meshId: 'arteries', name: 'Arteries' }, to: cst.to };
    expect(placeOfDistance(between)).toBeNull();
    // Not when one of them was left behind by that series
    useCase.setState((s) => ({ tractograms: s.tractograms.map((known) => ({ ...known, outdated: true })) }));
    expect(placeOfDistance(between)!.description).toMatch(/^Arteries: .* cst: /);
  });
});

describe('distance to or from an open surface', () => {
  /** The same tumor with a single triangle missing */
  const OPEN = withoutFaces(TUMOR, (triangle) => triangle === 0);

  it('is no clearance: the structure may lie inside the tumor', async () => {
    // A vessel of 4 mm in the middle of the tumor, 8 mm from its surface
    await openBench({ tumor: OPEN, arteries: icosphere(2, 3) });
    const row = rowTo(await measured(), 'arteries')!;
    expect(row).toMatchObject({ relation: 'apart', open: ['Tumor'] });
    expect(row.distanceMm).toBeGreaterThan(5);
    expect(distanceTone(row)).toBe('warn');
    expect(openMeaning(row.open)).toBe('The surface of Tumor is open, so what lies inside it cannot be determined.');
    expect(keptAs(row)!.label).toBe('Distance from Tumor to Arteries (open surface)');
  });

  it('says so too when the structure is the open one, or both are', async () => {
    const stem = withoutFaces(icosphere(30, 3), (triangle) => triangle === 0);
    await openBench({ tumor: TUMOR, brainstem: stem, arteries: vessel(16.5) });
    const first = await measured();
    expect(rowTo(first, 'brainstem')).toMatchObject({ relation: 'apart', open: ['Brainstem'] });
    expect(distanceTone(rowTo(first, 'brainstem')!)).toBe('warn');
    // A closed one at the same time stays as it is
    expect(rowTo(first, 'arteries')).toMatchObject({ relation: 'apart', open: [] });
    expect(distanceTone(rowTo(first, 'arteries')!)).toBe('ok');
    expect(keptAs(rowTo(first, 'arteries')!)!.label).toBe('Distance from Tumor to Arteries');
    resetBench();
    await openBench({ tumor: OPEN, brainstem: stem });
    const both = rowTo(await measured(), 'brainstem')!;
    expect(openMeaning(both.open)).toBe('The surfaces of Tumor and Brainstem are open, so what lies inside them cannot be determined.');
  });

  it('claims nothing about the fibers inside an open tumor', async () => {
    // Two fibers of 6 mm in the middle of the tumor, and one that leaves it
    await openBench({ tumor: OPEN }, { tracts: { cst: { lines: streamlines([fiber(0, 0, 1, 3), fiber(0, 1, 1, 3)]) }, arcuate: { lines: streamlines([fiber(0, 0, 1, 3), fiber(1, 1)]) } } });
    const result = await measured();
    const inside = rowTo(result, 'cst')!;
    expect(inside).toMatchObject({ relation: 'apart', open: ['Tumor'], fibers: { through: 0, within: 0 } });
    expect(inside.distanceMm).toBeGreaterThan(5);
    expect(distanceTone(inside)).toBe('warn');
    expect(fiberText(inside.fibers!, true)).toBe('2 fibers, none within 5 mm of the open surface');
    expect(keptAs(inside)!.label).toBe('Distance from Tumor to cst (open surface)');
    const leaving = rowTo(result, 'arcuate')!;
    expect(leaving).toMatchObject({ relation: 'touching', open: ['Tumor'] });
    expect(distanceTone(leaving)).toBe('danger');
    expect(fiberText(leaving.fibers!, true)).toBe('at least 1 of 2 fibers pass through');
    expect(keptAs(leaving)!.label).toBe('Fibers of arcuate pass through Tumor (open surface)');
  });
});

describe('what is measured in a step', () => {
  it('measures to a tract that is hidden, and names one that cannot be loaded', async () => {
    await openBench({ tumor: TUMOR }, { tracts: { cst: { lines: streamlines([fiber(14, 0)]), loaded: false }, arcuate: { lines: streamlines([fiber(20, 0)]), gone: true } } });
    setTractView('cst', { visible: false });
    setTractView('arcuate', { visible: false });
    const result = await measured();
    expect(rowTo(result, 'cst')).toMatchObject({ relation: 'apart', fibers: { within: 1 } });
    expect(result.unchecked).toEqual([{ name: 'arcuate', reason: 'The tract is not available.' }]);
  });

  it('calls a structure by its present name after it was renamed', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(14) }, { tracts: { cst: { lines: streamlines([fiber(0, 14)]) } } });
    await measured();
    putMesh({ ...findMesh('arteries')!, name: 'Left MCA' });
    putMesh({ ...findMesh('tumor')!, name: 'Meningioma' });
    const result = await measured();
    expect(result.rows.map((row) => [row.from.name, row.to.name])).toEqual([['Meningioma', 'Left MCA'], ['Meningioma', 'cst']]);
    keepDistance(rowTo(result, 'arteries')!);
    expect(currentStage().measurements[0].label).toBe('Distance from Meningioma to Left MCA');
  });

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

  it('is not the distance of the step any more once a surface is another, also where the two are as close as before', async () => {
    const meshes = await openBench({ tumor: TUMOR, arteries: vessel(14) });
    const first = rowTo(await measured(), 'arteries')!;
    keepDistance(first);
    // The far side of the tumor is taken away. The artery passes on the other side.
    await meshes.put('tumor-v2', warped(TUMOR, (x, y, z) => [Math.max(x, -4), y, z]));
    showAs('tumor', { version_id: 'tumor-v2' });
    const now = rowTo(await measured(), 'arteries')!;
    expect(now).toMatchObject({ distanceMm: first.distanceMm, onFrom: first.onFrom, onTo: first.onTo, basis: 'simulated' });
    // A report calls the one kept before out of date
    expect(isKept(now, currentStage())).toBe(false);
    keepDistance(now);
    expect(currentStage().measurements).toMatchObject([{ basis: 'original', mesh_version_ids: ['tumor-v1', 'arteries-v1'] }, { basis: 'simulated', mesh_version_ids: ['tumor-v2', 'arteries-v1'] }]);
    expect(isKept(now, currentStage())).toBe(true);
  });

  it('is not the distance of the step any more either once a surface was moved, also where the two are as close as before', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(14) });
    const aside = translation([2, 0, 0]);
    showAs('arteries', { transform: aside });
    const first = rowTo(await measured(), 'arteries')!;
    keepDistance(first);
    expect(currentStage().measurements[0].mesh_transforms).toEqual([IDENTITY, aside]);
    expect(isKept(first, currentStage())).toBe(true);
    // Half a turn about the line to the artery: the tumor comes to lie in its own place.
    showAs('tumor', { transform: [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1] });
    const now = rowTo(await measured(), 'arteries')!;
    expect(now.basis).toBe(first.basis);
    expect(now.distanceMm).toBeCloseTo(first.distanceMm, 6);
    for (const end of ['onFrom', 'onTo'] as const) expect(dist(now[end], first[end])).toBeLessThan(1e-6);
    // A report calls the one kept before out of date
    expect(isKept(now, currentStage())).toBe(false);
  });

  it('stores a distance on changed anatomy as simulated', async () => {
    await openBench({ tumor: TUMOR, arteries: vessel(14) });
    showAs('arteries', { transform: translation([2, 0, 0]) });
    keepDistance(rowTo(await measured(), 'arteries')!);
    expect(currentStage().measurements[0]).toMatchObject({ type: 'clearance', basis: 'simulated' });
  });

  it('says in its label how many fibers of a large tract were analyzed', async () => {
    const lines = streamlines([fiber(14, 0), fiber(0, 16)]);
    await openBench({ tumor: TUMOR }, { tracts: { arcuate: { lines, inFile: 40_000 }, cst: { lines } } });
    const result = await measured();
    expect(keptAs(rowTo(result, 'arcuate')!)!.label).toBe('Distance from Tumor to arcuate (2 of 40,000 fibers analyzed)');
    expect(keptAs(rowTo(result, 'cst')!)!.label).toBe('Distance from Tumor to cst');
  });

  it('says in its label that a structure is estimated, not seen in the images', async () => {
    await openBench({ tumor: TUMOR, brainstem: icosphere(5, 3, [0, 40, 0]) }, { meshes: { brainstem: { source_method: 'estimated' }, tumor: { source_method: 'automated' } } });
    expect(keptAs(rowTo(await measured(), 'brainstem')!)!.label).toBe('Distance from Tumor to Brainstem (estimated structure)');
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
