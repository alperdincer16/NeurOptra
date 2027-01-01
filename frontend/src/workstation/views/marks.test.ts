import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Plan, Trajectory, Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { icosphere, withoutFaces } from '@/lib/geometry/testing/shapes';
import { IDENTITY, translation } from '@/lib/vec';
import { ViewProjection } from '../engine/camera';
import { withCorridor } from '../state/access';
import { analyzeTrajectory, useAnalysis, type TrajectoryAnalysis } from '../state/analysis';
import { fiber, markCritical, openBench, resetBench, showAs, streamlines } from '../state/analysis.fixtures';
import { useCase } from '../state/case';
import { addTrajectory, updateTrajectory } from '../state/objects';
import { changeData, changeStage, currentStage, openPlan, planData } from '../state/plan';
import { insertStage } from '../state/plan-data';
import { setOptions } from '../state/tool-options';
import { resetView, setView, view } from '../state/view';
import { queueAnalysis } from '../state/workspace';
import { HOLD_SECONDS, MOVE_SECONDS, player } from '../timeline/player';
import { frameAt, type VideoSpec } from '../timeline/recorder';
import { takenOn } from '../tools/measured';
import { sidesOfNames } from './marks';
import { ScenePane, type SceneSource } from './scene-pane';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

interface Drawn { labels: { text: string; color: string }[]; dashes: { color: string; points: { x: number; y: number }[] }[] }
/** What a pane, or a picture of a step, shows over the anatomy: every text with the color of its plate, and every dashed line. */
function drawn(source: SceneSource | null = null): Drawn {
  const out: Drawn = { labels: [], dashes: [] };
  let path: { x: number; y: number }[] = [];
  let dash: number[] = [];
  const target: Record<string, unknown> = {
    canvas: {},
    measureText: (text: string) => ({ width: text.length * 6 }),
    beginPath: () => (path = []),
    moveTo: (x: number, y: number) => path.push({ x, y }),
    lineTo: (x: number, y: number) => path.push({ x, y }),
    setLineDash: (next: number[]) => (dash = next),
    stroke: () => dash.length && out.dashes.push({ color: String(target.strokeStyle), points: path }),
    fillText: (text: string) => out.labels.push({ text, color: String(target.strokeStyle) }),
  };
  const ctx = new Proxy(target, { get: (t, key: string) => (key in t ? t[key] : () => undefined), set: (t, key: string, value) => ((t[key] = value), true) });
  // Without a page around it: the constructor needs a document and a graphics card, the drawing of marks does not.
  const pane = Object.assign(Object.create(ScenePane.prototype) as object, { width: 900, height: 600, source }) as unknown as { drawOverlay(ctx: unknown): void };
  pane.drawOverlay(ctx);
  return out;
}
/** A picture of a step, as report figures, exported pictures and the frames of a video are drawn */
const picture = (stage: SceneSource['stage'], objects = stage.objects): SceneSource => ({ label: '', stage, camera: view().camera, objects });
/** Everything that is said about the artery */
const said = (source: SceneSource | null = null): string[] => drawn(source).labels.map((label) => label.text).filter((text) => /arter/i.test(text));

const path = (): Trajectory => currentStage().trajectories.find((t) => t.id === view().selectedTrajectory)!;
const settled = async (id = path().id): Promise<TrajectoryAnalysis> => {
  await vi.waitFor(() => expect(useAnalysis.getState().results[id]?.status).toBe('ready'), { timeout: 20_000, interval: 5 });
  return useAnalysis.getState().results[id];
};
/** The path of the active step is compared with what the step shows, as the workstation does it after every change. */
const analyze = async (): Promise<TrajectoryAnalysis> => {
  analyzeTrajectory(withCorridor(path(), view().tool), currentStage());
  return settled();
};

/** An artery of 1 mm radius, 24.5 mm to the left of the midline */
const ARTERY: Vec3 = [-24.5, 0, 40];
const down = (x: number): Vec3[] => [[x, 0, 80], [x, 0, 0]];

