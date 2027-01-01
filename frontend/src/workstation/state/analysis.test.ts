import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Trajectory, Vec3 } from '@/lib/api/types';
import { corridorAnalysis } from '@/lib/geometry/analysis';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, icosphere, randomizer, sheet, translated, tube, warped } from '@/lib/geometry/testing/shapes';
import { corridorSolids, retractTissue, type Corridor } from '@/lib/surgery/corridor';
import { removeTools } from '@/lib/surgery/removal';
import { along, IDENTITY, normalize, pointAlong, sub, translation } from '@/lib/vec';
import { session } from '../session';
import { analyzeTrajectory, corridorProfile, cutsInto, participants, resetAnalysis, summarize, tumorTarget, useAnalysis, type Clearance, type TrajectoryAnalysis } from './analysis';
import { fiber, markCritical, openBench, resetBench, serveTract, showAs, streamlines } from './analysis.fixtures';
import { findMesh, putMesh, useCase } from './case';
import { currentAnalysis } from './current-analysis';
import { currentStage } from './plan';
import { setTractView } from './tracts';

// A workstation without a browser: see analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

beforeEach(resetBench);

const path = (id: string, corridor: Trajectory['corridor'], points: Vec3[] = [[0, 0, 0], [0, 0, 70]], implant: Trajectory['implant'] = null): Trajectory =>
  ({ id, name: id, purpose: 'surgical', points, color: '#ffffff', visible: true, preferred: false, corridor, implant, notes: '', created_at: '' });
const LINE: Trajectory['corridor'] = { shape: 'none', entry_radius_mm: 4, target_radius_mm: 4 };
/** 30 mm wide at the entry, 4 mm at the target, 70 mm deep: 14.1 mm of radius at 5 mm depth, 2.9 mm at 65 mm */
const CONE: Trajectory['corridor'] = { shape: 'cone', entry_radius_mm: 15, target_radius_mm: 2 };

/** Runs the analysis of a path in the step that is shown and waits for its result. */
async function analysed(trajectory: Trajectory, again = false): Promise<TrajectoryAnalysis> {
  analyzeTrajectory(trajectory, currentStage(), again);
  await vi.waitFor(() => {
    if (useAnalysis.getState().results[trajectory.id]?.status === 'running') throw new Error('still running');
  }, { timeout: 20_000, interval: 5 });
  return useAnalysis.getState().results[trajectory.id];
}
const row = (analysis: TrajectoryAnalysis, id: string) => analysis.structures.find((s) => s.id === id);

it('gives no result to another case that was opened meanwhile', async () => {
  await openBench({ arteries: icosphere(1, 3, [7, 0, 65]) });
  const { background } = session();
  const [begun, goOn] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const corridorAnalysis: typeof background.corridorAnalysis = async (...asked) => {
    begun.resolve();
    await goOn.promise;
    return background.corridorAnalysis(...asked);
  };
  Object.assign(session(), { background: { ...background, corridorAnalysis } });
  analyzeTrajectory(path('a', LINE), currentStage());
  await begun.promise;
  resetAnalysis(); // as when the workstation is closed
  await openBench({ skull: icosphere(60, 2) });
  goOn.resolve();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(useAnalysis.getState().results).toEqual({});
});

