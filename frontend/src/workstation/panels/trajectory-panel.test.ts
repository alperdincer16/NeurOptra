import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StructureInfo, Trajectory, Vec3 } from '@/lib/api/types';
import { createGeometryEngine } from '@/lib/geometry/engine';
import type { MeshData } from '@/lib/geometry/mesh';
import { box, icosphere, translated, tube, withoutFaces } from '@/lib/geometry/testing/shapes';
import { analysisKey, analyzeTrajectory, useAnalysis } from '../state/analysis';
import { fiber, markCritical, openBench, resetBench, showAs, streamlines } from '../state/analysis.fixtures';
import { findMesh, putMesh, useCase } from '../state/case';
import { keepMargin, updateMargins } from '../state/margins';
import { updateTrajectory } from '../state/objects';
import { changeStage, currentStage } from '../state/plan';
import { resetView, setView } from '../state/view';
import { markupOf, wordsOf } from './panel.fixtures';
import { TrajectoryPanel } from './trajectory-panel';

// A workstation without a browser: see state/analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

beforeEach(() => {
  resetBench();
  resetView();
});

const LINE: Trajectory['corridor'] = { shape: 'none', entry_radius_mm: 8, target_radius_mm: 5 };
const planned = (change: Partial<Trajectory> & Pick<Trajectory, 'id' | 'points'>): Trajectory =>
  ({ name: change.id, purpose: 'surgical', color: '#ffffff', visible: true, preferred: false, corridor: LINE, implant: null, notes: '', created_at: '', ...change });

/** What the panel of the first path of the step shows now */
const panel = (): string => markupOf(createElement(TrajectoryPanel, { trajectory: currentStage().trajectories[0] }));
/** Analyzes the paths of the step as the workstation does, and returns what the panel of the first one shows then. */
async function analyzed(): Promise<string> {
  const { trajectories } = currentStage();
  for (const path of trajectories) analyzeTrajectory(path, currentStage());
  await vi.waitFor(() => {
    if (trajectories.some((path) => useAnalysis.getState().results[path.id]?.status === 'running')) throw new Error('still running');
  }, { timeout: 20_000, interval: 5 });
  return panel();
}
/** The same after these paths were put into the step */
function panelOf(...paths: Trajectory[]): Promise<string> {
  changeStage('Plan', (stage) => ({ ...stage, trajectories: paths }));
  setView({ selectedTrajectory: paths[0].id });
  return analyzed();
}
/** The row of a table that starts with this name, as markup */
const rowOf = (markup: string, name: string): string => markup.match(/<tr[\s\S]*?<\/tr>/g)!.find((row) => wordsOf(row).startsWith(name))!;

