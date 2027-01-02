import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Trajectory, Vec3 } from '@/lib/api/types';
import { corridorClearance } from '@/lib/geometry/analysis';
import { mergeMeshes } from '@/lib/geometry/parts';
import { icosphere, withoutFaces } from '@/lib/geometry/testing/shapes';
import { along, dist, IDENTITY } from '@/lib/vec';
import { analyzeTrajectory, useAnalysis, type Clearance } from './analysis';
import { fiber, openBench, resetBench, showAs, streamlines } from './analysis.fixtures';
import { findMesh, putMesh, useCase } from './case';
import { canalBreach, isMarginKept, keepMargin, marginAsKept, marginTone, onlyRenamed, outdatedMargins, updateMargins } from './margins';
import { addTrajectory, updateTrajectory } from './objects';
import { changeStage, currentStage, undo } from './plan';

// A workstation without a browser: see analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

beforeEach(resetBench);

const clearance = (change: Partial<Clearance>): Clearance =>
  ({ id: 'canal', name: 'Canal', color: '#ffffff', critical: true, kind: 'mesh', distanceMm: 10, marginMm: 5, onPath: [0, 0, 0], onStructure: [5, 0, 0], inside: [], open: false, ...change });

describe('a screw at the spinal canal', () => {
  it('says how deep the shaft reaches only where the margin is that depth', () => {
    expect(canalBreach(clearance({ marginMm: 0.4, distanceMm: 3.65 }))).toBeNull();
    expect(canalBreach(clearance({ marginMm: -2.3, distanceMm: 0.95 }))).toBe('Canal: the screw reaches 2.3 mm into it.');
    // Never "0.0 mm into it"
    expect(canalBreach(clearance({ marginMm: -0.02, distanceMm: 3.23 }))).toBe('Canal: the screw touches it.');
  });

  it('gives no depth where the axis runs through the canal, or where nobody can tell', () => {
    expect(canalBreach(clearance({ marginMm: -3.25, distanceMm: 0, inside: [{ fromMm: 14, toMm: 30 }] }))).toBe('Canal: the screw passes through it.');
    // The axis crosses a surface that is open
    expect(canalBreach(clearance({ marginMm: -3.25, distanceMm: 0, open: true }))).toBe('Canal: the screw passes through it.');
    // It may also run inside of one without crossing it
    const open = canalBreach(clearance({ marginMm: -1.2, distanceMm: 2.05, open: true }));
    expect(open).toMatch(/surface is open/);
    expect(open).not.toMatch(/mm/);
  });

  it('gives no depth either where the shaft takes up the whole thickness, or only its tip reaches in', () => {
    const deep = (cut: Clearance['cut'], marginMm = -2.2) => canalBreach(clearance({ marginMm, distanceMm: 3.25 + marginMm, cut }));
    expect(deep('through')).toBe('Canal: the screw passes through it.');
    expect(deep('tip')).toBe('Canal: the tip of the screw reaches into it.');
    expect(deep('unknown')).toBe('Canal: the screw reaches into it.');
    expect(deep('tip', -0.02)).toBe('Canal: the screw touches it.');
    expect(deep(undefined)).toBe('Canal: the screw reaches 2.2 mm into it.');
  });
});

describe('the color of a margin', () => {
  it('is never the one for all right at an open surface: the path may run inside it', () => {
    expect(marginTone(clearance({}))).toBe('ok');
    expect(marginTone(clearance({ marginMm: 4.9 }))).toBe('warn');
    expect(marginTone(clearance({ open: true }))).toBe('warn');
    expect(marginTone(clearance({ open: true, marginMm: -0.1 }))).toBe('danger');
    // Every tract is open in that sense: its fibers are counted
    expect(marginTone(clearance({ kind: 'tract', open: true, crossing: { count: 0, total: 10, inFile: 10 } }))).toBe('ok');
  });
  it('is never that one either for what may not be in the right place', () => {
    for (const mark of ['unaligned', 'outdated']) {
      useCase.setState({ tractograms: [{ id: 'cst', name: 'CST', [mark]: true }] as never });
      expect(marginTone(clearance({ id: 'cst', kind: 'tract' })), mark).toBe('warn');
      expect(marginTone(clearance({ id: 'cst', kind: 'tract', marginMm: -1, crossing: { count: 1, total: 10, inFile: 10 } })), mark).toBe('danger');
      expect(marginTone(clearance({}))).toBe('ok');
    }
    useCase.setState({ tractograms: [] });
  });
});

