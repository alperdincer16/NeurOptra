import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Trajectory, Vec3 } from '@/lib/api/types';
import { mergeMeshes } from '@/lib/geometry/parts';
import { icosphere, sheet, translated } from '@/lib/geometry/testing/shapes';
import { IDENTITY, translation } from '@/lib/vec';
import { analyzeTrajectory, corridorProfile, cutsInto, participants, summarize, tumorTarget, useAnalysis, type Clearance, type TrajectoryAnalysis } from './analysis';
import { fiber, markCritical, openBench, resetBench, serveTract, streamlines } from './analysis.fixtures';
import { currentStage } from './plan';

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

describe('margin of a corridor that changes its width', () => {
  it('judges every part of a structure by the width of the corridor at its depth', async () => {
    // Two branches of one vessel: 6 mm from the line near the narrow target, 10 mm from it under the wide entry
    await openBench({ arteries: mergeMeshes([icosphere(1, 3, [7, 0, 65]), icosphere(1, 3, [11, 0, 5])]) });
    const analysis = await analysed(path('cone', CONE));
    expect(analysis.status).toBe('ready');
    const vessel = row(analysis, 'arteries')!;
    expect(vessel.critical).toBe(true);
    // The branch under the entry lies 4 mm inside the corridor. Judged where the line comes closest, it would read 6 - 2.9 = +3.1 mm.
    expect(vessel.marginMm).toBeCloseTo(-4.08, 1);
    expect(vessel.onStructure[2]).toBeLessThan(10);
    expect(cutsInto(vessel)).toBe(true);
  });

  it('gives the corridor the radius of each point of the path, and an implant its own where it is the wider one', () => {
    expect(corridorProfile(path('cone', CONE))).toEqual({ path: [[0, 0, 0], [0, 0, 70]], radii: [15, 2] });
    expect(corridorProfile(path('line', LINE)).radii).toEqual([0, 0]);
    // A bend at 35 of 80 mm: the radius follows the depth along the whole path
    const bent = corridorProfile(path('bent', CONE, [[0, 0, 0], [0, 0, 35], [0, 45, 35]]));
    expect(bent.radii[0]).toBe(15);
    expect(bent.radii[1]).toBeCloseTo(15 - (13 * 35) / 80, 9);
    expect(bent.radii[2]).toBe(2);
    // An electrode of 6 mm in a cone that narrows to 4 mm: the cone is the wider one down to 15 - 13 s = 3, at 12/13 of the depth
    const electrode = corridorProfile(path('electrode', CONE, undefined, { kind: 'electrode', diameter_mm: 6, contacts: 4, contact_length_mm: 1.5, contact_spacing_mm: 0.5, tip_length_mm: 1 }));
    expect(electrode.radii).toEqual([15, 3, 3]);
    expect(electrode.path[1][2]).toBeCloseTo((70 * 12) / 13, 9);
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
    expect(tract.marginMm).toBeCloseTo(6 - 2.93, 1);
    expect(cutsInto(tract)).toBe(false);
  });

  it('follows a fiber between its stored points', async () => {
    // One fiber stored with two points 60 mm apart passes through the center line at 35 mm depth; nine lie far away
    const lines = streamlines([[[-30, 0, 35], [30, 0, 35]], ...Array.from({ length: 9 }, (_, i) => fiber(40 + i, 35))]);
    await openBench({ skin: icosphere(100, 4) }, { tracts: { cst: { lines } } });
    const tract = row(await analysed(path('cone', CONE)), 'cst')!;
    expect(tract.crossing).toMatchObject({ count: 1, total: 10 });
    expect(tract.distanceMm).toBeCloseTo(0, 3);
    expect(tract.marginMm).toBeCloseTo(-8.5, 3);
    expect(cutsInto(tract)).toBe(true);
  });

  it('says how many fibers were analyzed and how many the file holds', async () => {
    const lines = streamlines(Array.from({ length: 10 }, (_, i) => fiber(6 + i * 0.1, 65)));
    await openBench({ skin: icosphere(100, 4) }, { tracts: { cst: { lines, inFile: 150_000 } } });
    expect(row(await analysed(path('cone', CONE)), 'cst')!.crossing).toEqual({ count: 0, total: 10, inFile: 150_000 });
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
    expect(summarize({ status: 'ready', structures, unchecked: [] })).toEqual({ marginMm: -1, nearest: 'Brainstem', crosses: false, conflicts: 1, unchecked: 0 });
  });

  it('gives no numbers while a path is being analyzed, after an error, or before any analysis', () => {
    const structures = [clearance('Arteries', true, 4.2), clearance('Brainstem', true, -1)];
    expect(summarize({ status: 'running', structures, unchecked: [] })).toBeNull();
    expect(summarize({ status: 'error', structures, unchecked: [] })).toBeNull();
    expect(summarize(undefined)).toBeNull();
  });

  it('has no margin without a critical structure, and counts fibers through the corridor as a conflict', () => {
    expect(summarize({ status: 'ready', structures: [clearance('Brain', false, 0.3)], unchecked: [] })).toEqual({ marginMm: null, nearest: null, crosses: false, conflicts: 0, unchecked: 0 });
    const tract = clearance('CST', true, 0.2, { kind: 'tract', crossing: { count: 3, total: 100, inFile: 100 } });
    expect(summarize({ status: 'ready', structures: [tract], unchecked: [] })).toMatchObject({ marginMm: 0.2, conflicts: 1 });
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
