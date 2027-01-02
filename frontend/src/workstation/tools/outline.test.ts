import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Vec3 } from '@/lib/api/types';
import { createGeometryEngine } from '@/lib/geometry/engine';
import { enclosedVolume } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, flipped, icosphere, tube, warped } from '@/lib/geometry/testing/shapes';
import { dist, norm } from '@/lib/vec';
import { session } from '../session';
import { openBench, scenePane, structure } from '../state/edit.fixtures';
import { setVisible } from '../state/objects';
import { applyOutline, outlineDraft, placeShape, setDraft, type OutlineTool } from '../state/outline';
import { currentStage } from '../state/plan';
import { DEFAULTS, setOptions } from '../state/tool-options';
import { setView, view } from '../state/view';
import { recordingContext } from '../views/canvas.fixtures';
import './outline';
import { toolById } from './types';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

describe('a line drawn on the muscle', () => {
  const tool = toolById('muscle')!;
  const ARC: Vec3[] = [[-20, 0, 3], [-10, 10, 3], [0, 14, 3], [10, 10, 3], [20, 0, 3]];
  let pane: ReturnType<typeof scenePane>;
  const drag = (points: Vec3[]) => {
    expect(tool.down!(pane.at(points[0]))).toBeUndefined();
    for (const point of points.slice(1)) tool.move!(pane.at(point), 1, 1);
    tool.up!(pane.at(points.at(-1)!));
  };
  const highest = () => Math.max(...outlineDraft()!.line.map((p) => p[1]));

  beforeEach(async () => {
    await openBench({ muscle: box([60, 60, 6], 12) });
    setView({ mode: 'surgery', tool: 'muscle' });
    pane = scenePane([0, 0, 300], [0, 0, 0]);
    setOptions('muscle', DEFAULTS.muscle);
    setDraft(null);
  });

  it('is the base of a flap between its two ends', () => {
    tool.activate!();
    expect(view().hint).toContain('Everything above it is detached');
    drag(ARC);
    expect(outlineDraft()!.controls).toHaveLength(2);
    expect(highest()).toBeLessThan(1);
  });

  it('keeps its whole course when it is cut, and goes on with every click', () => {
    setOptions('muscle', { action: 'cut' });
    tool.activate!();
    expect(view().hint).toBe('Draw the line on the muscle, or click its points one by one. Enter cuts.');
    drag(ARC);
    expect(outlineDraft()!.controls.length).toBeGreaterThan(3);
    expect(highest()).toBeCloseTo(14, 0);
    // It is there: dragging turns the view now, and a click adds a point.
    expect(tool.down!(pane.at([0, -20, 3]))).toBe(false);
    tool.click!(pane.at([20, -15, 3]));
    expect(outlineDraft()!.controls.at(-1)![1]).toBeCloseTo(-15, 0);
    tool.key!({ key: 'Backspace' } as KeyboardEvent);
    expect(outlineDraft()!.controls.at(-1)![1]).toBeCloseTo(0, 0);
  });

  it('runs out over the edge only when it ends beside it', () => {
    setOptions('muscle', { action: 'cut' });
    drag([[-28, 5, 3], [0, 5, 3], [15, 5, 3]]);
    const { line } = outlineDraft()!;
    expect(line[0][0]).toBeLessThan(-30);
    expect(line[0][0]).toBeGreaterThan(-32);
    expect(line.at(-1)![0]).toBeCloseTo(15, 0);
  });
});

describe('a cross on the dura', () => {
  it('carries the length of its arms together', async () => {
    await openBench({ dura: icosphere(75, 24) });
    setOptions('dura', { ...DEFAULTS.dura, shape: 'cruciate', sizeMm: 40 });
    setView({ mode: 'surgery', tool: 'dura' });
    placeShape('dura', 'dura', [0, 0, 75], [0, 0, 1]);
    const { ctx, texts } = recordingContext();
    toolById('dura')!.drawScene!(ctx, scenePane([0, 0, 400], [0, 0, 0]).pane);
    expect(texts).toContain('8.0 cm');
  });
});