describe('margin of a corridor that changes its width', () => {
  it('judges every part of a structure by the width of the corridor at its depth', async () => {
    // Two branches of one vessel: 6 mm from the line near the narrow target, 10 mm from it under the wide entry
    await openBench({ arteries: mergeMeshes([icosphere(1, 3, [7, 0, 65]), icosphere(1, 3, [11, 0, 5])]) });
    const analysis = await analysed(path('cone', CONE));
    expect(analysis.status).toBe('ready');
    const vessel = row(analysis, 'arteries')!;
    expect(vessel.critical).toBe(true);
    // The branch under the entry lies 4 mm inside the corridor. Judged where the line comes closest, it would read 6 - 2.9 = +3.1 mm.
    expect(vessel.marginMm).toBeCloseTo(-4.02, 1);
    expect(vessel.onStructure[2]).toBeLessThan(10);
    expect(cutsInto(vessel)).toBe(true);
  });

  it('gives the corridor the radius of each point of the path, and an implant its own where it is the wider one', () => {
    // It is opened from 22.5 mm in front of the entry on, 1.5 times its radius there, and goes on widening up to that place
    expect(corridorProfile(path('cone', CONE))).toEqual({ path: [[0, 0, -22.5], [0, 0, 70]], radii: [expect.closeTo(15 + (13 * 22.5) / 70, 9), 2], leadMm: 22.5 });
    // A cone that widens is no narrower in front of the entry than at the entry
    expect(corridorProfile(path('wider', { shape: 'cone', entry_radius_mm: 2, target_radius_mm: 9 }))).toEqual({ path: [[0, 0, -6], [0, 0, 0], [0, 0, 70]], radii: [2, 2, 9], leadMm: 6 });
    expect(corridorProfile(path('line', LINE))).toEqual({ path: [[0, 0, 0], [0, 0, 70]], radii: [0, 0], leadMm: 0 });
    // A bend at 35 of 80 mm: the radius follows the depth along the whole path
    const bent = corridorProfile(path('bent', CONE, [[0, 0, 0], [0, 0, 35], [0, 45, 35]]));
    expect(bent.radii[0]).toBeCloseTo(15 + (13 * 22.5) / 80, 9);
    expect(bent.radii[1]).toBeCloseTo(15 - (13 * 35) / 80, 9);
    expect(bent.radii[2]).toBe(2);
    // An electrode of 6 mm in a cone that narrows to 4 mm: the cone is the wider one down to 15 - 13 s = 3, at 12/13 of the depth
    const electrode = corridorProfile(path('electrode', CONE, undefined, { kind: 'electrode', diameter_mm: 6, contacts: 4, contact_length_mm: 1.5, contact_spacing_mm: 0.5, tip_length_mm: 1 }));
    expect(electrode.radii).toEqual([expect.closeTo(15 + (13 * 22.5) / 70, 9), 3, 3]);
    expect(electrode.path[1][2]).toBeCloseTo((70 * 12) / 13, 9);
  });
});