describe('a margin that is kept in the step', () => {
  const tube = (radius: number): Trajectory['corridor'] => ({ shape: 'cylinder', entry_radius_mm: radius, target_radius_mm: radius });
  const down = (x: number): Vec3[] => [[x, 0, 0], [x, 0, 70]];
  /** An artery of 1 mm radius, 3 mm beside the path */
  const ARTERY = icosphere(1, 3, [3, 0, 30]);
  const present = (): Trajectory => currentStage().trajectories.at(-1)!;
  /** Analyzes the path as it is now. */
  async function rows(): Promise<Clearance[]> {
    analyzeTrajectory(present(), currentStage());
    await vi.waitFor(() => {
      if (useAnalysis.getState().results[present().id]?.status !== 'ready') throw new Error('still running');
    }, { timeout: 20_000, interval: 5 });
    return useAnalysis.getState().results[present().id].structures;
  }
  const rowOf = async (id: string): Promise<Clearance> => (await rows()).find((c) => c.id === id)!;
  /** A path with this corridor or implant 3 mm beside the artery, and what its margin to a structure is kept as */
  const kept = async (id: string, change: Partial<Trajectory> = {}) => {
    addTrajectory({ name: 'Approach', points: down(0), ...change });
    return marginAsKept(present(), await rowOf(id));
  };

  it('has the figure of the panel, the path it belongs to, and what it was measured between', async () => {
    await openBench({ arteries: ARTERY });
    const margin = await kept('arteries', { corridor: tube(1.5) });
    expect(margin).toMatchObject({
      type: 'clearance', label: 'Margin of Approach to Arteries', unit: 'mm', basis: 'original', source: 'model', mesh_version_ids: ['arteries-v1'], mesh_transforms: [IDENTITY],
      trajectory_id: present().id, structure_id: 'arteries', trajectory_shape: { points: down(0), corridor: tube(1.5), implant: null },
    });
    expect(margin.value).toBeCloseTo(0.5, 1);
    // The line that is drawn for it is as long as the margin: from the wall of the corridor to the artery
    expect(dist(margin.points[0], margin.points[1])).toBeCloseTo(margin.value, 6);
    expect(margin.points[1][0]).toBeCloseTo(2, 1);
  });

  it('says in its label that the structure may not be in the right place, as the panel and the picture do', async () => {
    await openBench({ arteries: ARTERY });
    expect((await kept('arteries', { corridor: tube(1.5) })).label).toBe('Margin of Approach to Arteries');
    keepMargin(present(), await rowOf('arteries'));
    // Its series was moved since. What is kept says so as soon as it is brought up to date, with the same figure.
    putMesh({ ...findMesh('arteries')!, outdated: true, left_behind: true });
    const row = await rowOf('arteries');
    expect(marginAsKept(present(), row).label).toBe('Margin of Approach to Arteries (out of date)');
    expect(onlyRenamed(outdatedMargins(present(), [row], currentStage()), present(), [row], currentStage())).toBe(true);
    updateMargins(present(), [row]);
    expect(currentStage().measurements.map((m) => m.label)).toEqual(['Margin of Approach to Arteries (out of date)']);
  });

  it('says in its label when the corridor, the implant or the path itself meets the structure', async () => {
    await openBench({ arteries: ARTERY });
    const cut = await kept('arteries', { corridor: tube(3) });
    expect(cut.label).toBe('Corridor of Approach cuts into Arteries');
    expect(cut.value).toBeCloseTo(-1, 1);
    const electrode: Trajectory['implant'] = { kind: 'electrode', diameter_mm: 6, contacts: 4, contact_length_mm: 1.5, contact_spacing_mm: 0.5, tip_length_mm: 1 };
    expect((await kept('arteries', { implant: electrode })).label).toBe('Approach cuts into Arteries');
    // The panel gives no figure for it: how deep a corridor reaches into what its middle runs through is not known
    expect(await kept('arteries', { points: down(3), corridor: tube(3) })).toMatchObject({ label: 'Approach crosses Arteries', value: 0 });
    // Without a minus sign in front of zero
    const { value: free } = await kept('arteries');
    const touching = await kept('arteries', { corridor: tube(free + 0.02) });
    expect(touching.label).toBe('Corridor of Approach cuts into Arteries');
    expect(Object.is(touching.value, 0)).toBe(true);
  });

  it('says in its label what the panel says about the figure', async () => {
    const tracts = { cst: { lines: streamlines([fiber(0.3, 35), fiber(20, 35)]) }, arcuate: { lines: streamlines([fiber(12, 35), fiber(20, 35)]), inFile: 40_000 } };
    await openBench({ arteries: withoutFaces(ARTERY, (triangle) => triangle === 0), brainstem: icosphere(10, 3, [40, 0, 40]) }, { tracts, meshes: { brainstem: { source_method: 'estimated' } } });
    expect((await kept('arteries')).label).toBe('Margin of Approach to Arteries (open surface)');
    expect((await kept('brainstem')).label).toBe('Margin of Approach to Brainstem (estimated structure)');
    // A line that fibers pass within half a millimeter has a margin, and a conflict
    const cst = await kept('cst');
    expect(cst).toMatchObject({ label: 'Margin of Approach to cst (1 of 2 fibers pass through)', value: expect.closeTo(0.3, 5), mesh_version_ids: [], mesh_transforms: [], structure_id: 'cst' });
    expect((await kept('arcuate')).label).toBe('Margin of Approach to arcuate (2 of 40,000 fibers analyzed)');
    expect((await kept('arcuate', { corridor: tube(13) })).label).toBe('Corridor of Approach cuts into arcuate (1 of 2 fibers pass through; 2 of 40,000 fibers analyzed)');
  });

  it('is measured on the simulation when the step shows the structure changed', async () => {
    await openBench({ arteries: ARTERY });
    const transform = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1];
    showAs('arteries', { transform });
    expect(await kept('arteries')).toMatchObject({ basis: 'simulated', value: expect.closeTo(4, 1), mesh_transforms: [transform] });
  });

  it('stands in the step once, as long as neither the path nor the structure changes', async () => {
    await openBench({ arteries: ARTERY, veins: icosphere(1, 3, [0, 9, 50]) });
    addTrajectory({ name: 'Approach', points: down(0) });
    const other = currentStage().trajectories[0].id;
    const [first, vein] = [await rowOf('arteries'), await rowOf('veins')];
    expect(isMarginKept(present(), first, currentStage())).toBe(false);
    keepMargin(present(), first);
    keepMargin(present(), vein);
    expect(currentStage().measurements).toMatchObject([{ label: 'Margin of Approach to Arteries', trajectory_id: other }, { label: 'Margin of Approach to Veins' }]);
    expect(isMarginKept(present(), first, currentStage())).toBe(true);
    expect(outdatedMargins(present(), await rows(), currentStage())).toEqual([]);

    // Moved away from the artery, along the vein: that margin is what it was
    updateTrajectory(other, { points: down(-2) }, 'Move', false);
    const moved = await rowOf('arteries');
    expect(moved.marginMm).toBeCloseTo(4, 1);
    expect(isMarginKept(present(), moved, currentStage())).toBe(false);
    expect(outdatedMargins(present(), await rows(), currentStage()).map((m) => m.structure_id)).toEqual(['arteries', 'veins']);
    // Kept again it takes the place of the earlier one, which nobody could tell from it
    keepMargin(present(), moved);
    expect(currentStage().measurements.map((m) => [m.structure_id, m.value])).toEqual([['veins', vein.marginMm], ['arteries', moved.marginMm]]);
    expect(outdatedMargins(present(), await rows(), currentStage()).map((m) => m.structure_id)).toEqual(['veins']);

    // The same path name on another path, or a distance measured by hand, is not touched
    addTrajectory({ name: 'Approach', points: down(0) });
    expect(outdatedMargins(present(), await rows(), currentStage())).toEqual([]);
    keepMargin(present(), await rowOf('arteries'));
    expect(currentStage().measurements).toHaveLength(3);
  });

  it('has valid points where a bare line meets a surface that it does not run into, at any angle', async () => {
    const vein = icosphere(1, 3, [20, 0, 40]);
    await openBench({ arteries: withoutFaces(icosphere(1, 3, [0.1, 0.2, 30]), (triangle) => triangle === 0), veins: vein });
    // Through the open artery, and to a target on the surface of the closed vein, where a click puts it
    const across: Vec3[][] = [[[10, -20, 0], [-10, 20, 60]], [[-15.2, 7.3, 2], [15.4, -6.9, 58]], [[11.7, 13.1, -4], [-11.5, -12.7, 64]]];
    const onto = ([[0.3, -0.5, 0.81], [-0.62, 0.41, 0.67], [0.11, 0.93, -0.35]] as Vec3[]).map((d): Vec3[] => {
      const from = (mm: number): Vec3 => along([20, 0, 40], d, -mm);
      return [from(50), corridorClearance({ path: [from(3)], radii: [0] }, vein).pointB];
    });
    const lines = [...across.map((points) => ['arteries', points] as const), ...onto.map((points) => ['veins', points] as const)];
    for (const [id, points] of lines) {
      const margin = await kept(id, { points });
      expect(margin).toMatchObject({ label: id === 'arteries' ? 'Approach crosses Arteries (open surface)' : 'Approach crosses Veins', value: 0 });
      expect(margin.points.flat().every(Number.isFinite)).toBe(true);
      const row = await rowOf(id);
      keepMargin(present(), row);
      // As the server sends the plan back
      const stored = JSON.parse(JSON.stringify(currentStage())) as ReturnType<typeof currentStage>;
      for (const stage of [currentStage(), stored]) {
        expect(isMarginKept(present(), row, stage)).toBe(true);
        expect(outdatedMargins(present(), [row], stage)).toEqual([]);
      }
    }
  });

  it('is out of date once the path or the surface is another or lies elsewhere, as a report says, also when the figure is the same', async () => {
    const far = (x: number) => mergeMeshes([ARTERY, icosphere(1, 3, [x, 0, 30])]);
    const meshes = await openBench({ arteries: far(40) });
    addTrajectory({ name: 'Approach', points: down(0), corridor: tube(1.5) });
    const first = await rowOf('arteries');
    keepMargin(present(), first);
    const changes: [string, () => unknown][] = [
      ['the target lies deeper', () => updateTrajectory(present().id, { points: [[0, 0, 0], [0, 0, 80]] }, 'Move', false)],
      ['the entry lies further out', () => updateTrajectory(present().id, { points: [[0, 0, -2], [0, 0, 80]] }, 'Move', false)],
      ['a bend on the line', () => updateTrajectory(present().id, { points: [[0, 0, -2], [0, 0, 50], [0, 0, 80]] }, 'Move', false)],
      ['a new surface that differs far from the path', async () => {
        await meshes.put('arteries-v2', far(44));
        showAs('arteries', { version_id: 'arteries-v2' });
      }],
      // The line to the closest point is its axis, so the artery comes to lie in its own place.
      ['the same surface, given half a turn', () => showAs('arteries', { transform: [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 60, 1] })],
    ];
    for (const [name, change] of changes) {
      await change();
      const row = await rowOf('arteries');
      expect(row.marginMm, name).toBeCloseTo(first.marginMm, 6);
      expect(isMarginKept(present(), row, currentStage()), name).toBe(false);
      expect(outdatedMargins(present(), [row], currentStage()), name).toEqual(currentStage().measurements);
      updateMargins(present(), [row]);
      expect(currentStage().measurements, name).toMatchObject([{ value: row.marginMm, trajectory_shape: { points: present().points }, mesh_version_ids: [currentStage().objects[0].version_id], mesh_transforms: [currentStage().objects[0].transform] }]);
      expect(isMarginKept(present(), row, currentStage()), name).toBe(true);
      expect(outdatedMargins(present(), [row], currentStage()), name).toEqual([]);
    }
  });

  it('is brought up to date in one step, or stays as it is when the path is not compared with the structure now', async () => {
    await openBench({ arteries: ARTERY, veins: icosphere(1, 3, [0, 9, 50]) });
    addTrajectory({ name: 'Approach', points: down(0) });
    for (const id of ['arteries', 'veins']) keepMargin(present(), await rowOf(id));
    const before = currentStage().measurements;
    updateTrajectory(present().id, { points: down(-2) }, 'Move', false);
    // The veins take no part this time
    const after = (await rows()).filter((c) => c.id === 'arteries');
    expect(outdatedMargins(present(), after, currentStage())).toHaveLength(2);
    updateMargins(present(), after);
    expect(currentStage().measurements).toMatchObject([{ id: before[0].id, structure_id: 'arteries', value: expect.closeTo(4, 1), trajectory_shape: { points: down(-2) } }, before[1]]);
    expect(outdatedMargins(present(), after, currentStage())).toEqual([before[1]]);
    expect(undo()).toBe('Update kept margins');
    expect(currentStage().measurements).toEqual(before);
    expect(undo()).toBe('Move');
    expect(undo()).toBe('Keep margin to Veins');
  });

  it('keeps the name that a person gave it, but none that no longer fits', async () => {
    await openBench({ arteries: ARTERY, veins: icosphere(1, 3, [0, 9, 50]) });
    addTrajectory({ name: 'Approach', points: down(0), corridor: tube(1.5) });
    for (const id of ['arteries', 'veins']) keepMargin(present(), await rowOf(id));
    const label = 'Closest to M1, see note 3';
    changeStage('Rename measurement', (stage) => ({ ...stage, measurements: stage.measurements.map((m) => (m.structure_id === 'arteries' ? { ...m, label } : m)) }));
    expect(isMarginKept(present(), await rowOf('arteries'), currentStage())).toBe(true);
    // Now the corridor reaches both
    updateTrajectory(present().id, { points: [[0, 0, 0], [0, 7, 70]], corridor: tube(4) }, 'Move', false);
    updateMargins(present(), await rows());
    const labels = () => Object.fromEntries(currentStage().measurements.map((m) => [m.structure_id, [m.label, m.value < 0]]));
    expect(labels()).toEqual({ arteries: [label, true], veins: ['Corridor of Approach cuts into Veins', true] });
    // Kept by hand in place of the earlier one, and updated once more
    updateTrajectory(present().id, { points: down(-1) }, 'Move', false);
    keepMargin(present(), await rowOf('arteries'));
    expect(labels()).toMatchObject({ arteries: [label, true] });
    updateTrajectory(present().id, { corridor: tube(1) });
    updateMargins(present(), await rows());
    expect(labels()).toEqual({ arteries: [label, false], veins: ['Margin of Approach to Veins', false] });
  });

  it('holds while only the structure is missing, not once the path is another', async () => {
    await openBench({ arteries: ARTERY });
    addTrajectory({ name: 'Approach', points: down(0), corridor: tube(1) });
    keepMargin(present(), await rowOf('arteries'));
    expect(outdatedMargins(present(), [], currentStage())).toEqual([]);
    updateTrajectory(present().id, { corridor: tube(1.5) });
    expect(outdatedMargins(present(), [], currentStage())).toEqual(currentStage().measurements);
  });
});