describe('a screw and the spinal canal', () => {
  /** 16 mm wide, along z */
  const canal = translated(tube(8, 80, 64, 40, true), [0, 0, -40]);
  /** A screw of 6.5 x 45 mm that crosses it, with its axis so far beside the middle of the canal */
  const screw = (beside: number): Trajectory => planned({
    id: 'Screw', purpose: 'screw', points: [[beside, -22.5, 0], [beside, 22.5, 0]] satisfies Vec3[],
    implant: { kind: 'screw', diameter_mm: 6.5, length_mm: 45, head_diameter_mm: 13, head_length_mm: 14 },
  });
  /** One that points at it and ends so far in front of its wall, with its axis so far beside the middle */
  const before = (gap: number, beside = 0): Trajectory => {
    const tip = -Math.sqrt(8 ** 2 - beside ** 2) - gap;
    return { ...screw(beside), points: [[beside, tip - 45, 0], [beside, tip, 0]] };
  };
  let bone: MeshData;
  const said = async (path: Trajectory, spinal_canal = canal): Promise<string> => {
    bone ??= await createGeometryEngine().boolean(box([80, 140, 40]), translated(tube(8.05, 80, 64, 40, true), [0, 0, -40]), 'subtract');
    resetBench();
    await openBench({ spinal_canal, vertebra_l4: bone });
    return wordsOf(await panelOf(path));
  };

  it('gives a depth only while the axis stays outside the canal', async () => {
    // The axis passes the wall of the canal 1 mm outside of it: the shaft of 3.25 mm radius reaches 2.25 mm in
    expect(await said(screw(9))).toMatch(/Enters the canal Spinal_canal: the screw reaches 2\.[23] mm into it\./);
  });

  it('gives no depth once the axis runs through the canal: the shaft reaches further than its own radius', async () => {
    // It really reaches 4.25, 7.25 and 8 mm into the canal
    for (const beside of [7, 4, 0]) {
      const text = await said(screw(beside));
      expect(text).toContain('Enters the canal Spinal_canal: the screw passes through it.');
      expect(text).not.toMatch(/reaches/);
      expect(text).not.toMatch(/3\.[23] mm/);
    }
  });

  it('does not enter the canal while its tip ends in front of it', async () => {
    for (const gap of [3, 2, 1, 0.5]) {
      const text = await said(before(gap));
      expect(text, `${gap} mm`).toContain(`Margin to the canal ${gap.toFixed(1)} mm`);
      expect(text, `${gap} mm`).toContain('grade A');
      expect(text, `${gap} mm`).not.toMatch(/Enters the canal|reaches|Conflict/);
    }
  });

  it('gives no depth where only the edge of its tip reaches in, or where the shaft takes up a whole nerve', async () => {
    // The axis ends 1 mm in front of the wall, which curves towards the tip on one side of it
    const edge = await said(before(1, 6));
    expect(edge).toContain('Enters the canal Spinal_canal: the tip of the screw reaches into it.');
    // Nerves of 2 mm, all or most of them inside the shaft of 6.5 mm
    const nerve = translated(tube(1, 60, 32, 30, true), [0, 0, -30]);
    for (const beside of [1.05, 2]) expect(await said(screw(beside), nerve), `${beside} mm`).toContain('Enters the canal Spinal_canal: the screw passes through it.');
    // Never deeper than the nerve is thick
    expect(await said(screw(3), nerve)).toMatch(/the screw reaches 1\.[23] mm into it\./);
  });
});