describe('the margin of a corridor and what opening it removes', () => {
  const corridorOf = ({ points, corridor }: Trajectory): Corridor => ({ path: points, entryRadiusMm: corridor.entry_radius_mm, targetRadiusMm: corridor.target_radius_mm });
  /** What "Open corridor" takes out of a structure, in mm³ */
  const removedFrom = async (mesh: MeshData, trajectory: Trajectory): Promise<number> => {
    const [part] = (await removeTools([mesh], corridorSolids(corridorOf(trajectory)))).parts;
    return part === 'untouched' ? 0 : part === 'nothing-left' ? Infinity : part.removedMm3;
  };
  const cylinder = (radius: number): Trajectory['corridor'] => ({ shape: 'cylinder', entry_radius_mm: radius, target_radius_mm: radius });
  /**
   * The surface of the brain is the plane z = 0, the tissue lies at z > 0. A path of 60 mm enters it
   * at an angle to the perpendicular and runs towards +x. A critical gyrus of 10 x 40 x 12 mm lies
   * under the surface, so far beside the entry: at -x on the side the instruments come from.
   */
  const oblique = (degrees: number, radius: number): Trajectory => {
    const a = (degrees * Math.PI) / 180;
    return path(`${degrees} degrees`, cylinder(radius), [[0, 0, 0], [60 * Math.sin(a), 0, 60 * Math.cos(a)]]);
  };
  const gyrus = (beside: number): MeshData => box([10, 40, 12], 1, [Math.sign(beside) * (Math.abs(beside) + 5), 0, 6]);

  it('is not free where the corridor in front of an oblique entry cuts a critical gyrus', async () => {
    for (const [degrees, beside] of [[45, -11], [45, -13], [60, -14]]) {
      resetBench();
      await openBench({ left_frontal_lobe: gyrus(beside) });
      markCritical(['left_frontal_lobe']);
      const trajectory = oblique(degrees, 10);
      const found = row(await analysed(trajectory), 'left_frontal_lobe')!;
      expect(await removedFrom(gyrus(beside), trajectory)).toBeGreaterThan(2);
      expect(found.marginMm, `${degrees} degrees, ${-beside} mm from the entry`).toBeLessThan(-0.5);
      expect(cutsInto(found)).toBe(true);
      expect(summarize(useAnalysis.getState().results[trajectory.id])).toMatchObject({ conflicts: 1 });
    }
  });

  it('is below zero where something is removed above or below an oblique entry, and only there', async () => {
    const cut = { above: 0, below: 0 };
    for (const degrees of [0, 30, 45, 60]) {
      for (const radius of [5, 10, 15]) {
        for (let beside = 1; beside <= 34; beside += 3) {
          for (const side of [-1, 1]) {
            const trajectory = oblique(degrees, radius);
            const mesh = gyrus(side * beside);
            const { path: line, radii, leadMm } = corridorProfile(trajectory);
            const { marginMm, alongMm } = corridorAnalysis({ path: line, radii }, mesh, null).near;
            const removed = await removedFrom(mesh, trajectory);
            const where = `${degrees} degrees, ${2 * radius} mm wide, ${side * beside} mm beside the entry: ${marginMm.toFixed(2)} mm, ${removed.toFixed(2)} mm³`;
            // The tools are polyhedra whose corners lie up to 0.02 mm outside of the round shape. This is the margin to the walls; the ends are compared once more, see below.
            if (removed > 0) expect(marginMm, where).toBeLessThan(0.03);
            else if (alongMm > 0 && alongMm < leadMm + 60) expect(marginMm, where).toBeGreaterThan(-0.03);
            if (removed > 0) cut[alongMm < leadMm ? 'above' : 'below']++;
          }
        }
      }
    }
    expect(Math.min(cut.above, cut.below)).toBeGreaterThan(20);
  });

  it('is never free where a tube or a cone takes something away', async () => {
    const random = randomizer(31);
    const between = (from: number, to: number) => from + (to - from) * random();
    const point = (size: number): Vec3 => [between(-size, size), between(-size, size), between(-size, size)];
    const cut = { above: 0, below: 0 };
    for (let i = 0; i < 160; i++) {
      const direction = normalize(point(1));
      const length = between(15, 80);
      const bend = i % 10 === 0 ? [along([0, 0, 0], normalize(sub(direction, point(0.4))), length * 0.4)] : [];
      const cone = i % 2 === 1;
      const entry = between(1, 14);
      const trajectory = path(`${i}`, { shape: cone ? 'cone' : 'cylinder', entry_radius_mm: entry, target_radius_mm: cone ? between(1, 14) : entry }, [[0, 0, 0], ...bend, along([0, 0, 0], direction, length)]);
      // Beside the corridor, from well in front of the entry to beyond the target
      const { point: at, direction: ahead } = pointAlong(trajectory.points, between(-2.6 * entry, length + 8));
      const aside = normalize(sub(point(1), ahead));
      const size = between(1, 6);
      const mesh = icosphere(size, 3, along(at, aside, between(0, 1.2 * entry + size)));
      const { near } = corridorAnalysis(corridorProfile(trajectory), mesh, null);
      const removed = await removedFrom(mesh, trajectory);
      if (removed > 0) expect(near.marginMm, `${i}: ${removed} mm³`).toBeLessThan(0.03);
      if (removed > 0) cut[near.alongMm < corridorProfile(trajectory).leadMm ? 'above' : 'below']++;
    }
    expect(Math.min(cut.above, cut.below)).toBeGreaterThan(20);
  });

  it('counts depths from the entry, also for what the corridor meets in front of it', async () => {
    // A corridor of 20 mm starts 15 mm in front of the entry, at z = 0
    await openBench({ skull: box([80, 80, 5], 1, [0, 0, -9]), dura: box([80, 80, 4], 1, [0, 0, 0]), brain: box([80, 80, 60], 1, [0, 0, 32]) });
    const analysis = await analysed(path('corridor', cylinder(10)));
    // Crossed in front of the entry only: no part of the path lies inside
    expect(row(analysis, 'skull')).toMatchObject({ inside: [], distanceMm: 0 });
    expect(cutsInto(row(analysis, 'skull')!)).toBe(true);
    expect(row(analysis, 'dura')!.inside).toEqual([{ fromMm: 0, toMm: expect.closeTo(2, 3) }]);
    expect(row(analysis, 'brain')!.inside).toEqual([{ fromMm: expect.closeTo(2, 3), toMm: expect.closeTo(62, 3) }]);
    // The line alone reaches none of what lies in front of the entry
    expect(row(await analysed(path('line', LINE)), 'skull')).toMatchObject({ inside: [], marginMm: expect.closeTo(6.5, 3) });
  });

  it('is not free either where retracting tissue cuts a slit in front of the entry', async () => {
    for (const [entry, target] of [[2, 2], [4, 4], [4, 12], [10, 3], [12, 12]]) {
      const trajectory = path('retraction', { shape: 'cone', entry_radius_mm: entry, target_radius_mm: target });
      const ball = (ahead: number) => icosphere(3, 6, [0, 0, -ahead]);
      const margin = (ahead: number) => corridorAnalysis(corridorProfile(trajectory), ball(ahead), null).near.marginMm;
      // Straight in front of the path, just free
      const ahead = 80 - margin(80) + 0.1;
      expect(margin(ahead)).toBeCloseTo(0.1, 3);
      const spec = { ...corridorOf(trajectory), channelMm: 10, influence: 3, cut: true };
      await expect(retractTissue(ball(ahead), spec), `${2 * entry} to ${2 * target} mm`).rejects.toThrow(/does not pass through/);
      expect((await retractTissue(ball(ahead - 2 * entry), spec)).channelMm3).toBeGreaterThan(0);
    }
  });

  it('reads no conflict with a vein that runs across in front of a corridor or beyond its target', async () => {
    // The vein is 2 mm thick. A tube of 20 mm is opened from 15 mm in front of the entry on, this cone from 30 mm on.
    const vein = (z: number): MeshData => warped(translated(tube(1, 80, 16, 20, true), [0, 0, -40]), (x, y, along): Vec3 => [x, -along, y + z]);
    const steep: Trajectory['corridor'] = { shape: 'cone', entry_radius_mm: 20, target_radius_mm: 5 };
    for (const [corridor, length, z, marginMm] of [[cylinder(10), 70, -17, 1], [cylinder(10), 70, -20, 4], [cylinder(10), 70, -24, 8], [cylinder(10), 70, 72, 1], [steep, 20, -60, 29], [steep, 20, 24, 3]] as const) {
      resetBench();
      await openBench({ veins: vein(z) });
      const trajectory = path('across', corridor, [[0, 0, 0], [0, 0, length]]);
      const found = row(await analysed(trajectory), 'veins')!;
      const where = `${2 * corridor.entry_radius_mm} mm wide, vein at ${z} mm`;
      expect(found.marginMm, where).toBeCloseTo(marginMm, 2);
      // From the flat end to the vein, nowhere from inside the corridor
      expect(found.onPath[2], where).toBeCloseTo(z < 0 ? -corridorProfile(trajectory).leadMm : length, 3);
      expect(found.onStructure[2], where).toBeCloseTo(z < 0 ? z + 1 : z - 1, 2);
      expect(summarize(useAnalysis.getState().results.across), where).toMatchObject({ conflicts: 0 });
      expect(await removedFrom(vein(z), trajectory), where).toBe(0);
    }
  });

  it('says the same as the removal for the whole of a corridor, its ends included', async () => {
    const random = randomizer(8);
    const between = (from: number, to: number) => from + (to - from) * random();
    const point = (size: number): Vec3 => [between(-size, size), between(-size, size), between(-size, size)];
    const seen = { cut: 0, free: 0, beyond: 0 };
    for (let i = 0; i < 70; i++) {
      const direction = normalize(point(1));
      const length = between(10, 60);
      const bend = i % 7 === 0 ? [along([0, 0, 0], normalize(sub(direction, point(0.4))), length * 0.4)] : [];
      const trajectory = path(`${i}`, { shape: 'cone', entry_radius_mm: between(2, 14), target_radius_mm: between(1, 14) }, [[0, 0, 0], ...bend, along([0, 0, 0], direction, length)]);
      const { leadMm, ...profile } = corridorProfile(trajectory);
      const { point: at, direction: ahead } = pointAlong(trajectory.points, i % 2 ? between(-leadMm - 14, 0) : between(length, length + 14));
      const mesh = icosphere(between(1, 5), 3, along(at, normalize(sub(point(1), ahead)), between(0, 9)));
      resetBench();
      await openBench({ arteries: mesh });
      const found = row(await analysed(trajectory), 'arteries')!;
      const removed = await removedFrom(mesh, trajectory);
      const where = `${i}: ${found.marginMm.toFixed(3)} mm, ${removed.toFixed(3)} mm³`;
      if (removed > 0) expect(found.marginMm, where).toBeLessThan(0.03);
      else expect(found.marginMm, where).toBeGreaterThan(-0.03);
      seen[removed > 0 ? 'cut' : 'free']++;
      // With rounded ends, as far as a ball of its width reaches, the corridor would seem to cut these
      if (removed === 0 && corridorAnalysis(profile, mesh, null).near.marginMm < -0.5) seen.beyond++;
    }
    expect(Math.min(seen.cut, seen.free, seen.beyond), JSON.stringify(seen)).toBeGreaterThan(9);
  });

  it('is free beyond the flat ends of a corridor, where neither opening it nor retracting tissue takes anything away', async () => {
    for (const [entry, target] of [[4, 4], [4, 12], [10, 3], [12, 12]]) {
      const trajectory = path('ends', { shape: 'cone', entry_radius_mm: entry, target_radius_mm: target });
      const slit = { ...corridorOf(trajectory), channelMm: 10, influence: 3, cut: true };
      for (const [end, outwards] of [[-corridorProfile(trajectory).leadMm, -1], [70, 1]]) {
        for (const gap of [0.5, -0.5]) {
          const lobe = box([40, 40, 10], 1, [0, 0, end + outwards * (gap + 5)]);
          resetBench();
          await openBench({ left_frontal_lobe: lobe });
          const found = row(await analysed(trajectory), 'left_frontal_lobe')!;
          const where = `${2 * entry} to ${2 * target} mm, ${gap} mm beyond ${end}`;
          if (gap > 0) {
            expect(found, where).toMatchObject({ marginMm: expect.closeTo(gap, 2), distanceMm: expect.closeTo(gap, 2) });
            expect(cutsInto(found), where).toBe(false);
            expect(await removedFrom(lobe, trajectory), where).toBe(0);
            await expect(retractTissue(lobe, slit), where).rejects.toThrow(/does not pass through/);
          } else {
            expect(cutsInto(found), where).toBe(true);
            expect(await removedFrom(lobe, trajectory), where).toBeGreaterThan(1);
            expect((await retractTissue(lobe, slit)).channelMm3, where).toBeGreaterThan(1);
          }
        }
      }
    }
  });
});