beforeEach(async () => {
  resetBench();
  resetView();
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  await openBench({ skin: icosphere(100, 3), arteries: icosphere(1, 3, ARTERY) });
  markCritical(['arteries']);
  setView({ camera: { position: [0, -500, 40], target: [0, 0, 40], up: [0, 0, 1], fov: 28, orthographic: false, orthoHeight: 250 } });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('distances to critical structures', () => {
  /** "First idea" runs through the artery. The step after it, made from it and active, has the same path 15.5 mm to the side. */
  const twoIdeas = () => {
    const first = currentStage().id;
    const { id } = addTrajectory({ points: down(ARTERY[0]) });
    changeData('Add step', (data) => insertStage(data, first, 'Safer path', 'trajectory'));
    updateTrajectory(id, { points: down(-40) });
    const [before, after] = planData().stages;
    expect(before.trajectories[0].id).toBe(after.trajectories[0].id);
    expect(currentStage()).toBe(after);
    return { before, after };
  };

  it('stand on the active step and on pictures of it once they are known', async () => {
    const { after } = twoIdeas();
    expect(said()).toEqual([]);
    // As the workstation starts it, a moment after a change
    queueAnalysis();
    await settled();
    expect(said()).toEqual(['Arteries 14.5 mm']);
    expect(said(picture(after))).toEqual(['Arteries 14.5 mm']);
    expect(drawn().dashes).toHaveLength(1);
  });

  it('do not stand on another step: beside the active one, in a figure of a report, or in a video', async () => {
    const { before, after } = twoIdeas();
    await analyze();
    for (const source of [{ label: before.name, stage: before }, picture(before)]) {
      expect(said(source)).toEqual([]);
      expect(drawn(source).dashes).toEqual([]);
    }
    const video: VideoSpec = { kind: 'plan', stages: planData().stages, camera: view().camera, width: 1280, height: 720, seconds: 8, speed: 1, marks: true, background: '#000000' };
    const rest = (step: number) => frameAt(video, step * (HOLD_SECONDS + MOVE_SECONDS) + HOLD_SECONDS / 2);
    expect(rest(0)).toMatchObject({ stage: { id: before.id }, marks: true });
    expect(said(picture(rest(0).stage))).toEqual([]);
    expect(rest(1)).toMatchObject({ stage: { id: after.id }, marks: true });
    expect(said(picture(rest(1).stage))).toEqual(['Arteries 14.5 mm']);
  });

  it('do not stand on a step of another plan that has the same ids', async () => {
    const { after } = twoIdeas();
    await analyze();
    // A branched plan keeps the ids of its steps and paths.
    const branched = structuredClone(planData());
    for (const stage of branched.stages) expect(said({ label: `Plan 2: ${stage.name}`, stage })).toEqual([]);
    expect(said()).toEqual(['Arteries 14.5 mm']);
    // It is opened, and in it the active step has the path through the artery.
    branched.stages[1].trajectories[0].points = down(ARTERY[0]);
    openPlan({ id: 'plan-2', case_id: 'case', name: 'Plan 2', description: null, approach: null, revision: 1, is_preferred: false, updated_at: '', data: branched } as Plan, useCase.getState().meshes);
    expect(currentStage()).toMatchObject({ id: after.id, trajectories: [{ id: view().selectedTrajectory }] });
    expect(said()).toEqual([]);
    await analyze();
    expect(said()).toEqual(['passes through Arteries']);
  });

  it('wait for the analysis of the step after a change of step', async () => {
    const { before, after } = twoIdeas();
    await analyze();
    player.show(before.id);
    expect(currentStage().id).toBe(before.id);
    // The result of the step before is still in the store, and it is carried along while the new one is computed.
    expect(said()).toEqual([]);
    const running = analyze();
    expect(useAnalysis.getState().results[path().id]).toMatchObject({ status: 'running', structures: expect.arrayContaining([expect.objectContaining({ id: 'arteries', distanceMm: expect.closeTo(14.5, 1) })]) });
    expect(said()).toEqual([]);
    await running;
    expect(said()).toEqual(['passes through Arteries']);
    expect(said({ label: after.name, stage: after })).toEqual([]);
    player.show(after.id);
    expect(said()).toEqual([]);
  });

  it('do not stay when the path or what it is compared with has changed', async () => {
    const { after } = twoIdeas();
    const { id } = path();
    const back = () => updateTrajectory(id, { points: after.trajectories[0].points });
    await analyze();
    const known = ['Arteries 14.5 mm'];
    expect(said()).toEqual(known);
    updateTrajectory(id, { points: down(-30) });
    expect(said()).toEqual([]);
    back();
    expect(said()).toEqual(known);
    showAs('arteries', { transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 9, 0, 0, 1] });
    expect(said()).toEqual([]);
    showAs('arteries', { transform: after.objects[1].transform });
    expect(said()).toEqual(known);
    markCritical(['arteries', 'skin']);
    expect(said()).toEqual([]);
    markCritical(['arteries']);
    expect(said()).toEqual(known);
    // A new name or note changes nothing about the geometry.
    changeData('Rename', (data) => ({ ...data, stages: data.stages.map((stage) => ({ ...stage, notes: 'Mine' })) }));
    expect(said()).toEqual(known);
  });

  it('count from the corridor that is being sized only where that corridor is shown', async () => {
    twoIdeas();
    setOptions('corridor', { shape: 'cylinder', entryMm: 20 });
    setView({ tool: 'corridor' });
    await analyze();
    expect(said()).toEqual(['Arteries 4.5 mm']);
    // The step itself has a bare line, and so has its picture.
    expect(said(picture(currentStage()))).toEqual([]);
    setView({ tool: 'navigate' });
    expect(said()).toEqual([]);
  });
});

describe('the figure of a measurement', () => {
  const measured = (surfaces: string[]) =>
    changeStage('Measure', (stage) => ({
      ...stage,
      measurements: [{ id: 'm1', created_at: '', type: 'distance', label: 'Skin to artery', value: 75.5, unit: 'mm', points: [[-100, 0, 40], ARTERY], basis: 'original', source: 'model', ...takenOn(stage.objects.filter((o) => surfaces.includes(o.mesh_id))) }],
    }));
  const labelled = (source: SceneSource | null = null) => drawn(source).labels.map((label) => label.text).filter((text) => text.startsWith('Skin to artery'));

  it('stands alone while the step shows what it was taken on, and says so when it does not', () => {
    measured(['skin', 'arteries']);
    expect(labelled()).toEqual(['Skin to artery: 75.5 mm']);
    const before = currentStage();
    showAs('arteries', { transform: translation([-10, 0, 0]) });
    expect(labelled()).toEqual(['Skin to artery: 75.5 mm (out of date)']);
    expect(labelled(picture(currentStage()))).toEqual(['Skin to artery: 75.5 mm (out of date)']);
    // Beside it, a step that still shows the artery where it was
    expect(labelled(picture(before))).toEqual(['Skin to artery: 75.5 mm']);
    showAs('arteries', { transform: IDENTITY });
    expect(labelled()).toEqual(['Skin to artery: 75.5 mm']);
    showAs('arteries', { version_id: 'arteries-v2' });
    expect(labelled()).toEqual(['Skin to artery: 75.5 mm (out of date)']);
  });

  it('is only in doubt when nothing tells whether a structure was moved before or after', () => {
    measured(['arteries']);
    changeStage('As stored earlier', (stage) => ({ ...stage, measurements: stage.measurements.map(({ mesh_transforms: _, ...m }) => ({ ...m, basis: 'simulated' as const })) }));
    showAs('arteries', { transform: translation([-10, 0, 0]) });
    expect(labelled()).toEqual(['Skin to artery: 75.5 mm (may be out of date)']);
  });
});

describe('the names of entry and target on a slice', () => {
  const at = (...xs: number[]) => xs.map((x) => ({ x, y: 100 }));

  it('stand on opposite sides, away from the path', () => {
    expect(sidesOfNames(at(100, 160), 500)).toEqual(['left', 'right']);
    expect(sidesOfNames(at(160, 100), 500)).toEqual(['right', 'left']);
    // Straight toward the viewer, or straight down: both ends are in one place, or above each other.
    expect(sidesOfNames(at(100, 100), 500)).toEqual(['left', 'right']);
  });

  it('follow the first and the last part of a path with a bend', () => {
    expect(sidesOfNames(at(100, 60, 200), 500)).toEqual(['right', 'right']);
  });

  it('change sides at the edge of the view', () => {
    expect(sidesOfNames(at(20, 480), 500)).toEqual(['right', 'left']);
  });
});

describe('the words and the color of a distance', () => {
  const [RED, AMBER, GREEN] = ['#f0847c', '#e5ab4f', '#8fd694'];
  const shown = async (trajectory: Partial<Trajectory> & Pick<Trajectory, 'points'>) => {
    addTrajectory(trajectory);
    const analysis = await analyze();
    const { labels, dashes } = drawn();
    return { analysis, dashes, labels: labels.filter((label) => /arter|fibers/i.test(label.text)) };
  };
  const cylinder = (radius: number): Trajectory['corridor'] => ({ shape: 'cylinder', entry_radius_mm: radius, target_radius_mm: radius });

  it('is red for a bare line through the structure, although its margin is never below 0', async () => {
    const { analysis, labels, dashes } = await shown({ points: down(ARTERY[0]) });
    expect(analysis.structures.find((s) => s.id === 'arteries')).toMatchObject({ distanceMm: 0, marginMm: expect.closeTo(0, 9) });
    expect(labels).toEqual([{ text: 'passes through Arteries', color: RED }]);
    expect(dashes.every((line) => line.color === RED)).toBe(true);
  });

  it('is the distance from a bare line, amber below 5 mm', async () => {
    expect((await shown({ points: down(-40) })).labels).toEqual([{ text: 'Arteries 14.5 mm', color: GREEN }]);
    expect((await shown({ points: down(-29) })).labels).toEqual([{ text: 'Arteries 3.5 mm', color: AMBER }]);
  });

  it('is the margin from the wall of a corridor, and the line starts there', async () => {
    const { labels, dashes } = await shown({ points: down(-40), corridor: cylinder(10) });
    expect(labels).toEqual([{ text: 'Arteries 4.5 mm', color: AMBER }]);
    // Seen from in front: the line from the wall to the artery is as long as the label says.
    const [from, to] = dashes[0].points;
    const line = (await shown({ points: down(-40) })).dashes.at(-1)!.points;
    const ratio = Math.hypot(from.x - to.x, from.y - to.y) / Math.hypot(line[0].x - line[1].x, line[0].y - line[1].y);
    expect(ratio * 14.5).toBeCloseTo(4.5, 1);
  });

  it('is the margin from the surface of an implant', async () => {
    const { analysis, labels } = await shown({ points: down(-40), purpose: 'electrode', implant: { kind: 'electrode', diameter_mm: 5, contacts: 4, contact_length_mm: 1.5, contact_spacing_mm: 0.5, tip_length_mm: 1.5 } });
    expect(analysis.structures.find((s) => s.id === 'arteries')!.distanceMm).toBeCloseTo(14.5, 1);
    expect(labels).toEqual([{ text: 'Arteries 12.0 mm', color: GREEN }]);
  });

  it('says how far a structure lies behind the wall of a corridor, and calls that no depth', async () => {
    expect((await shown({ points: down(-40), corridor: cylinder(15.5) })).labels).toEqual([{ text: 'Arteries 1.0 mm inside the corridor', color: RED }]);
    // Less than what the figures can show, but not free of it either
    const { analysis, labels } = await shown({ points: down(-40), corridor: cylinder(14.55) });
    expect(analysis.structures.find((s) => s.id === 'arteries')!.marginMm).toBeCloseTo(-0.03, 2);
    expect(labels).toEqual([{ text: 'touches Arteries', color: RED }]);
  });

  it('is red where fibers pass through a bare line', async () => {
    await openBench({ skin: icosphere(100, 3), arteries: icosphere(1, 3, ARTERY) }, { tracts: { fibers: { lines: streamlines([fiber(0, 60)]) } } });
    markCritical(['arteries']);
    const { analysis, labels } = await shown({ points: [[0, 0.3, 80], [0, 0.3, 20]] });
    expect(analysis.structures.find((s) => s.id === 'fibers')).toMatchObject({ crossing: { count: 1 }, marginMm: expect.closeTo(0.3, 3) });
    expect(labels.find((label) => label.text.startsWith('fibers'))).toEqual({ text: 'fibers 0.3 mm', color: RED });
  });

  it('stands where a bare line meets a surface at a point without running inside it', async () => {
    const ball = icosphere(6, 3, [0, 0, 40]);
    const open = withoutFaces(ball, (triangle) => triangle >= 0.8 * (ball.indices.length / 3));
    // Through an open surface, and to a target that was placed on a closed one
    for (const [arteries, points, text] of [
      [open, [[1, 1, 85], [-1, 1, 5]], 'passes through Arteries (open surface)'],
      [ball, [[10, 5, 85], [-2.211203455924988, 3.4218481381734214, 44.170066833496094]], 'passes through Arteries'],
    ] as [MeshData, Vec3[], string][]) {
      await openBench({ skin: icosphere(100, 3), arteries });
      markCritical(['arteries']);
      const { analysis } = await shown({ points });
      const met = analysis.structures.find((s) => s.id === 'arteries')!;
      expect(met).toMatchObject({ distanceMm: 0, inside: [] });
      for (const orthographic of [false, true]) {
        const camera = { ...view().camera!, orthographic };
        setView({ camera });
        const { labels, dashes } = drawn();
        expect(labels.filter((label) => /arter/i.test(label.text))).toEqual([{ text, color: RED }]);
        const { x, y } = new ViewProjection(camera, 900, 600, { center: [0, 0, 0], radius: 100 }).project(met.onStructure);
        const spot = { x: expect.closeTo(x, 3), y: expect.closeTo(y, 3) };
        expect(dashes).toEqual([{ color: RED, points: [spot, spot] }]);
      }
    }
  });

  it('is never green for an open surface, which the path may run inside of', async () => {
    await openBench({ skin: icosphere(100, 3), arteries: withoutFaces(icosphere(1, 3, ARTERY), (triangle) => triangle === 0) });
    markCritical(['arteries']);
    const { labels, dashes } = await shown({ points: down(-40) });
    expect(labels).toEqual([{ text: 'Arteries 14.5 mm (open surface)', color: AMBER }]);
    expect(dashes.map((line) => line.color)).toEqual([AMBER]);
  });

  it('shortens a long name and never the figure', async () => {
    const name = 'Middle cerebral artery '.repeat(9).slice(0, 200);
    await openBench({ skin: icosphere(100, 3), arteries: withoutFaces(icosphere(1, 3, ARTERY), (triangle) => triangle === 0) }, { meshes: { arteries: { name, source_method: 'estimated' } } });
    markCritical(['arteries']);
    const { labels } = await shown({ points: down(-40) });
    expect(labels.map((label) => label.text)).toEqual([`${name.slice(0, 58)}… 14.5 mm (estimated structure; open surface)`]);
  });

  it('says that a screw passes through a thin structure or ends in it, where the margin is not how deep it reaches', async () => {
    // A nerve 1.2 mm thick beside the axis of a screw 5 mm wide: the margin of 1.6 mm is more than the nerve is thick.
    const screw = { kind: 'screw' as const, diameter_mm: 5, length_mm: 60, head_diameter_mm: 9, head_length_mm: 5 };
    const nerve = (z: number) => icosphere(0.6, 3, [ARTERY[0] + 1.5, ARTERY[1], z]);
    await openBench({ skin: icosphere(100, 3), arteries: nerve(50) });
    markCritical(['arteries']);
    const { labels } = await shown({ points: down(ARTERY[0]), implant: screw });
    expect(labels).toEqual([{ text: 'passes through Arteries', color: RED }]);
  });

  it('says what limits the figure, for a picture has no panel beside it', async () => {
    await openBench(
      { skin: icosphere(100, 3), arteries: icosphere(1, 3, ARTERY) },
      { meshes: { arteries: { source_method: 'estimated' } }, tracts: { fibers: { lines: streamlines([fiber(0, 60, 1, 5)]), inFile: 4000 } } },
    );
    markCritical(['arteries']);
    const { labels } = await shown({ points: down(-14) });
    expect(labels.toSorted((a, b) => a.text.localeCompare(b.text))).toEqual([
      { text: 'Arteries 9.5 mm (estimated structure)', color: GREEN },
      { text: 'fibers 9.0 mm (1 of 4,000 fibers analyzed)', color: GREEN },
    ]);
  });
});