describe('an outline over an opening', () => {
  /** The head is a ball: each layer is a wall between two radii */
  const LAYERS = { incision: ['scalp', 92, 86], craniotomy: ['skull', 85, 79], dura: ['dura', 78, 76] } as const;
  const shell = (outer: number, inner: number): MeshData => mergeMeshes([icosphere(outer, 16), flipped(icosphere(inner, 16))]);
  const brain = icosphere(74, 12);
  const engine = createGeometryEngine();
  /** With a round opening of this radius at the top */
  const opened = async (mesh: MeshData, radius: number): Promise<MeshData> => (await engine.subtractTools(mesh, [{ kind: 'frustum', a: [0, 0, 120], b: [0, 0, 30], radiusA: radius, radiusB: radius }])).mesh;
  /** The place on a ball under a point of the screen, seen from above */
  const on = (radius: number, x: number, y = 0): Vec3 => [x, y, Math.sqrt(radius ** 2 - x ** 2 - y ** 2)];
  const above = (orthographic = true) => scenePane([0, 0, 500], [0, 0, 0], 800, 600, { orthographic });
  const use = (tool: OutlineTool) => {
    setView({ mode: 'surgery', tool });
    return toolById(tool)!;
  };
  const said = () => vi.mocked(toast.info).mock.calls;
  /** On the near side of the head, at the height of the layer */
  const expectOn = (radius: number, points: Vec3[], within = 0.7) => {
    expect(points.length).toBeGreaterThan(0);
    for (const p of points) {
      expect(p[2]).toBeGreaterThan(20);
      expect(Math.abs(norm(p) - radius)).toBeLessThan(within);
    }
  };
  const openings = {} as Record<keyof typeof LAYERS, MeshData>;
  let tooWide: MeshData;

  beforeAll(async () => {
    for (const tool of ['incision', 'craniotomy', 'dura'] as const) openings[tool] = await opened(shell(LAYERS[tool][1], LAYERS[tool][2]), 25);
    tooWide = await opened(shell(85, 79), 72);
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(toast, 'info').mockImplementation(() => undefined);
    setDraft(null);
    setOptions('incision', { ...DEFAULTS.incision, preset: 'linear', sizeMm: 90 });
    setOptions('craniotomy', { ...DEFAULTS.craniotomy, shape: 'circle', widthMm: 64, heightMm: 64 });
    setOptions('dura', { ...DEFAULTS.dura, shape: 'circle', sizeMm: 60 });
  });

  describe.each(['incision', 'craniotomy', 'dura'] as const)('%s', (tool) => {
    const [id, radius] = LAYERS[tool];
    describe.each([['parallel', true], ['perspective', false]] as const)('in the %s view', (_, orthographic) => {
      it.each([['with the brain below it', { brain }], ['with nothing in the way of the opposite wall', {}]])('is placed at the level of the wall around it, %s', async (__, deeper) => {
        await openBench({ [id]: openings[tool], ...deeper });
        const pane = above(orthographic);
        for (const at of [on(radius, 0), on(radius, 14, -9)]) {
          use(tool).click!(pane.at(at));
          expect(said()).toEqual([]);
          const { controls, line, placed } = outlineDraft()!;
          expect(controls).toHaveLength(tool === 'incision' ? 3 : 16);
          expect(dist(placed!.center, at)).toBeLessThan(0.7);
          expectOn(radius, [...controls, ...line]);
        }
      });
    });

    it('keeps its shape, and that of the head', async () => {
      // A head that is longer than it is wide
      const long = (mesh: MeshData): MeshData => warped(mesh, (x, y, z) => [x * 0.85, y * 1.15, z]);
      const { controls: whole } = await (async () => {
        await openBench({ [id]: long(shell(radius, radius - 6)) });
        use(tool).click!(above().at([0, 0, radius]));
        return outlineDraft()!;
      })();
      await openBench({ [id]: long(openings[tool]), brain: long(brain) });
      use(tool).click!(above().at([0, 0, radius]));
      const { controls } = outlineDraft()!;
      expect(controls).toHaveLength(whole.length);
      controls.forEach((p, i) => expect(dist(p, whole[i])).toBeLessThan(1.5));
    });

    it('shows that a place over it can be clicked', async () => {
      await openBench({ [id]: openings[tool] });
      const pane = above();
      expect(use(tool).cursor!(pane.at([0, 0, radius]))).toBe('crosshair');
      expect(use(tool).cursor!(pane.at([0, radius + 15, 0]))).toBe('grab');
    });
  });

  it.each([['incision', 'free'], ['craniotomy', 'free'], ['dura', 'free']] as const)('takes every click on a line for the %s at that level', async (tool, free) => {
    const [id, radius] = LAYERS[tool];
    setOptions(tool, tool === 'incision' ? { preset: free } : { shape: free });
    await openBench({ [id]: openings[tool] });
    const { at } = above(false);
    const wanted = [on(radius, -40), on(radius, 0, 5), on(radius, 15), on(radius, 42)];
    const { down, up, click } = use(tool);
    down!(at(wanted[0]));
    up!(at(wanted[0]));
    for (const p of wanted.slice(1)) click!(at(p));
    const { controls, line } = outlineDraft()!;
    expect(controls).toHaveLength(4);
    controls.forEach((p, i) => expect(dist(p, wanted[i])).toBeLessThan(0.7));
    // Also where it goes back to its first point, far from any of them
    expectOn(radius, line, 1);
  });

  it('takes a stroke that is drawn partly over intact bone and partly over the opening as one line', async () => {
    setOptions('craniotomy', { shape: 'free' });
    for (const deeper of [{}, { brain }] as Record<string, MeshData>[]) {
      await openBench({ skull: openings.craniotomy, ...deeper });
      const pane = above(false);
      const { down, move, up } = use('craniotomy');
      // A circle around a place at the edge of the opening: half of it runs over the opening
      const circle = Array.from({ length: 90 }, (_, i) => on(85, 25 + Math.cos(i * 4 * (Math.PI / 180)) * 20, Math.sin(i * 4 * (Math.PI / 180)) * 20));
      expect(circle.filter(([x, y]) => Math.hypot(x, y) < 25).length).toBeGreaterThan(30);
      expect(down!(pane.at(circle[0]))).toBeUndefined();
      for (const p of circle.slice(1)) move!(pane.at(p), 1, 1);
      up!(pane.at(circle.at(-1)!));
      const { closed, line } = outlineDraft()!;
      expect(closed).toBe(true);
      expectOn(85, line, 1);
      for (const p of line) expect(Math.min(...circle.map((q) => dist(p, q)))).toBeLessThan(1.5);
      for (const q of circle) expect(Math.min(...line.map((p) => dist(p, q)))).toBeLessThan(2);
      setDraft(null);
    }
  });

  it('begins a stroke over the opening as well, and not where no wall is near', async () => {
    setOptions('incision', { preset: 'free' });
    await openBench({ scalp: openings.incision });
    const pane = above();
    const { down, move, up } = use('incision');
    expect(down!(pane.at(on(92, 0)))).toBeUndefined();
    for (const x of [10, 20, 30, 40]) move!(pane.at(on(92, x)), 1, 1);
    up!(pane.at(on(92, 40)));
    const { controls, line } = outlineDraft()!;
    expectOn(92, [...controls, ...line]);
    expect(dist(line[0], [0, 0, 92])).toBeLessThan(0.7);
    setDraft(null);
    setOptions('craniotomy', { shape: 'free' });
    await openBench({ skull: tooWide });
    expect(use('craniotomy').down!(above().at(on(85, 0)))).toBe(false);
  });

  it('keeps a point at that level that is dragged over it', async () => {
    setOptions('craniotomy', { widthMm: 24, heightMm: 24 });
    for (const deeper of [{}, { brain }] as Record<string, MeshData>[]) {
      await openBench({ skull: openings.craniotomy, ...deeper });
      const pane = above(false);
      const { click, down, move, up } = use('craniotomy');
      click!(pane.at(on(85, 42)));
      const before = outlineDraft()!.controls;
      expect(before).toHaveLength(16);
      const index = before.reduce((best, p, i) => (p[0] < before[best][0] ? i : best), 0);
      const to = on(85, 4, 3);
      down!(pane.at(before[index]));
      for (const t of [0.3, 0.6, 1]) move!(pane.at(on(85, before[index][0] + (to[0] - before[index][0]) * t, before[index][1] + (to[1] - before[index][1]) * t)), 1, 1);
      up!(pane.at(to));
      const { controls, line } = outlineDraft()!;
      expect(dist(controls[index], to)).toBeLessThan(0.7);
      expect(controls.filter((p, i) => dist(p, before[i]) > 1e-6)).toHaveLength(1);
      expectOn(85, [...controls, ...line], 1);
      setDraft(null);
    }
  });

  it('drills a burr hole only where it meets bone', async () => {
    setOptions('craniotomy', { shape: 'burr', burrDiameterMm: 12 });
    await openBench({ skull: openings.craniotomy, brain });
    const pane = above();
    const { click, cursor, down, move, up } = use('craniotomy');
    click!(pane.at(on(85, 40)));
    // The edge of the opening lies 25 mm from its middle.
    click!(pane.at(on(85, -22)));
    expect(outlineDraft()!.burrHoles).toHaveLength(2);
    expect(said()).toEqual([]);
    expect(cursor!(pane.at(on(85, 0)))).toBe('grab');
    click!(pane.at(on(85, 0)));
    expect(said()).toEqual([['There is no bone here', { description: 'Click on the bone where you see it.' }]]);
    // A hole that is there is not drawn to where it meets none.
    const { burrHoles } = outlineDraft()!;
    down!(pane.at(on(85, 40)));
    move!(pane.at(on(85, 5)), 1, 1);
    up!(pane.at(on(85, 5)));
    expect(outlineDraft()!.burrHoles).toEqual(burrHoles);
    expectOn(85, burrHoles.map((hole) => hole.center));
  });

  it('is not placed where the wall is too far away, and the one before it stays', async () => {
    await openBench({ skull: tooWide, scalp: shell(92, 86) });
    setOptions('craniotomy', { widthMm: 8, heightMm: 8 });
    const pane = scenePane([0, 500, 0], [0, 0, 0], 800, 600, { orthographic: true, up: [0, 0, 1] });
    use('craniotomy').click!(pane.at([0, 85, 0]));
    const before = outlineDraft();
    expect(before!.controls).toHaveLength(16);
    use('craniotomy').click!(above().at(on(85, 0)));
    expect(outlineDraft()).toBe(before);
    expect(said()).toEqual([['There is no bone here', { description: 'Click on the bone where you see it.' }]]);
    expect(use('craniotomy').cursor!(above().at(on(85, 0)))).toBe('grab');
    // Beside the head there is nothing to say.
    use('craniotomy').click!(above().at([0, 110, 0]));
    expect(outlineDraft()).toBe(before);
    expect(said()).toHaveLength(1);
  });

  it('goes by the wall around an opening that a step has made, and not by the floor of the skull that is seen through it', async () => {
    // With nothing but bone in the case, a line of sight from above ends on the floor, before the middle of the head.
    await openBench({ skull: mergeMeshes([shell(85, 79), box([108, 108, 4], 6, [0, 0, 20])]) });
    setOptions('craniotomy', { widthMm: 50, heightMm: 50, burrHoles: 0, kerfMm: 2, flap: 'remove' });
    use('craniotomy').click!(above().at(on(85, 0)));
    expect(await applyOutline()).toBe(true);
    setOptions('craniotomy', { widthMm: 64, heightMm: 64 });
    for (const orthographic of [true, false]) for (const tilt of [0, 20, 35]) {
      const [x, z] = [Math.sin((tilt * Math.PI) / 180) * 500, Math.cos((tilt * Math.PI) / 180) * 500];
      const pane = scenePane([x, 0, z], [0, 0, 0], 800, 600, { orthographic });
      for (const at of [on(85, 0), on(85, 10, -8)]) {
        setDraft(null);
        use('craniotomy').click!(pane.at(at));
        expect(outlineDraft()?.controls, `${tilt} degrees`).toHaveLength(16);
        expect(dist(outlineDraft()!.placed!.center, at), `${tilt} degrees`).toBeLessThan(1.5);
        expectOn(85, outlineDraft()!.line, 1.5);
      }
    }
    // Beside the opening and on what stands out of it, it is the surface that is seen.
    use('craniotomy').click!(above().at(on(85, 45)));
    expect(dist(outlineDraft()!.placed!.center, on(85, 45))).toBeLessThan(0.7);
  }, 30_000);

  it('is not laid on the front wall of a dural sac through an opening in its back', async () => {
    const sac = tube(8, 160, 24, 40, true);
    await openBench({ sac }, [structure('sac', { structure: 'spinal_canal' })]);
    const pane = scenePane([0, -400, 80], [0, 0, 80], 800, 600, { orthographic: true, up: [0, 0, 1] });
    setOptions('dura', { ...DEFAULTS.dura, shape: 'straight', sizeMm: 30 });
    use('dura').click!(pane.at([0, -8, 80]));
    expect(outlineDraft()!.line.every((p) => p[1] < 0)).toBe(true);
    expect(await applyOutline()).toBe(true);
    setDraft(null);
    vi.mocked(toast.info).mockClear();
    setOptions('dura', { sizeMm: 50 });
    use('dura').click!(pane.at([0, -8, 80]));
    // The sac is too narrow to tell the level of its wall on all sides of the opening.
    expect(outlineDraft()).toBeNull();
    expect(said()).toEqual([['There is no dura here any more', { description: 'Click on the dura beside the opening.' }]]);
  }, 30_000);

  it('ends where the scan ends, and not at once', async () => {
    // The open lower end of the skin has skin all around. It is no opening.
    const scalp = await engine.boolean(shell(92, 86), box([200, 200, 200], 4, [0, 0, 60]), 'intersect');
    setOptions('incision', { ...DEFAULTS.incision, preset: 'midline', sizeMm: 100 });
    const pane = scenePane([0, -500, 0], [0, 0, 0], 800, 600, { orthographic: true, up: [0, 0, 1] });
    for (const cutBefore of [false, true]) {
      await openBench({ scalp });
      if (cutBefore) {
        setOptions('incision', { preset: 'linear', sizeMm: 60 });
        use('incision').click!(above().at(on(92, 0)));
        expect(await applyOutline()).toBe(true);
        setOptions('incision', { preset: 'midline', sizeMm: 100 });
      }
      setDraft(null);
      vi.mocked(toast.info).mockClear();
      use('incision').click!(pane.at([0, -Math.sqrt(92 ** 2 - 15 ** 2), -15]));
      expect(said()).toEqual([]);
      const { line } = outlineDraft()!;
      const lowest = Math.min(...line.map((p) => p[2]));
      expect(lowest, String(cutBefore)).toBeLessThan(-32);
      expect(lowest, String(cutBefore)).toBeGreaterThan(-42);
      expect(Math.max(...line.map((p) => p[2])), String(cutBefore)).toBeGreaterThan(30);
      for (const p of line) expect(Math.abs(norm(p) - 92)).toBeLessThan(1);
    }
  }, 30_000);

  it('says that the opening is too wide where a part of the shape would lie too far from its wall', async () => {
    await openBench({ skull: shell(85, 79) });
    setOptions('craniotomy', { widthMm: 104, heightMm: 104, burrHoles: 0, kerfMm: 2, flap: 'remove' });
    use('craniotomy').click!(above().at(on(85, 0)));
    expect(await applyOutline()).toBe(true);
    setDraft(null);
    setOptions('craniotomy', { widthMm: 30, heightMm: 30 });
    use('craniotomy').click!(above().at(on(85, 8)));
    expect(outlineDraft()!.controls).toEqual([]);
    expect(said()).toEqual([['There is no bone here any more', { description: 'Click on the bone beside the opening.' }]]);
  }, 30_000);

  it('sees through what lies above the layer, closed or not', async () => {
    await openBench({ skull: openings.craniotomy, scalp: shell(92, 86), muscle: box([60, 60, 4], 4, [0, 0, 90]) });
    use('craniotomy').click!(above().at(on(85, 0)));
    expectOn(85, outlineDraft()!.controls);
  });

  it('takes falx and the walls of an orbit for what they are', async () => {
    // A falx that is seen through the opening, beyond the middle of the head
    const falx = box([2, 140, 100], 10, [-3, 0, -10]);
    await openBench({ dura: mergeMeshes([openings.dura, falx]) });
    setOptions('dura', { shape: 'circle', sizeMm: 20 });
    use('dura').click!(scenePane([68, 0, 465], [-2, 0, -20], 800, 600, { orthographic: true }).at([-2, 0, -20]));
    expect(dist(outlineDraft()!.placed!.center, [-2, 0, -20])).toBeLessThan(0.5);
    setDraft(null);
    // A blind hole, as wide and deep as an orbit: its bottom faces the viewer.
    const orbit = (await engine.subtractTools(icosphere(85, 16), [{ kind: 'frustum', a: [0, 0, 95], b: [0, 0, 45], radiusA: 24, radiusB: 12 }])).mesh;
    await openBench({ skull: orbit });
    setOptions('craniotomy', { widthMm: 10, heightMm: 10 });
    use('craniotomy').click!(above().at([0, 0, 45]));
    expect(outlineDraft()!.placed!.center[2]).toBeCloseTo(45, 0);
  });

  describe('is cut', () => {
    const surface = (id: string): MeshData => session().meshes.exact(currentStage().objects.find((o) => o.mesh_id === id)!.version_id)!;
    /** What lies on the far side of the head */
    const farSide = (id: string): string => {
      const { positions: p } = surface(id);
      return Array.from({ length: p.length / 3 }, (_, i) => [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]].map((x) => x.toFixed(2)).join()).filter((_, i) => p[i * 3 + 2] < 0).sort().join(' ');
    };
    const figure = (key: string): number => currentStage().operations.at(-1)!.metrics.find((m) => m.key === key)!.value;
    /** Part of a ball within an angle that an arc of so many mm spans, without what a smaller one has opened */
    const ring = (radius: number, outerMm: number, innerMm: number): number => 2 * Math.PI * radius ** 2 * (Math.cos(innerMm / 85) - Math.cos(outerMm / 85));

    it('on the bone: a craniotomy becomes larger all around, and no bone goes that was not there', async () => {
      await openBench({ skull: shell(85, 79), brain });
      const before = farSide('skull');
      const pane = above(false);
      setOptions('craniotomy', { widthMm: 50, heightMm: 50, burrHoles: 0, kerfMm: 2, flap: 'remove' });
      use('craniotomy').click!(pane.at(on(85, 0)));
      expect(await applyOutline()).toBe(true);
      const volume = enclosedVolume(surface('skull'))!;
      setOptions('craniotomy', { widthMm: 64, heightMm: 64 });
      use('craniotomy').click!(pane.at(on(85, 0)));
      expect(await applyOutline()).toBe(true);
      expect((figure('opening_area') * 100) / ring(85, 33, 26)).toBeCloseTo(1, 1);
      expect(figure('bone_thickness')).toBeCloseTo(6, 1);
      expect((volume - enclosedVolume(surface('skull'))!) / (((85 ** 3 - 79 ** 3) / 3 / 85 ** 2) * ring(85, 33, 26))).toBeCloseTo(1, 1);
      expect(farSide('skull')).toBe(before);
      // The saw runs over the opening for a part of the way. Burr holes that would lie there are left out.
      setOptions('craniotomy', { widthMm: 50, heightMm: 50, burrHoles: 4 });
      use('craniotomy').click!(pane.at(on(85, 30)));
      expect(outlineDraft()!.burrHoles.length).toBeGreaterThan(0);
      expect(outlineDraft()!.burrHoles.length).toBeLessThan(4);
      expect(await applyOutline()).toBe(true);
      expect(farSide('skull')).toBe(before);
    }, 60_000);

    it('on the bone: a click on the side of the cut, seen at an angle, is meant for its edge', async () => {
      await openBench({ skull: shell(85, 79) });
      setOptions('craniotomy', { widthMm: 60, heightMm: 60, burrHoles: 0, kerfMm: 2, flap: 'remove' });
      use('craniotomy').click!(above().at(on(85, 0)));
      expect(await applyOutline()).toBe(true);
      setOptions('craniotomy', { widthMm: 24, heightMm: 24 });
      // The saw has gone 31 mm from the middle of the opening: half of its width more than the outline.
      const wall = (radius: number): Vec3 => [-radius * Math.sin(31 / 85), 0, radius * Math.cos(31 / 85)];
      for (const radius of [84, 82, 80]) {
        use('craniotomy').click!(scenePane([500 * Math.sin(0.96), 0, 500 * Math.cos(0.96)], [0, 0, 0]).at(wall(radius)));
        const { controls, placed } = outlineDraft()!;
        expect(dist(placed!.center, wall(85))).toBeLessThan(1);
        expect(controls).toHaveLength(16);
        expectOn(85, controls);
      }
    }, 60_000);

    it('on the skin: an incision becomes longer, whether it is set at its end or inside the wound', async () => {
      // The first one reaches 30 mm to both sides.
      for (const [beside, sizeMm, longerMm] of [[0, 100, 40], [45, 60, 45]]) {
        await openBench({ scalp: shell(92, 86), skull: shell(85, 79) });
        const before = farSide('scalp');
        const pane = above(false);
        setOptions('incision', { ...DEFAULTS.incision, preset: 'linear', sizeMm: 60, rotationDeg: 90 });
        use('incision').click!(pane.at(on(92, 0)));
        expect(await applyOutline()).toBe(true);
        expect(figure('incision_length')).toBeCloseTo(60, 0);
        setOptions('incision', { sizeMm });
        use('incision').click!(pane.at([92 * Math.sin(beside / 92), 0, 92 * Math.cos(beside / 92)]));
        expect(await applyOutline()).toBe(true);
        expect(Math.abs(figure('incision_length') - longerMm)).toBeLessThan(3);
        expect(farSide('scalp')).toBe(before);
      }
    }, 60_000);

    it('on the muscle: a line goes on from inside an earlier one, whether bone is seen below it or not', async () => {
      const muscle = (await engine.subtractTools(shell(92, 86), [{ kind: 'frustum', a: [0, 0, 40], b: [0, 0, -120], radiusA: 130, radiusB: 130 }])).mesh;
      for (const deeper of [{ skull: shell(85, 79) }, {}] as Record<string, MeshData>[]) {
        await openBench({ muscle, ...deeper });
        setOptions('muscle', { ...DEFAULTS.muscle, action: 'cut', spreadMm: 20 });
        const pane = above();
        const { click, down, move, up } = use('muscle');
        const draw = (from: number, to: number) => {
          expect(down!(pane.at(on(92, from)))).toBeUndefined();
          for (let x = from; x <= to; x += 2) move!(pane.at(on(92, x)), 1, 1);
          up!(pane.at(on(92, to)));
        };
        draw(-30, 30);
        expect(await applyOutline()).toBe(true);
        draw(0, 50);
        expectOn(92, [...outlineDraft()!.controls, ...outlineDraft()!.line], 2.5);
        for (const [, y] of outlineDraft()!.line) expect(Math.abs(y)).toBeLessThan(2);
        expect(await applyOutline()).toBe(true);
        expect(Math.abs(figure('incision_length') - 92 * (Math.asin(50 / 92) - Math.asin(30 / 92)))).toBeLessThan(3);
        // Beside the muscle there is nothing to say.
        click!(pane.at([0, 105, 0]));
        expect(said().filter(([title]) => String(title).startsWith('There is no'))).toEqual([]);
      }
    }, 60_000);

    it('on the dura: a flap that was too small becomes larger', async () => {
      await openBench({ dura: shell(78, 77), brain });
      const before = farSide('dura');
      const pane = above();
      setOptions('dura', { shape: 'circle', sizeMm: 30 });
      use('dura').click!(pane.at(on(78, 0)));
      expect(await applyOutline()).toBe(true);
      setOptions('dura', { sizeMm: 44 });
      use('dura').click!(pane.at(on(78, 0)));
      expect(await applyOutline()).toBe(true);
      const cap = (mm: number): number => 2 * Math.PI * 78 ** 2 * (1 - Math.cos(mm / 78));
      expect((figure('dural_opening') * 100) / (cap(22.2) - cap(15.2))).toBeCloseTo(1, 1);
      expect(farSide('dura')).toBe(before);
    }, 60_000);
  });

  it('does not find the muscle of the other side through the head', async () => {
    // Of the muscle on the right, a part is seen beside that on the left where the bone between them is hidden.
    const [left, right] = [box([4, 60, 60], 6, [-70, 0, 0]), box([4, 60, 60], 6, [70, 40, 0])];
    await openBench({ muscle: left, muscle_right: right, skull: shell(66, 60) }, [structure('muscle'), structure('muscle_right', { structure: 'muscle' }), structure('skull')]);
    setOptions('muscle', { ...DEFAULTS.muscle, action: 'cut' });
    const pane = scenePane([-500, 0, 0], [0, 0, 0], 800, 600, { orthographic: true, up: [0, 0, 1] });
    for (const visible of [true, false]) {
      setVisible(['skull'], visible);
      const { click, cursor, down } = use('muscle');
      expect(cursor!(pane.at([-72, 10, 0]))).toBe('crosshair');
      expect(cursor!(pane.at([-72, 50, 0]))).toBe('grab');
      expect(down!(pane.at([-72, 50, 0]))).toBe(false);
      vi.mocked(toast.info).mockClear();
      click!(pane.at([-72, 50, 0]));
      expect(outlineDraft()).toBeNull();
      expect(said()).toEqual([['There is no muscle here', { description: 'Click on the muscle where you see it.' }]]);
    }
  });
});