describe('a bend that lies on the entry, the target or another bend', () => {
  it('changes neither what is said about the path nor what opening its corridor removes', async () => {
    // Along x: a line without a direction must not take another one
    const [entry, middle, target]: Vec3[] = [[0, 0, 0], [30, 0, 0], [60, 0, 0]];
    const structures = { brain: box([90, 60, 60], 1, [38, 0, 0]), skull: box([4, 80, 80], 1, [-20, 0, 0]), veins: icosphere(2, 3, [-9, 7, 0]), arteries: icosphere(2, 3, [63, 3, 0]), ventricles: icosphere(4, 3, [0, 0, -14]) };
    for (const corridor of [CONE, { shape: 'cone', entry_radius_mm: 4, target_radius_mm: 9 }, LINE] satisfies Trajectory['corridor'][]) {
      const told = async (points: Vec3[]) => {
        resetBench();
        await openBench(structures);
        const { status, error, before, bendDeg, structures: rows } = await analysed(path('bends', corridor, points));
        expect({ status, error }).toEqual({ status: 'ready', error: null });
        const solid = { path: points, entryRadiusMm: corridor.entry_radius_mm, targetRadiusMm: corridor.target_radius_mm };
        const { parts } = corridor.shape === 'none' ? { parts: [] } : await removeTools([structures.brain], corridorSolids(solid));
        const slit = corridor.shape === 'none' ? 0 : (await retractTissue(structures.brain, { ...solid, channelMm: 2, influence: 3, cut: true })).channelMm3;
        return { before: before.map((b) => b.id), bendDeg, rows: rows.map((r) => [r.id, Number(r.marginMm.toFixed(4))]), removed: parts.map((part) => (typeof part === 'string' ? part : Number(part.removedMm3.toFixed(1)))), slit: Number(slit.toFixed(1)) };
      };
      const straight = await told([entry, target]);
      expect(straight).toMatchObject({ before: ['skull', 'brain'], bendDeg: 0 });
      for (const points of [[entry, entry, target], [entry, target, target], [entry, entry, target, target]]) expect(await told(points)).toEqual(straight);
      expect(await told([entry, middle, middle, target])).toEqual(await told([entry, middle, target]));
    }
  });
});