describe('the structures near a path', () => {
  const down = (x: number): Vec3[] => [[x, 0, 0], [x, 0, 70]];
  const ARTERY = icosphere(1, 3, [3, 0, 30]);

  it('are marked when their surface is open, and then never have the color for all right', async () => {
    // The first path runs wholly inside an open brainstem, the second one far outside
    await openBench({ brainstem: withoutFaces(icosphere(60, 3, [0, 0, 35]), (triangle) => triangle === 0), veins: icosphere(1, 3, [0, 20, 30]) });
    const markup = await panelOf(planned({ id: 'Inside', points: [[0, 0, 20], [0, 0, 50]] }), planned({ id: 'Outside', points: down(100) }));
    const stem = rowOf(markup, 'Brainstem');
    expect(wordsOf(stem)).toMatch(/^Brainstem open surface 4\d\.\d/);
    expect(stem).toContain('text-warn');
    expect(stem).not.toContain('text-ok');
    expect(rowOf(markup, 'Veins')).toContain('text-ok');
    expect(wordsOf(markup)).toContain('The surface of Brainstem is open, so what lies inside it cannot be determined.');
    // Beside other paths too, also where another structure is the nearest one
    for (const [name, nearest] of [['Inside', 'Veins'], ['Outside', 'Brainstem']]) {
      const compared = rowOf(markup, name);
      expect(wordsOf(compared)).toContain('open surface');
      expect(compared).toContain('text-warn');
      expect(compared).not.toContain('text-ok');
      expect(compared).toContain(`Closest: ${nearest}. The surface of Brainstem is open`);
    }
  });

  it('are marked when they are estimated, outside of the button with their name', async () => {
    await openBench({ arteries: ARTERY, brainstem: icosphere(5, 3, [40, 0, 30]) }, { meshes: { brainstem: { source_method: 'estimated' }, arteries: { source_method: 'automated' } } });
    const markup = await panelOf(planned({ id: 'T', points: down(0) }));
    const stem = rowOf(markup, 'Brainstem');
    expect(wordsOf(stem)).toMatch(/^Brainstem Estimated 35\.\d/);
    expect(wordsOf(stem.match(/<button[\s\S]*?<\/button>/)![0])).toBe('Brainstem');
    expect(wordsOf(rowOf(markup, 'Arteries'))).not.toContain('Estimated');
  });

  it('are called by the names they have now', async () => {
    await openBench({ veins: icosphere(2, 3, [0, 0, -20]), arteries: ARTERY, brainstem: ARTERY }, { gone: ['brainstem'], tracts: { cst: { lines: streamlines([fiber(9, 35)]) } } });
    await panelOf(planned({ id: 'T', points: down(0) }), planned({ id: 'U', points: down(1) }));
    putMesh({ ...findMesh('veins')!, name: 'Sylvian vein' });
    putMesh({ ...findMesh('arteries')!, name: 'Left MCA' });
    putMesh({ ...findMesh('brainstem')!, name: 'Pons' });
    useCase.setState((s) => ({ tractograms: s.tractograms.map((t) => ({ ...t, name: 'Left CST' })) }));
    const markup = panel();
    const text = wordsOf(markup);
    expect(text).toContain('through Sylvian vein');
    expect(text).toContain('In front of the entry point: Sylvian vein.');
    expect(text).toContain('Not checked: Pons');
    expect(rowOf(markup, 'Left MCA')).toBeDefined();
    expect(rowOf(markup, 'Left CST')).toBeDefined();
    expect(markup).toContain('Closest: Left MCA');
    expect(text).not.toMatch(/Veins|Arteries|Brainstem|cst/);
  });

  it('can be kept with their margins, as long as these are of the path itself', async () => {
    await openBench({ arteries: ARTERY, veins: icosphere(1, 3, [0, 20, 30]) });
    const first = await panelOf(planned({ id: 'T', points: down(0) }));
    expect(rowOf(first, 'Arteries')).toContain('aria-label="Keep in this step"');
    const { structures } = useAnalysis.getState().results.T;
    keepMargin(currentStage().trajectories[0], structures.find((s) => s.id === 'arteries')!);
    const kept = panel();
    expect(rowOf(kept, 'Arteries')).toContain('aria-label="Kept in this step"');
    expect(rowOf(kept, 'Veins')).toContain('aria-label="Keep in this step"');
    expect(wordsOf(kept)).not.toContain('out of date');

    // While a corridor is being sized the margins count from its walls. It is not part of the plan yet.
    setView({ tool: 'corridor' });
    analyzeTrajectory({ ...currentStage().trajectories[0], corridor: { shape: 'cylinder', entry_radius_mm: 1, target_radius_mm: 1 } }, currentStage());
    await vi.waitFor(() => expect(useAnalysis.getState().results.T.status).toBe('ready'), { timeout: 20_000, interval: 5 });
    expect(panel()).not.toMatch(/Keep in this step|Kept in this step/);
    setView({ tool: 'navigate' });

    // The path is moved: what was kept no longer holds
    updateTrajectory('T', { points: down(-2) });
    expect(panel()).not.toMatch(/Keep in this step|Kept in this step/);
    const moved = await analyzed();
    expect(rowOf(moved, 'Arteries')).toContain('aria-label="Keep in this step"');
    expect(wordsOf(moved)).toContain('1 kept margin is out of date');
    useCase.setState({ readOnly: true });
    expect(panel()).not.toMatch(/Keep in this step|Kept in this step|Update/);
  });

  it('are named when a kept margin cannot be brought up to date, because the path is not compared with them now', async () => {
    const meshes = await openBench({ arteries: ARTERY, brain: icosphere(40, 3, [0, 0, 120]) });
    markCritical(['arteries']);
    await panelOf(planned({ id: 'T', points: down(0) }));
    const path = () => currentStage().trajectories[0];
    const rows = () => useAnalysis.getState().results.T.structures;
    for (const structure of rows()) keepMargin(path(), structure);
    showAs('brain', { visible: false });
    updateTrajectory('T', { points: down(-2) });
    const cannot = 'Cannot be updated: Brain. It is hidden or no longer in this step. Show it, or delete the measurement.';
    const both = await analyzed();
    expect(wordsOf(both)).toContain('2 kept margins are out of date');
    expect(wordsOf(both)).toContain(cannot);
    expect(both).toContain('>Update<');
    updateMargins(path(), rows());
    const one = panel();
    expect(wordsOf(one)).toContain('1 kept margin is out of date');
    expect(wordsOf(one)).toContain(cannot);
    expect(one).not.toContain('>Update<');

    // Shown again, but with a surface that nobody has: the notice above the table gives the reason
    showAs('brain', { visible: true, version_id: 'brain-v2' });
    const missing = await analyzed();
    expect(wordsOf(missing)).toContain('Not checked: Brain');
    expect(wordsOf(missing)).toContain('1 kept margin is out of date');
    expect(missing).not.toMatch(/Cannot be updated|>Update</);
    await meshes.put('brain-v2', icosphere(40, 3, [0, 0, 121]));
    const there = await analyzed();
    expect(there).toContain('>Update<');
    expect(there).not.toContain('Cannot be updated');
    updateMargins(path(), rows());
    expect(panel()).not.toContain('out of date');
  });

  it('say nothing of a conflict that was found before the path or the anatomy was changed', async () => {
    await openBench({ arteries: ARTERY });
    const paths = [planned({ id: 'First', points: down(3) }), planned({ id: 'Second', points: down(30) })];
    const found = await panelOf(...paths);
    expect(wordsOf(found)).toContain('Conflict with arteries');
    expect(wordsOf(rowOf(found, 'First'))).toBe('First 70.0 crosses 1');
    expect(found).not.toMatch(/Calculating|opacity-55/);

    updateTrajectory('First', { points: [[40, 0, 0], [40, 0, 60]] });
    const waiting = panel();
    expect(waiting).not.toContain('Conflict with');
    expect(waiting).toContain('aria-label="Calculating"');
    expect(waiting).toContain('opacity-55'); // the row of before
    expect(wordsOf(waiting)).toContain('Length 60.0 mm');
    expect(wordsOf(rowOf(waiting, 'First'))).toBe('First 60.0 …');
    const moved = await analyzed();
    expect(wordsOf(rowOf(moved, 'First'))).toMatch(/^First 60\.0 3\d\.\d 0$/);
    expect(moved).not.toMatch(/Calculating|opacity-55|Conflict with/);

    // The structure is moved into the way of both
    showAs('arteries', { transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 37, 0, 0, 1] });
    expect(wordsOf(rowOf(panel(), 'Second'))).toBe('Second 70.0 …');
    const [path] = currentStage().trajectories;
    useAnalysis.setState((s) => ({ results: { ...s.results, First: { ...s.results.First, key: analysisKey(path, currentStage()), status: 'error', error: 'There is not enough memory.' } } }));
    const failed = panel();
    expect(wordsOf(failed)).toContain('The margins could not be measured There is not enough memory. Try again');
    expect(failed).not.toMatch(/Calculating|show the closest point/);
    expect(wordsOf(rowOf(failed, 'First'))).toBe('First 60.0 failed');
    expect(wordsOf(rowOf(await analyzed(), 'Second'))).toMatch(/^Second 70\.0 [\d.]+ 0$/);
  });

  it('are measured from the line, the corridor or the implant, and the panel says from which', async () => {
    await openBench({ arteries: ARTERY });
    const text = async (change: Partial<Trajectory>) => wordsOf(await panelOf(planned({ id: 'T', points: down(20), ...change })));
    expect(await text({})).toContain('Smallest distance between the path and each surface.');
    expect(await text({ corridor: { ...LINE, shape: 'cylinder' } })).toContain('Smallest distance between the wall of the corridor and each surface. A corridor starts in front of the entry');
    const electrode = { kind: 'electrode', diameter_mm: 1.3, contacts: 8, contact_length_mm: 2, contact_spacing_mm: 1.5, tip_length_mm: 1.5 } as const;
    expect(await text({ purpose: 'electrode', implant: electrode })).toContain('Smallest distance between the surface of the electrode and each structure.');
  });

  it('are not all that matters: what the model does not have is named', async () => {
    const known = (key: string, label: string, critical = true, region: StructureInfo['region'] = 'cranial') => ({ key, label, critical, region }) as StructureInfo;
    await openBench({ arteries: ARTERY }, { hidden: ['arteries'] });
    useCase.setState({ structures: [known('brain', 'Brain', false), known('arteries', 'Arteries'), known('venous_sinuses', 'Dural venous sinuses'), known('white_matter_tracts', 'White matter tracts'), known('spinal_cord', 'Spinal cord', true, 'spinal')] });
    const path = planned({ id: 'T', points: down(20) });
    expect(wordsOf(await panelOf(path))).toContain('Not part of the model: dural venous sinuses, white matter tracts. Nothing is known about their distance.');
    useCase.setState({ tractograms: [{ id: 'cst', name: 'CST' }] as never });
    expect(wordsOf(panel())).toContain('Not part of the model: dural venous sinuses. Nothing');
    putMesh({ ...findMesh('arteries')!, structure: 'venous_sinuses' });
    expect(wordsOf(panel())).toContain('Not part of the model: arteries. Nothing');
    useCase.setState({ structures: [known('venous_sinuses', 'Dural venous sinuses')], tractograms: [] });
    expect(wordsOf(panel())).not.toContain('Not part of the model');
    useCase.setState({ structures: [] });
  });

  it('to a tract whose place is not known say so, and are never in the color for all right', async () => {
    const lines = streamlines([fiber(20, 0)]);
    await openBench({}, { tracts: { cst: { lines } } });
    const known = await panelOf(planned({ id: 'T', points: down(0) }), planned({ id: 'U', points: down(1) }));
    expect(rowOf(known, 'cst')).toContain('text-ok');
    expect(wordsOf(known)).not.toMatch(/Not aligned|place in doubt/);
    useCase.setState((s) => ({ tractograms: s.tractograms.map((tract) => ({ ...tract, unaligned: true })) }));
    const markup = panel();
    expect(wordsOf(rowOf(markup, 'cst'))).toMatch(/^cst Not aligned 1 fibers?, none pass through \d\d\.\d$/);
    expect(rowOf(markup, 'cst')).toContain('text-warn');
    // The paths side by side: both margins are to this tract
    expect(wordsOf(markup).match(/place in doubt/g)).toHaveLength(2);
    expect(markup.match(/<tr[\s\S]*?<\/tr>/g)!.join('')).not.toContain('text-ok');
  });

  it('that were kept follow a new name of the path or the structure, unless a person has named them', async () => {
    await openBench({ arteries: ARTERY });
    await panelOf(planned({ id: 'T', points: down(0) }));
    const path = () => currentStage().trajectories[0];
    const rows = () => useAnalysis.getState().results.T.structures.map((row) => ({ ...row, name: findMesh(row.id)!.name }));
    const label = () => currentStage().measurements[0].label;
    keepMargin(path(), rows()[0]);
    expect(label()).toBe('Margin of T to Arteries');
    updateTrajectory('T', { name: 'Left pterional' });
    putMesh({ ...findMesh('arteries')!, name: 'Left MCA' });
    const renamed = panel();
    expect(wordsOf(renamed)).toContain('1 kept margin has an earlier name');
    expect(wordsOf(renamed)).not.toContain('out of date');
    expect(renamed).toContain('>Update<');
    updateMargins(path(), rows());
    expect(label()).toBe('Margin of Left pterional to Left MCA');
    expect(panel()).not.toMatch(/earlier name|out of date|>Update</);

    changeStage('Rename', (stage) => ({ ...stage, measurements: stage.measurements.map((m) => ({ ...m, label: 'Room beside the M1' })) }));
    updateTrajectory('T', { name: 'Right pterional' });
    expect(panel()).not.toMatch(/earlier name|out of date|>Update</);
    updateTrajectory('T', { points: down(-2) });
    expect(wordsOf(await analyzed())).toContain('1 kept margin is out of date');
    updateMargins(path(), rows());
    expect(label()).toBe('Room beside the M1');
  });
});