describe('structures that take part in the analysis', () => {
  it('compares a hidden critical structure whose surface is not in memory, as after a reload', async () => {
    const meshes = await openBench({ skin: icosphere(100, 4), arteries: icosphere(1, 3, [3, 0, 30]) }, { notLoaded: ['arteries'], hidden: ['arteries'] });
    expect(meshes.exact('arteries-v1')).toBeNull();
    const analysis = await analysed(path('line', LINE));
    expect(analysis.status).toBe('ready');
    expect(row(analysis, 'arteries')).toMatchObject({ critical: true, kind: 'mesh' });
    expect(row(analysis, 'arteries')!.marginMm).toBeCloseTo(2, 1);
    expect(analysis.unchecked).toEqual([]);
  });

  it('names a structure it could not compare, and compares it once its surface is there', async () => {
    const vessel = icosphere(1, 3, [3, 0, 30]);
    const meshes = await openBench({ skin: icosphere(100, 4), arteries: vessel }, { gone: ['arteries'], hidden: ['arteries'] });
    const line = path('line', LINE);
    const first = await analysed(line);
    expect(first.status).toBe('ready');
    expect(row(first, 'arteries')).toBeUndefined();
    expect(first.unchecked).toEqual([{ id: 'arteries', name: 'Arteries', critical: true, kind: 'mesh', reason: 'The surface is not available.', missing: 'arteries-v1' }]);
    expect(summarize(first)).toMatchObject({ unchecked: 1 });
    // Nothing has changed: the same result stays
    expect(await analysed(line)).toBe(first);
    await meshes.put('arteries-v1', vessel);
    const second = await analysed(line);
    expect(second.unchecked).toEqual([]);
    expect(row(second, 'arteries')!.marginMm).toBeCloseTo(2, 1);
  });

  it('leaves out what is hidden and not critical, and what was taken out of the patient', async () => {
    await openBench({ skin: icosphere(100, 4), brain: icosphere(60, 3), arteries: icosphere(1, 3, [3, 0, 30]), bone_flap: icosphere(5, 2, [0, 0, 5]) }, { hidden: ['brain', 'arteries'] });
    const taking = participants(currentStage(), new Set(['arteries', 'bone_flap'])).map((o) => o.mesh_id);
    expect(taking).toEqual(['skin', 'arteries']);
  });
});

describe('what lies in front of the entry', () => {
  it('follows whether a critical structure there is shown', async () => {
    // A vein of 2 mm radius on the straight line, 20 mm in front of the entry
    await openBench({ veins: icosphere(2, 3, [0, 0, -20]) });
    const line = path('line', LINE);
    expect((await analysed(line)).before).toEqual([{ id: 'veins', name: 'Veins' }]);
    showAs('veins', { visible: false });
    // The view from outside is free now, so the result before no longer holds
    expect(currentAnalysis(line, currentStage())).toBeNull();
    expect((await analysed(line)).before).toEqual([]);
    expect(currentAnalysis(line, currentStage())).toMatchObject({ before: [], structures: [{ id: 'veins' }] });
    showAs('veins', { visible: true });
    expect((await analysed(line)).before).toEqual([{ id: 'veins', name: 'Veins' }]);
  });
});

describe('the names in a result', () => {
  it('are those that structures and tracts have now: a new name changes nothing about the geometry', async () => {
    await openBench({ veins: icosphere(2, 3, [0, 0, -20]), arteries: icosphere(1, 3, [3, 0, 30]) }, { gone: ['arteries'], tracts: { cst: { lines: streamlines([fiber(9, 35)]) } } });
    const line = path('line', LINE);
    const result = await analysed(line);
    putMesh({ ...findMesh('veins')!, name: 'Sylvian vein' });
    putMesh({ ...findMesh('arteries')!, name: 'Left MCA' });
    useCase.setState((s) => ({ tractograms: s.tractograms.map((t) => ({ ...t, name: 'Left CST' })) }));
    const now = currentAnalysis(line, currentStage())!;
    expect(now.before).toEqual([{ id: 'veins', name: 'Sylvian vein' }]);
    expect(now.structures.map((s) => s.name).sort()).toEqual(['Left CST', 'Sylvian vein']);
    expect(now.unchecked.map((u) => u.name)).toEqual(['Left MCA']);
    expect(await analysed(line)).toBe(result);
  });
});

describe('a path and what it meets', () => {
  it('counts a bare line through a critical structure as a conflict', async () => {
    await openBench({ arteries: icosphere(3, 3, [0, 0, 30]) });
    const vessel = row(await analysed(path('line', LINE)), 'arteries')!;
    expect(vessel.inside).toHaveLength(1);
    // A line has no width: its margin cannot fall below zero
    expect(vessel.marginMm).not.toBeLessThan(0);
    expect(vessel.distanceMm).toBe(0);
    expect(cutsInto(vessel)).toBe(true);
    expect(summarize(useAnalysis.getState().results.line)).toMatchObject({ conflicts: 1, nearest: 'Arteries' });
  });

  it('counts a bare line through an open critical surface as a conflict, although nothing can lie inside it', async () => {
    // A sheet of 20 by 20 mm across the path at 30 mm depth, crossed within one of its triangles
    await openBench({ arteries: translated(sheet(20, 20, 4, 4), [1.3, 0.7, 30]) });
    const vessel = row(await analysed(path('line', LINE)), 'arteries')!;
    expect(vessel.open).toBe(true);
    expect(vessel.inside).toEqual([]);
    expect(vessel.distanceMm).toBe(0);
    expect(cutsInto(vessel)).toBe(true);
  });

  it('counts no conflict for a line that passes a critical structure', async () => {
    await openBench({ arteries: icosphere(1, 3, [3, 0, 30]) });
    const vessel = row(await analysed(path('line', LINE)), 'arteries')!;
    expect(vessel.marginMm).toBeCloseTo(2, 1);
    expect(cutsInto(vessel)).toBe(false);
    expect(summarize(useAnalysis.getState().results.line)).toMatchObject({ conflicts: 0, unchecked: 0 });
  });
});

describe('fibers of a tract and a corridor', () => {
  it('counts a fiber by the width of the corridor where it passes, not by the width at the entry', async () => {
    // Ten fibers pass 6 mm from the line at 65 mm depth, where the corridor has 2.9 mm of radius
    const lines = streamlines(Array.from({ length: 10 }, (_, i) => fiber(6 + i * 0.1, 65)));
    await openBench({ skin: icosphere(100, 4) }, { tracts: { cst: { lines } } });
    const tract = row(await analysed(path('cone', CONE)), 'cst')!;
    expect(tract.crossing).toMatchObject({ count: 0, total: 10 });
    // 3.07 mm across the line are 3.02 mm at a right angle to the wall, which slants by 13 mm in 70
    expect(tract.marginMm).toBeCloseTo((6 - 2.93) * Math.cos(Math.atan(13 / 70)), 2);
    expect(cutsInto(tract)).toBe(false);
  });

  it('follows a fiber between its stored points', async () => {
    // One fiber stored with two points 60 mm apart passes through the center line at 35 mm depth; nine lie far away
    const lines = streamlines([[[-30, 0, 35], [30, 0, 35]], ...Array.from({ length: 9 }, (_, i) => fiber(40 + i, 35))]);
    await openBench({ skin: icosphere(100, 4) }, { tracts: { cst: { lines } } });
    const tract = row(await analysed(path('cone', CONE)), 'cst')!;
    expect(tract.crossing).toMatchObject({ count: 1, total: 10 });
    expect(tract.distanceMm).toBeCloseTo(0, 3);
    expect(tract.marginMm).toBeCloseTo(-8.5 * Math.cos(Math.atan(13 / 70)), 3);
    expect(cutsInto(tract)).toBe(true);
  });

  it('counts no fiber that passes only in front of a corridor or beyond its target', async () => {
    // A tube of 20 mm is opened from 15 mm in front of the entry down to the target at 70 mm
    const beyond = streamlines([-18, -16, 71, 74].map((z) => fiber(0, z)));
    const through = streamlines([fiber(0, 71), fiber(9, 69), fiber(10.5, 30), fiber(4, -14)]);
    await openBench({ skin: icosphere(100, 4) }, { tracts: { cst: { lines: beyond }, arcuate: { lines: through } } });
    const analysis = await analysed(path('tube', { shape: 'cylinder', entry_radius_mm: 10, target_radius_mm: 10 }));
    const free = row(analysis, 'cst')!;
    expect(free).toMatchObject({ crossing: { count: 0, total: 4 }, marginMm: expect.closeTo(1, 3), distanceMm: expect.closeTo(1, 3) });
    expect(cutsInto(free)).toBe(false);
    const cut = row(analysis, 'arcuate')!;
    expect(cut.crossing).toMatchObject({ count: 2, total: 4 });
    expect(cut.marginMm).toBeLessThan(-1);
  });

  it('says how many fibers were analyzed and how many the file holds', async () => {
    const lines = streamlines(Array.from({ length: 10 }, (_, i) => fiber(6 + i * 0.1, 65)));
    await openBench({ skin: icosphere(100, 4) }, { tracts: { cst: { lines, inFile: 150_000 } } });
    expect(row(await analysed(path('cone', CONE)), 'cst')!.crossing).toEqual({ count: 0, total: 10, inFile: 150_000 });
  });

  it('compares a tract that is hidden like any other', async () => {
    await openBench({ skin: icosphere(100, 4) }, { tracts: { cst: { lines: streamlines([fiber(0, 35), fiber(20, 35)]) }, arcuate: { lines: streamlines([fiber(3, 50)]), gone: true } } });
    const line = path('line', LINE);
    const shown = await analysed(line);
    setTractView('cst', { visible: false });
    setTractView('arcuate', { visible: false });
    // Hiding a tract does not make it less critical: neither its fibers nor that one is missing go unsaid
    const hidden = await analysed(line);
    expect(row(hidden, 'cst')).toMatchObject({ critical: true, crossing: { count: 1, total: 2 } });
    expect(hidden.unchecked).toMatchObject([{ id: 'arcuate', kind: 'tract', reason: 'The tract is not available.' }]);
    expect(summarize(hidden)).toMatchObject({ conflicts: 1, unchecked: 1 });
    // Nothing has to be computed again for it
    expect(hidden).toBe(shown);
  });

  it('loads the fibers of a tract that no view has asked for, and names a tract it could not load', async () => {
    const lines = streamlines([fiber(0, 35), fiber(20, 35)]);
    await openBench({ skin: icosphere(100, 4) }, { tracts: { cst: { lines, loaded: false }, arcuate: { lines, gone: true } } });
    const line = path('line', LINE);
    const first = await analysed(line);
    expect(row(first, 'cst')!.crossing).toMatchObject({ count: 1, total: 2 });
    expect(first.unchecked).toEqual([{ id: 'arcuate', name: 'arcuate', critical: true, kind: 'tract', reason: 'The tract is not available.', missing: 'arcuate' }]);
    // Asked again, it tries what was missing once more
    serveTract('arcuate', lines);
    const second = await analysed(line, true);
    expect(second.unchecked).toEqual([]);
    expect(row(second, 'arcuate')!.crossing).toMatchObject({ count: 1, total: 2 });
  });
});

describe('comparing paths', () => {
  const clearance = (name: string, critical: boolean, marginMm: number, more: Partial<Clearance> = {}): Clearance =>
    ({ id: name, name, color: '#ffffff', critical, kind: 'mesh', distanceMm: Math.max(0, marginMm) + 2, marginMm, onPath: [0, 0, 0], onStructure: [0, 0, 0], inside: [], open: false, ...more });

  it('takes the smallest margin to a critical structure and counts the conflicts', () => {
    const structures = [clearance('Arteries', true, 4.2), clearance('Brainstem', true, -1), clearance('Brain', false, 0.3)];
    expect(summarize({ status: 'ready', structures, unchecked: [] })).toEqual({ marginMm: -1, nearest: 'Brainstem', crosses: false, conflicts: 1, unchecked: 0, open: [] });
  });

  it('gives no numbers while a path is being analyzed, after an error, or before any analysis', () => {
    const structures = [clearance('Arteries', true, 4.2), clearance('Brainstem', true, -1)];
    expect(summarize({ status: 'running', structures, unchecked: [] })).toBeNull();
    expect(summarize({ status: 'error', structures, unchecked: [] })).toBeNull();
    expect(summarize(undefined)).toBeNull();
  });

  it('has no margin without a critical structure, and counts fibers through the corridor as a conflict', () => {
    expect(summarize({ status: 'ready', structures: [clearance('Brain', false, 0.3)], unchecked: [] })).toEqual({ marginMm: null, nearest: null, crosses: false, conflicts: 0, unchecked: 0, open: [] });
    const tract = clearance('CST', true, 0.2, { kind: 'tract', crossing: { count: 3, total: 100, inFile: 100 } });
    expect(summarize({ status: 'ready', structures: [tract], unchecked: [] })).toMatchObject({ marginMm: 0.2, conflicts: 1 });
  });

  it('names every critical structure with an open surface: the path may run inside it', () => {
    const open = { open: true };
    const structures = [clearance('Arteries', true, 4.2), clearance('Brainstem', true, 20, open), clearance('Brain', false, 30, open), clearance('CST', true, 9, { kind: 'tract', ...open })];
    expect(summarize({ status: 'ready', structures, unchecked: [] })).toMatchObject({ marginMm: 4.2, nearest: 'Arteries', conflicts: 0, open: ['Brainstem'] });
  });

  it('compares two paths of one step by their own analysis', async () => {
    await openBench({ arteries: icosphere(1, 3, [3, 0, 30]), brainstem: icosphere(4, 3, [40, 0, 30]) });
    markCritical(['arteries', 'brainstem']);
    const near = summarize(await analysed(path('first', LINE)))!;
    const through = summarize(await analysed(path('second', LINE, [[40, 0, 0], [40, 0, 70]])))!;
    expect(near.conflicts).toBe(0);
    expect(near.nearest).toBe('Arteries');
    expect(near.marginMm).toBeCloseTo(2, 1);
    expect(through).toMatchObject({ conflicts: 1, nearest: 'Brainstem', crosses: true });
    expect(near.crosses).toBe(false);
  });
});

describe('the tumor that a target is set to', () => {
  const tumor = (mesh_id: string, center: Vec3, visible = true, transform = IDENTITY) => ({ object: { mesh_id, visible, transform }, center });

  it('is one the step shows: the nearest to the present target', () => {
    const tumors = [tumor('removed', [0, 0, 0], false), tumor('left', [-30, 0, 0]), tumor('right', [40, 0, 0])];
    expect(tumorTarget(tumors, null, [35, 5, 0])).toEqual([40, 0, 0]);
    expect(tumorTarget(tumors, null, [-5, 0, 0])).toEqual([-30, 0, 0]);
    // A hidden tumor is not chosen by selecting it either
    expect(tumorTarget(tumors, 'removed', [35, 5, 0])).toEqual([40, 0, 0]);
  });

  it('is the selected one when that is shown', () => {
    const tumors = [tumor('left', [-30, 0, 0]), tumor('right', [40, 0, 0])];
    expect(tumorTarget(tumors, 'left', [35, 5, 0])).toEqual([-30, 0, 0]);
  });

  it('lies where the step shows the tumor', () => {
    expect(tumorTarget([tumor('moved', [10, 0, 0], true, translation([5, -2, 1]))], null, [0, 0, 0])).toEqual([15, -2, 1]);
  });

  it('is none when the step shows no tumor', () => {
    expect(tumorTarget([tumor('removed', [0, 0, 0], false)], null, [0, 0, 0])).toBeNull();
    expect(tumorTarget([], 'any', [0, 0, 0])).toBeNull();
  });
});
