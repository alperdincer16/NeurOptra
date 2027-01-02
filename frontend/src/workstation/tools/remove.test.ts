import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import type { ToolSolid } from '@/lib/geometry/contract';
import { createGeometryEngine } from '@/lib/geometry/engine';
import { enclosedVolume } from '@/lib/geometry/measure';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box as boxMesh, flipped, icosphere } from '@/lib/geometry/testing/shapes';
import { solidIntervals } from '@/lib/surgery/chart';
import { normalize, scale } from '@/lib/vec';
import { live } from '../engine/live';
import { session } from '../session';
import { finish, useCarving } from '../state/carving';
import { addStep, openBench, scenePane, structure } from '../state/edit.fixtures';
import { changeStage, currentStage, planData } from '../state/plan';
import { setOptions } from '../state/tool-options';
import { setView, view } from '../state/view';
import './remove';
import { toolById, type Tool, type ToolPointer } from './types';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

/** A skull of 7 mm around the origin: its outer table lies at 85 mm, its inner one at 78 mm. */
const inner = icosphere(78, 12);
const SKULL = mergeMeshes([icosphere(85, 12), { positions: inner.positions, indices: inner.indices.map((_, i, a) => a[i - (i % 3) + [0, 2, 1][i % 3]]) }]);
const shown = (): MeshData => session().meshes.exact(currentStage().objects.find((o) => o.mesh_id === 'skull')!.version_id)!;

const BURR_MM = 3;
let drill: Tool;
async function open(depthMm: number): Promise<void> {
  await openBench({ skull: SKULL });
  setOptions('drill', { burr: 'round', diameterMm: BURR_MM, depthMm, targets: 'bone', step: '' });
  setView({ tool: 'drill', hint: null });
  drill = toolById('drill')!;
  drill.activate!();
}
/** The pointer on a slice, whose normal points to the viewer. */
const onSlice = (world: Vec3, normal: Vec3): ToolPointer =>
  ({ on: 'slice', pane: { plane: () => ({ normal, mmPerPixel: 0.5 }) }, world, x: 0, y: 0, button: 0, buttons: 1, shift: false, alt: false, ctrl: false, clicks: 1, touch: false }) as unknown as ToolPointer;
/** One click with the drill, and what it removed, in mL. */
async function click(p: ToolPointer): Promise<number> {
  useCarving.setState({ lastRemovedMl: null });
  drill.down!(p);
  drill.up!(p);
  await finish();
  return useCarving.getState().lastRemovedMl ?? 0;
}

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});
afterEach(async () => {
  drill.deactivate!();
  await finish();
});

describe('the depth limit of the drill', () => {
  it('does not apply on slices, which do not show from which side the bone is approached, and says so', async () => {
    // Slices through the bone in every way: along its thickness, at a slant and square to it. Seen from both sides, as the two display conventions show them.
    const [axial, coronal, sagittal]: Vec3[] = [[0, 0, 1], [0, 1, 0], [1, 0, 0]];
    const places: [string, Vec3, Vec3][] = [
      ['axial, ear level', [1, 0, 0], axial], ['axial, 60 degrees above it', normalize([1, 0, Math.sqrt(3)]), axial], ['coronal, back of the head', [0, -1, 0], coronal], ['sagittal, right wall', [1, 0, 0], sagittal],
    ];
    for (const [name, direction, normal] of places) {
      for (const depth of [3.5, 7.5]) {
        const at = scale(direction, 85 - depth + BURR_MM / 2);
        await open(0);
        const without = await click(onSlice(at, normal));
        expect(without, name).toBeGreaterThan(0.008);
        expect(view().hint).toMatch(/^Hold on the bone to drill/);
        for (const side of [1, -1]) {
          const what = `${name}, ${depth} mm deep, from ${side > 0 ? 'one' : 'the other'} side`;
          await open(4);
          expect(await click(onSlice(at, scale(normal, side))), what).toBeCloseTo(without, 6);
          expect(view().hint, what).toBe('The depth limit does not apply on slices. The drill cuts where you hold it.');
        }
      }
    }
  });

  it('stops the drill in 3D at that depth along the line of sight, also after a pause', async () => {
    await open(4);
    const at = scenePane([0, 0, 420], [0, 0, 0]).at([0, 0, 85]);
    const depth = () => solidIntervals(shown(), [0, 0, 200], [0, 0, -1])[0][0] - (200 - 85);
    /** Holds the drill still until it stops cutting. */
    const hold = async (): Promise<number> => {
      drill.down!(at);
      for (let i = 0; i < 20 && !view().hint?.startsWith('Depth limit'); i++) {
        await new Promise((done) => setTimeout(done));
        drill.move!(at, 0, 0);
      }
      drill.up!(at);
      await finish();
      return depth();
    };
    const first = await hold();
    expect(view().hint).toBe('Depth limit reached. The depth is measured along the line of sight, from the surface as it was before drilling.');
    expect(first).toBeGreaterThan(3.8);
    expect(first).toBeLessThan(4.05);
    expect(currentStage().operations).toHaveLength(1);
    // The pit is part of the surface now; the limit still counts from the surface as it was.
    setView({ hint: null });
    expect(await hold()).toBeCloseTo(first, 2);
    expect(currentStage().operations).toHaveLength(1);
  });

  it('lets the drill work down to it on bone that slopes away, with any burr', async () => {
    const eye: Vec3 = [0, 0, 420];
    const limit = 3;
    for (const [burr, diameterMm, degrees] of [['round', 6, 65], ['matchhead', 10, 65], ['cylinder', 6, 50], ['cylinder', 10, 65]] as const) {
      const what = `${burr}, ${diameterMm} mm, ${degrees} degrees`;
      await open(limit);
      setOptions('drill', { burr, diameterMm });
      const angle = (degrees * Math.PI) / 180;
      const at = scenePane(eye, [0, 0, 0]).at([85 * Math.sin(angle), 0, 85 * Math.cos(angle)]);
      drill.down!(at);
      for (let i = 0; i < 20 && !view().hint?.startsWith('Depth limit'); i++) {
        await new Promise((done) => setTimeout(done));
        drill.move!(at, 0, 0);
      }
      drill.up!(at);
      await finish();
      expect(view().hint, what).toMatch(/^Depth limit reached/);
      expect(currentStage().operations, what).toHaveLength(1);
      // Along the lines of sight around the place: as deep as the limit in the deepest one, and no deeper.
      let deepest = 0;
      for (let across = -14; across <= 14; across += 0.5)
        for (let beside = -6; beside <= 6; beside += 1) {
          const [x, z] = [85 * Math.sin(angle + across / 85), 85 * Math.cos(angle + across / 85)];
          const line = normalize([x, beside, z - eye[2]]);
          const [before, after] = [SKULL, shown()].map((mesh) => solidIntervals(mesh, eye, line)[0]);
          if (before && after) deepest = Math.max(deepest, after[0] - before[0]);
        }
      expect(deepest, what).toBeGreaterThan(limit * 0.75);
      expect(deepest, what).toBeLessThan(limit + 0.05);
      // Pressed again in the same place it finds nothing to remove.
      expect(await click(at), what).toBeLessThan(0.002);
    }
  });
});

describe('a wall and the depth limit', () => {
  const LIMIT = 3;
  /** What the drill says when it does not go on where it is held */
  const OVER = /^(Depth limit reached|The drill is through)/;
  const flat = (thick: number): MeshData => boxMesh([56, 56, thick], 7, [0, 0, -thick / 2]);
  /** Part of a skull of this thickness, its outer surface through the origin */
  const curved = (thick: number): MeshData => mergeMeshes([icosphere(85, 16, [0, 0, -85]), flipped(icosphere(85 - thick, 16, [0, 0, -85]))]);
  const heightOn = (curvedOne: boolean, x: number, y: number): number => (curvedOne ? Math.sqrt(85 * 85 - x * x - y * y) - 85 : 0);
  /** A bone at the origin with its outer surface up, seen from above at a slant to the right */
  async function openAt(bone: MeshData, degrees: number, burr: 'round' | 'cylinder' | 'matchhead', depthMm = LIMIT) {
    await openBench({ skull: bone });
    setOptions('drill', { burr, diameterMm: 6, depthMm, targets: 'bone', step: '' });
    setView({ tool: 'drill', hint: null });
    drill = toolById('drill')!;
    drill.activate!();
    const angle = (degrees * Math.PI) / 180;
    const sight: Vec3 = [Math.sin(angle), 0, -Math.cos(angle)];
    const { at } = scenePane(scale(sight, -400), [0, 0, 0], 800, 600, { orthographic: true });
    return { at, sight };
  }
  /** One bite at each place. Returns what was said on the way. */
  async function stroke(places: ToolPointer[], held = false): Promise<Set<string>> {
    const told = new Set<string>();
    places.forEach((place, i) => {
      if (held && OVER.test(view().hint ?? '')) return;
      if (i) drill.move!(place, 0, 0);
      else drill.down!(place);
      told.add(view().hint ?? '');
    });
    drill.up!(places.at(-1)!);
    await finish();
    return told;
  }
  /** How deep the first wall on the lines of sight was drilled, and how thick it is where nothing of it is left */
  function pit(before: MeshData, sight: Vec3): { deepest: number; opened: number } {
    const across: Vec3 = [-sight[2], 0, sight[0]];
    const found = { deepest: 0, opened: 0 };
    for (let x = -9.03; x < 9; x += 0.5) for (let y = -9.02; y < 9; y += 0.5) {
      const start: Vec3 = [across[0] * x - 50 * sight[0], y, across[2] * x - 50 * sight[2]];
      const [wall] = solidIntervals(before, start, sight);
      if (!wall) continue;
      const left = solidIntervals(shown(), start, sight).filter(([from]) => from < wall[1] - 1e-3);
      found.deepest = Math.max(found.deepest, (left[0]?.[0] ?? wall[1]) - wall[0]);
      if (!left.length) found.opened = Math.max(found.opened, wall[1] - wall[0]);
    }
    return found;
  }

  it.each((['round', 'cylinder', 'matchhead'] as const).flatMap((burr) => [0, 30, 60].map((degrees) => [burr, degrees] as const)))('is never opened where it is thicker, with the %s burr at %i degrees', async (burr, degrees) => {
    // So thick along the line of sight, and the curved one a little more
    for (const [thick, isCurved, drawn] of [[3.05, false, false], [3.5, false, true], [3.2, true, true], [5, true, false]] as const) {
      const what = `${thick} mm, ${isCurved ? 'curved' : 'flat'}, ${drawn ? 'drawn along' : 'held still'}`;
      const normalMm = thick * Math.cos((degrees * Math.PI) / 180);
      const bone = isCurved ? curved(normalMm) : flat(normalMm);
      const { at, sight } = await openAt(bone, degrees, burr);
      const on = (x: number, y: number): ToolPointer => at([x, y, heightOn(isCurved, x, y)]);
      const row = (from: [number, number], to: [number, number]): ToolPointer[] => Array.from({ length: 9 }, (_, i) => on(from[0] + ((to[0] - from[0]) * i) / 8, from[1] + ((to[1] - from[1]) * i) / 8));
      const told = drawn ? await stroke([...row([0, -3], [0, 3]), ...row([0, 3], [0, -3]), ...row([-3, 0], [3, 0]), ...row([3, 0], [-3, 0]), ...row([1, -3], [1, 3])]) : await stroke(Array.from({ length: 30 }, () => on(0.3, 0.2)), true);
      const { deepest, opened } = pit(bone, sight);
      expect(opened, what).toBe(0);
      expect(deepest, what).toBeLessThan(LIMIT + 0.05);
      // The deepest place of a pit in a slope is an edge, which can lie between two of the lines.
      expect(deepest, what).toBeGreaterThan(LIMIT - 0.3 - 0.5 * Math.tan((degrees * Math.PI) / 180));
      if (!drawn) expect([...told].at(-1), what).toMatch(/^Depth limit reached/);
      expect([...told].filter((words) => words.startsWith('The drill is through')), what).toEqual([]);
    }
  });

  it('can be opened where it is thinner, and the drill says so', async () => {
    const bone = mergeMeshes([flat(2), boxMesh([56, 56, 6], 7, [0, 0, -60])]);
    for (const burr of ['round', 'cylinder', 'matchhead'] as const) {
      const { at, sight } = await openAt(bone, 0, burr);
      const told = [...(await stroke(Array.from({ length: 30 }, () => at([0.3, 0.2, 0])), true))];
      expect(told.at(-1), burr).toMatch(/^The drill is through here/);
      expect(pit(bone, sight).opened, burr).toBeCloseTo(2, 3);
    }
  });

  it('does not keep the drill from bone that lies deeper, behind the edge of an opening of an earlier step', async () => {
    // A wall of 5 mm with an opening, and bone that begins 14 mm behind it. Part of a burr of 12 mm is under the wall then, and not in it.
    const opened = (await createGeometryEngine().subtractTools(flat(5), [{ kind: 'frustum', a: [0, 0, 10], b: [0, 0, -12], radiusA: 15, radiusB: 15 }])).mesh;
    const bone = mergeMeshes([opened, boxMesh([56, 56, 12], 7, [0, 0, -25])]);
    const { at } = await openAt(bone, 0, 'round');
    setOptions('drill', { diameterMm: 12 });
    await stroke(Array.from({ length: 12 }, () => at([-14, 0, -19])), true);
    const line = solidIntervals(shown(), [-14, 0.3, 50], [0, 0, -1]);
    expect(line[0][0] - 50 - 19).toBeGreaterThan(2.7);
    expect(line[0][0] - 50 - 19).toBeLessThan(3.05);
    expect(solidIntervals(shown(), [-15.5, 0.3, 50], [0, 0, -1])[0]).toEqual([expect.closeTo(50, 3), expect.closeTo(55, 3)]);
  });

  it('does not count the space behind the edge of an opening in a thin wall as bone', async () => {
    // The back wall of an opened sinus: bone of 6 mm that begins 9 or 12 mm behind a wall that the limit lets the drill open.
    for (const [thick, spaceMm] of [[1.5, 12], [2.5, 9]] as const) {
      const opened = (await createGeometryEngine().subtractTools(flat(thick), [{ kind: 'frustum', a: [0, 0, 10], b: [0, 0, -9], radiusA: 15, radiusB: 15 }])).mesh;
      const top = -thick - spaceMm;
      const bone = mergeMeshes([opened, boxMesh([56, 56, 6], 7, [0, 0, top - 3])]);
      for (const burr of ['round', 'cylinder', 'matchhead'] as const) {
        const what = `${burr}, wall of ${thick} mm`;
        const { at, sight } = await openAt(bone, 0, burr);
        setOptions('drill', { diameterMm: 4 });
        const told = await stroke(Array.from({ length: 12 }, () => at([-14, 0, top])), true);
        expect([...told][0], what).not.toMatch(OVER);
        const [behind] = solidIntervals(shown(), [-13.9, 0.1, 0], [0, 0, -1]);
        expect(-behind[0] - top, what).toBeLessThan(-1);
        expect(-behind[0] - top, what).toBeGreaterThan(-LIMIT - 0.05);
        expect(pit(bone, sight).opened, what).toBeLessThanOrEqual(thick);
      }
    }
  });

  it('is kept at the edge of an opening on a slope, where a line of sight just beside the edge is the longest in the burr', async () => {
    // Bone of 7 mm that ends at x = 0
    const bone = boxMesh([28, 56, 7], 7, [-14, 0, -3.5]);
    for (const burr of ['round', 'cylinder', 'matchhead'] as const) for (const degrees of [-60, -30, 30]) {
      const { at, sight } = await openAt(bone, degrees, burr);
      await stroke(Array.from({ length: 12 }, () => at([-1.5, 0.2, 0])), true);
      let deepest = 0;
      for (let x = -8.013; x < 8; x += 0.05) {
        const start: Vec3 = [-sight[2] * x - 50 * sight[0], 0.21, sight[0] * x - 50 * sight[2]];
        const [wall] = solidIntervals(bone, start, sight);
        if (wall) deepest = Math.max(deepest, (solidIntervals(shown(), start, sight)[0]?.[0] ?? wall[1]) - wall[0]);
      }
      expect(deepest, `${burr}, ${degrees} degrees`).toBeLessThan(LIMIT + 0.05);
      expect(deepest, `${burr}, ${degrees} degrees`).toBeGreaterThan(LIMIT - 0.8);
    }
  });

  it('lets a later step go on in an older pit, also at another slant', async () => {
    for (const burr of ['round', 'cylinder', 'matchhead'] as const) {
      const { at } = await openAt(flat(7), 0, burr);
      await stroke(Array.from({ length: 12 }, () => at([0, 0, 0])), true);
      addStep('Deeper');
      const slanted = scenePane([200, 0, 400 * Math.cos(Math.PI / 6)], [0, 0, 0], 800, 600, { orthographic: true });
      let removedMl = 0;
      for (const x of [0, 1]) {
        useCarving.setState({ lastRemovedMl: 0 });
        setView({ hint: null });
        await stroke(Array.from({ length: 12 }, () => slanted.at([x, 0, 0])), true);
        removedMl += useCarving.getState().lastRemovedMl ?? 0;
      }
      // The rim of the older pit, which the burr touches on the way in, does not stop it after the first bite. But what lies under that rim is as
      // deep as the lines of sight through the rim say, and a round end has most of its surface there.
      expect(removedMl, burr).toBeGreaterThan(burr === 'cylinder' ? 0.02 : 0.01);
    }
  });

  it('holds below the rim of an older pit that hangs over its floor', async () => {
    // A pit of 6 mm was drilled at 20 degrees, 3 mm deep. Seen from the front, its floor reaches under the bone on one side.
    const [sin, cos] = [Math.sin(Math.PI / 9), Math.cos(Math.PI / 9)];
    const pitted = (await createGeometryEngine().subtractTools(flat(9), [{ kind: 'frustum', a: [-20 * sin, 0, 20 * cos], b: [3 * sin, 0, -3 * cos], radiusA: 3, radiusB: 3 }])).mesh;
    for (const burr of ['round', 'matchhead'] as const) {
      const { at, sight } = await openAt(pitted, 0, burr);
      await stroke(Array.from({ length: 20 }, () => at([1, 0.1, 0])), true);
      const { deepest, opened } = pit(pitted, sight);
      expect(opened, burr).toBeLessThan(LIMIT); // the thin edge of the rim can go
      expect(deepest, burr).toBeLessThan(LIMIT + 0.05);
      expect(useCarving.getState().lastRemovedMl ?? 0, burr).toBeGreaterThan(0.005);
    }
  });

  it('is reached in bites that go as far below the last one each, with any burr, also before they are stored', async () => {
    // 1.4 mm each, in 20 mm of bone and without a limit
    for (const burr of ['round', 'cylinder', 'matchhead'] as const) {
      const { at, sight } = await openAt(flat(20), 0, burr, 0);
      await stroke(Array.from({ length: 5 }, () => at([0.3, 0.2, 0])));
      expect(pit(flat(20), sight).deepest, burr).toBeCloseTo(5 * 1.4, 0);
    }
  });
});

describe('the drill once it is through', () => {
  const box = (size: Vec3, center: Vec3): MeshData => boxMesh(size, 6, center);
  const volumeMl = (mesh: MeshData): number => enclosedVolume(mesh)! / 1000;
  /** Presses the drill on a place, for as many bites */
  async function press(at: ToolPointer, bites: number): Promise<void> {
    drill.down!(at);
    for (let i = 1; i < bites; i++) {
      await new Promise((done) => setTimeout(done));
      drill.move!(at, 0, 0);
    }
    drill.up!(at);
    await finish();
  }
  /** Where the bone on a vertical line begins and ends, from above */
  const bone = (x = 0, y = 0): [number, number][] => solidIntervals(shown(), [x, y, 200], [0, 0, -1]).map(([from, to]) => [200 - from, 200 - to]);

  it('leaves the far side of the skull alone, in this press and in the next one', async () => {
    await open(0);
    const at = scenePane([0, 0, 420], [0, 0, 0]).at([0, 0, 85]);
    await press(at, 20);
    expect(view().hint).toBe('The drill is through here. It does not go on behind a gap. To drill what lies there, add a step first.');
    expect(bone()).toHaveLength(1);
    const left = volumeMl(shown());
    expect(volumeMl(SKULL) - left).toBeLessThan(0.12);
    await press(at, 20);
    expect(volumeMl(shown())).toBeCloseTo(left, 6);
    expect(currentStage().operations).toHaveLength(1);
    // Beside the hole there is bone to drill, and a step later also behind it.
    setView({ hint: null });
    await press(scenePane([0, 0, 420], [0, 0, 0]).at([4, 0, 85]), 5);
    expect(volumeMl(shown())).toBeLessThan(left - 0.005);
    expect(view().hint).toMatch(/^Hold on the bone/);
    addStep('Deeper');
    await press(at, 2);
    expect(bone()[0][0]).toBeLessThan(-78.5);
  });

  it('goes on from the floor of the pit in a large bone, of which only the part around the burr is shown as it is by then', async () => {
    const large = boxMesh([60, 60, 12], 90, [0, 0, -6]);
    for (const burr of ['round', 'cylinder', 'matchhead'] as const) {
      await openBench({ skull: large });
      setOptions('drill', { burr, diameterMm: 16, depthMm: 0, targets: 'bone', step: '' });
      drill = toolById('drill')!;
      drill.activate!();
      const at = scenePane([0, 0, 420], [0, 0, 0]).at([0, 0, 0]);
      drill.down!(at);
      await vi.waitFor(() => expect(live.objects.get('skull')).toMatchObject({ block: {}, carve: [] }), { timeout: 30_000 });
      drill.move!(at, 0, 0);
      expect(view().hint, burr).toMatch(/^Hold on the bone/);
      drill.up!(at);
      await finish();
      expect(bone()[0][0], burr).toBeCloseTo(-2 * 1.4, 1);
    }
  }, 60_000);

  it('does not go on in the vertebral body behind the canal, and does not count the depth limit anew there', async () => {
    const lamina = box([40, 20, 6], [0, 0, 30]);
    const body = box([40, 30, 25], [0, 0, 0]);
    await openBench({ skull: mergeMeshes([lamina, body]) });
    setOptions('drill', { burr: 'round', diameterMm: 5, depthMm: 12, targets: 'bone', step: '' });
    drill = toolById('drill')!;
    drill.activate!();
    await press(scenePane([0, 0, 420], [0, 0, 0]).at([0, 0, 33]), 24);
    expect(bone()).toHaveLength(1);
    expect(bone()[0][0]).toBeCloseTo(12.5, 3);
    expect(view().hint).toMatch(/^The drill is through here/);
  });

  it('does not slip through an opening of an earlier step while it is moved, and follows bone that slopes away', async () => {
    const opening: ToolSolid = { kind: 'frustum', a: [0, 0, 120], b: [0, 0, 20], radiusA: 15, radiusB: 15 };
    await openBench({ skull: (await createGeometryEngine().subtractTools(SKULL, [opening])).mesh });
    setOptions('drill', { burr: 'round', diameterMm: BURR_MM, depthMm: 0, targets: 'bone', step: '' });
    drill = toolById('drill')!;
    drill.activate!();
    const { at } = scenePane([0, 0, 420], [0, 0, 0]);
    const far = () => solidIntervals(shown(), [0, 0, 200], [0, 0, -1])[0][0];
    const before = far();
    // From the edge of the opening across it, a stop over the far side of the skull, and back to the other edge.
    drill.down!(at([18, 0, 83]));
    for (const x of [0, 0, 0]) drill.move!(at([x, 0, 85]), 0, 0);
    expect(view().hint).toBe('What lies here is behind a gap. Let go and press again to drill it.');
    drill.move!(at([-18, 0, 83]), 0, 0);
    expect(view().hint).toMatch(/^Hold on the bone/);
    // One wide step of the pointer down the side of the head: the bone lies 40 mm deeper there, and is the same.
    drill.move!(at([-74, 0, 42]), 0, 0);
    expect(view().hint).toMatch(/^Hold on the bone/);
    drill.up!(at([-74, 0, 42]));
    await finish();
    expect(far()).toBeCloseTo(before, 6);
    expect(currentStage().operations.at(-1)!.params.strokes).toHaveLength(3 * 8);
    // A press that begins over the far side is meant for it.
    await press(at([0, 0, 85]), 2);
    expect(far()).toBeGreaterThan(before + 0.5);
  });

  it('works on what a clip plane lays open behind the near side', async () => {
    await open(0);
    // Everything above z = 0 is cut away: from above the inside of the skull base is seen.
    changeStage('Clip', (stage) => ({ ...stage, clips: [{ id: 'plane', name: 'Plane', normal: [0, 0, -1], constant: 0, enabled: true, scope: null }] as typeof stage.clips }));
    await press(scenePane([0, 0, 420], [0, 0, 0]).at([0, 0, -78]), 6);
    expect(view().hint).toMatch(/^Hold on the bone/);
    expect(bone()).toHaveLength(2);
    expect(bone()[0][1]).toBeCloseTo(78, 3);
    expect(bone()[1][0]).toBeLessThan(-79);
  });

  it('stops also where a clip plane lies along the line of sight, in a parallel and in a perspective view', async () => {
    const along = (): [number, number][] => solidIntervals(shown(), [200, 0, 0], [-1, 0, 0]).map(([from, to]) => [200 - from, 200 - to]);
    const clip = (...planes: [Vec3, number][]): void => changeStage('Clip', (stage) => ({ ...stage, clips: planes.map(([normal, constant], i) => ({ id: `plane-${i}`, name: 'Plane', normal, constant, enabled: true, scope: null })) as typeof stage.clips }));
    const planes: [string, ...[Vec3, number][]][] = [['none'], ['axial', [[0, 0, -1], 37.3]], ['axial, turned over', [[0, 0, 1], 37.3]], ['coronal', [[0, 1, 0], 20]], ['axial, and another behind the head', [[0, 0, -1], 37.3], [[1, 0, 0], 81]]];
    for (const orthographic of [true, false]) {
      // From the right, as with key 4. In the middle row the line of sight lies in the planes, also in perspective.
      const from = () => scenePane([420, 0, 0], [0, 0, 0], 800, 600, { up: [0, 0, 1], orthographic });
      expect(from().pane.projection().rayAt(400, 300).direction.map(Math.abs)).toEqual([1, 0, 0]);
      for (const [name, ...list] of planes) {
        const what = `${name}, ${orthographic ? 'parallel' : 'perspective'}`;
        await open(0);
        clip(...list);
        await press(from().pixel(400, 300), 24);
        expect(view().hint, what).toMatch(/^The drill is through here/);
        expect(along(), what).toHaveLength(1);
        expect(along()[0][0], what).toBeCloseTo(-78, 3);
        expect(volumeMl(SKULL) - volumeMl(shown()), what).toBeLessThan(0.12);
      }
      // A second plane takes the near side away: then the far side is what the drill is put on.
      await open(0);
      clip([[0, 0, -1], 37.3], [[-1, 0, 0], 60]);
      await press(from().pixel(400, 300), 6);
      expect(view().hint).toMatch(/^Hold on the bone/);
      expect(along()[0]).toEqual([expect.closeTo(85, 3), expect.closeTo(78, 3)]);
      expect(along()[1][0]).toBeLessThan(-79);
    }
  });

  it('does not stop at a bone that the view leaves out', async () => {
    const [plate, lamina] = [box([40, 40, 6], [0, 0, 60]), box([40, 40, 6], [0, 0, 30])];
    await openBench({ skull: plate, vertebra_c1: lamina });
    setOptions('drill', { burr: 'round', diameterMm: BURR_MM, depthMm: 0, targets: 'bone', step: '' });
    setView({ isolated: ['vertebra_c1'] });
    drill = toolById('drill')!;
    drill.activate!();
    const at = scenePane([0, 0, 420], [0, 0, 0]).at([0, 0, 33]);
    expect(at.hit?.id).toBe('vertebra_c1');
    await press(at, 3);
    setView({ isolated: null });
    expect(view().hint).toMatch(/^Hold on the bone/);
    expect(currentStage().operations.at(-1)!.changes.map((change) => change.mesh_id)).toEqual(['vertebra_c1']);
  });
});

describe('the cut face of a clip plane', () => {
  const clip = (normal: Vec3, constant: number): void => changeStage('Clip', (stage) => ({ ...stage, clips: [{ id: 'plane', name: 'Plane', normal, constant, enabled: true, scope: null }] as typeof stage.clips }));
  const BONE = 'A clip plane cuts the bone here. Turn it off or move it to drill at this place.';
  const inside = (id: string, [x, y, z]: Vec3): boolean => {
    const surface = session().meshes.exact(currentStage().objects.find((o) => o.mesh_id === id)!.version_id)!;
    return solidIntervals(surface, [x, y, z], [0, 0, 1]).some(([from]) => from < 1e-6);
  };
  const wait = () => new Promise((done) => setTimeout(done));

  it('is not drilled, and the drill says why', async () => {
    await open(0);
    // What lies right of x = 40 is hidden. Seen from the right, the bone is a ring there.
    clip([-1, 0, 0], 40);
    const { at } = scenePane([420, 0, 0], [0, 0, 0], 800, 600, { up: [0, 0, 1] });
    for (const place of [[40, 0, 71], [40, 50, 50], [40, -71, 0]] as Vec3[]) {
      setView({ hint: null });
      drill.activate!();
      expect(at(place).hit).toBeNull();
      // The view can be turned from there, as from beside the bone.
      expect(drill.down!(at(place))).toBe(false);
      expect(view().hint).toBe(BONE);
    }
    await finish();
    expect(currentStage().operations).toHaveLength(0);
    // Where a second plane hides what the first one shows, nothing is seen and nothing is said.
    changeStage('Clip', (stage) => ({ ...stage, clips: [...stage.clips, { ...stage.clips[0], id: 'second', normal: [0, 0, -1], constant: 60 }] }));
    setView({ hint: null });
    expect(drill.down!(at([40, 0, 71]))).toBe(false);
    expect(view().hint ?? '').not.toContain('clip plane');
    // In the hollow of the skull there is no cut face, and what is seen behind it can be drilled.
    expect(await click(at([40, 0, 0]))).toBeGreaterThan(0);
    expect(view().hint).toMatch(/^Hold on the bone/);
  });

  it('is no longer named once the drill is pressed beside the bone, also after the plane was turned off', async () => {
    await open(0);
    clip([-1, 0, 0], 40);
    const { at } = scenePane([420, 0, 0], [0, 0, 0], 800, 600, { up: [0, 0, 1] });
    const beside = at([40, 0, 130]);
    expect(drill.down!(at([40, 0, 71]))).toBe(false);
    expect(view().hint).toBe(BONE);
    expect(drill.down!(beside)).toBe(false);
    expect(view().hint).toMatch(/^Hold on the bone/);
    drill.down!(at([40, 0, 71]));
    expect(view().hint).toBe(BONE);
    changeStage('Clip', (stage) => ({ ...stage, clips: [] }));
    drill.down!(beside);
    expect(view().hint).toMatch(/^Hold on the bone/);
  });

  it('is left alone also by a drill that is moved onto it, and the bone beside it is drilled', async () => {
    await open(0);
    clip([-1, 0, 0], 40);
    const { at } = scenePane([300, 0, 300], [0, 0, 0]);
    const [surface, face]: Vec3[] = [[30, 0, Math.sqrt(85 * 85 - 900)], [40, 0, 71]];
    drill.down!(at(surface));
    expect(view().hint).toMatch(/^Hold on the bone/);
    for (let i = 0; i < 12; i++) {
      drill.move!(at(face), 0, 0);
      expect(view().hint).toBe(BONE);
      if (i % 4 === 0) await wait();
    }
    drill.move!(at(surface), 0, 0);
    expect(view().hint).toMatch(/^Hold on the bone/);
    drill.up!(at(surface));
    await finish();
    expect(inside('skull', [30, 0, surface[2] - 0.5])).toBe(false);
    for (const x of [39.9, 39, 38, 37]) expect(inside('skull', [x, 0, 71])).toBe(true);
    // Nor the far side of the skull, which lies behind it
    expect(enclosedVolume(SKULL)! - enclosedVolume(shown())!).toBeLessThan(50);
  });

  it('is not aspirated, either', async () => {
    const tumor = icosphere(15, 8);
    await openBench({ tumor });
    setOptions('resect', { method: 'aspirate', diameterMm: 8, targets: 'tumor' });
    setView({ tool: 'resect', hint: null });
    drill = toolById('resect')!;
    drill.activate!();
    clip([0, 0, -1], 5);
    const { at } = scenePane([0, -200, 200], [0, 0, 0]);
    expect(drill.down!(at([0, 0, 5]))).toBe(false);
    expect(view().hint).toBe('A clip plane cuts the tissue here. Turn it off or move it to remove tissue at this place.');
    drill.down!(at([0, -15, 0]));
    drill.move!(at([0, 0, 5]), 0, 0);
    expect(view().hint).toMatch(/^A clip plane cuts the tissue here/);
    drill.up!(at([0, 0, 5]));
    await finish();
    expect(inside('tumor', [0, -14, 0])).toBe(false);
    for (const z of [4.9, 4, 3]) expect(inside('tumor', [0, 0, z])).toBe(true);
  });
});

describe('a surface from before drilling that cannot be loaded', () => {
  const FAILED = 'The surface of the bone here from before drilling could not be loaded. Without it the drill cannot tell how deep it is or when it is through. Hold it here to try again.';
  const C1 = icosphere(12, 8, [0, 0, 110]);
  /** A skull and a vertebra beside it that were both drilled in this step; the surface of one from before that is not in memory and the server does not answer. */
  async function openLost(lost: string, depthMm: number): Promise<{ arrive(): void; tries: () => number }> {
    await openBench({ skull: SKULL, vertebra_c1: C1 });
    setOptions('drill', { burr: 'round', diameterMm: BURR_MM, depthMm: 0, targets: 'bone', step: '' });
    setView({ tool: 'drill', hint: null });
    drill = toolById('drill')!;
    drill.activate!();
    for (const place of [[85, 0, 0], [12, 0, 110]] as Vec3[]) await click(scenePane([420, 0, place[2]], [0, 0, place[2]], 800, 600, { up: [0, 0, 1] }).at(place));
    expect(new Set(currentStage().operations.flatMap((operation) => operation.changes.map((change) => change.mesh_id)))).toEqual(new Set(['skull', 'vertebra_c1']));
    const { meshes } = session();
    const [exact, load] = [meshes.exact.bind(meshes), meshes.load.bind(meshes)];
    let there = false;
    let tries = 0;
    vi.spyOn(meshes, 'exact').mockImplementation((id) => (id === `${lost}-v1` && !there ? null : exact(id)));
    vi.spyOn(meshes, 'load').mockImplementation((version, priority) => {
      if (version.id !== `${lost}-v1`) return load(version, priority);
      tries++;
      return there ? load(version, priority) : Promise.reject(new Error('No connection.'));
    });
    setOptions('drill', { depthMm });
    setView({ hint: null });
    return { arrive: () => void (there = true), tries: () => tries };
  }
  const from = (z: number) => scenePane([420, 0, z], [0, 0, z], 800, 600, { up: [0, 0, 1] });
  async function hold(p: ToolPointer, bites: number): Promise<void> {
    drill.down!(p);
    for (let i = 1; i < bites; i++) {
      await new Promise((done) => setTimeout(done));
      drill.move!(p, 0, 0);
    }
    drill.up!(p);
    await finish();
  }

  it('keeps the drill out of that bone, with the reason, until it is there', async () => {
    for (const depthMm of [0, 3]) {
      const { arrive, tries } = await openLost('skull', depthMm);
      const before = currentStage();
      const place = from(0).at([85, 0, 0]);
      await hold(place, 30);
      expect(view().hint, `${depthMm}`).toBe(FAILED);
      expect(currentStage(), `${depthMm}`).toBe(before);
      expect(tries(), `${depthMm}`).toBe(1);
      // Held on, it asks again after a few seconds, and drills once the surface is there.
      arrive();
      const now = performance.now();
      vi.spyOn(performance, 'now').mockReturnValue(now + 4000);
      await hold(place, 4);
      expect(view().hint, `${depthMm}`).toMatch(depthMm ? /^Depth limit reached|^Hold on the bone/ : /^Hold on the bone/);
      expect(currentStage().operations.length, `${depthMm}`).toBe(before.operations.length + 1);
      drill.deactivate!();
      vi.restoreAllMocks();
    }
  });

  it('keeps it out of what lies behind the hole in that bone as well, where it would stop otherwise', async () => {
    const top = (at: Vec3) => scenePane([at[0], 0, 420], [at[0], 0, 0]).at(at);
    await openBench({ skull: boxMesh([60, 40, 6], 30, [0, 0, 60]), vertebra_c1: boxMesh([60, 40, 6], 30, [0, 0, 30]) });
    setOptions('drill', { burr: 'round', diameterMm: BURR_MM, depthMm: 0, targets: 'bone', step: '' });
    setView({ tool: 'drill', hint: null });
    drill = toolById('drill')!;
    drill.activate!();
    await hold(top([0, 0, 63]), 24);
    expect(view().hint).toMatch(/^The drill is through here/);
    // The step that the surface from before is taken from is not in memory, and the server does not answer.
    const { meshes } = session();
    const [exact, load] = [meshes.exact.bind(meshes), meshes.load.bind(meshes)];
    vi.spyOn(meshes, 'exact').mockImplementation((id) => (id === 'skull-v1' ? null : exact(id)));
    vi.spyOn(meshes, 'load').mockImplementation((version, priority) => (version.id === 'skull-v1' ? Promise.reject(new Error('No connection.')) : load(version, priority)));
    const before = currentStage();
    const behind = top([0, 0, 33]);
    expect(behind.hit?.id).toBe('vertebra_c1');
    await hold(behind, 12);
    expect(view().hint).toBe(FAILED);
    expect(currentStage()).toBe(before);
    // Where the skull was not drilled, nothing of it is missing in front: beside its edge the vertebra is drilled.
    changeStage('Move', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'vertebra_c1' ? { ...o, transform: [...o.transform.slice(0, 12), 20, 0, 0, 1] as typeof o.transform } : o)) }));
    await hold(top([40, 0, 33]), 3);
    expect(view().hint).toMatch(/^Hold on the bone/);
    expect(currentStage().operations.at(-1)!.params.targets).toEqual(['vertebra_c1']);
  });

  it('does not keep it out of another bone, and leaves the one alone that is not known', async () => {
    for (const depthMm of [0, 3]) {
      await openLost('vertebra_c1', depthMm);
      const before = currentStage();
      const c1 = before.objects.find((o) => o.mesh_id === 'vertebra_c1')!.version_id;
      await hold(from(0).at([85, 0, 0]), 24);
      expect(view().hint, `${depthMm}`).toMatch(depthMm ? /^Depth limit reached/ : /^The drill is through here/);
      expect(currentStage().operations.length, `${depthMm}`).toBe(before.operations.length + 1);
      expect(currentStage().operations.at(-1)!.params.targets, `${depthMm}`).toEqual(['skull']);
      // One wall, not two
      expect(solidIntervals(shown(), [200, 0, 0], [-1, 0, 0]).length, `${depthMm}`).toBe(depthMm ? 2 : 1);
      await hold(from(110).at([12, 0, 110]), 5);
      expect(view().hint, `${depthMm}`).toBe(FAILED);
      expect(currentStage().objects.find((o) => o.mesh_id === 'vertebra_c1')!.version_id, `${depthMm}`).toBe(c1);
      drill.deactivate!();
      vi.restoreAllMocks();
    }
  });
});

describe('the corridor tool', () => {
  const path = (id: string, purpose: string) => ({ id, name: id, purpose, points: [[0, 0, 30], [0, 0, 5]], color: '#ffffff', visible: true, preferred: false, corridor: { shape: 'none', entry_radius_mm: 4, target_radius_mm: 4 }, implant: null, notes: '' });
  it('asks for a path while the step has only an electrode or a screw', async () => {
    await openBench({ skull: SKULL });
    drill = toolById('corridor')!;
    const hint = (...paths: ReturnType<typeof path>[]): string => {
      changeStage('Plan', (stage) => ({ ...stage, trajectories: paths as unknown as typeof stage.trajectories }));
      drill.activate!();
      return view().hint!;
    };
    const none = 'Place a trajectory first; the corridor follows it.';
    expect(hint()).toBe(none);
    expect(hint(path('electrode', 'electrode'), path('screw', 'screw'))).toBe(none);
    expect(hint(path('electrode', 'electrode'), path('approach', 'surgical'))).toMatch(/^The corridor follows/);
  });
});

describe('a drill that is held until it is through', () => {
  const box = (size: Vec3, cell: number, center: Vec3): MeshData => boxMesh(size, cell, center);
  const away = /^The drill is through here\./;
  const intervals = () => solidIntervals(shown(), [0, 0, 200], [0, 0, -1]).map((ends) => ends.map((d) => 200 - d));
  const at = (height: number): ToolPointer => scenePane([0, 0, 420], [0, 0, 0]).at([0, 0, height]);
  const press = async (p: ToolPointer, bites = 30): Promise<void> => {
    setView({ hint: null });
    drill.down!(p);
    for (let i = 0; i < bites && !/^(Depth limit|The drill is through)/.test(view().hint ?? ''); i++) {
      await new Promise((done) => setTimeout(done));
      drill.move!(p, 0, 0);
    }
    drill.up!(p);
    await finish();
  };
  async function openWith(skull: MeshData, depthMm: number): Promise<void> {
    await openBench({ skull });
    setOptions('drill', { burr: 'round', diameterMm: BURR_MM, depthMm, targets: 'bone', step: '' });
    setView({ tool: 'drill', hint: null });
    drill = toolById('drill')!;
    drill.activate!();
  }

  it('stops there also with a depth limit that is deeper than the bone', async () => {
    await openWith(SKULL, 9);
    const whole = intervals();
    expect(whole).toHaveLength(2);
    await press(at(85));
    expect(view().hint).toMatch(away);
    expect(intervals()).toEqual([whole[1]]);
  });

  it('does not leave the bone it was put on for what is seen through an opening', async () => {
    const plate = box([80, 80, 6], 1, [0, 0, 82]);
    const { mesh: open } = await session().geometry.subtractTools(plate, [{ kind: 'frustum', a: [0, 0, 100], b: [0, 0, 60], radiusA: 8, radiusB: 8 }]);
    await openWith(mergeMeshes([open, box([80, 80, 6], 1, [0, 0, -82])]), 0);
    const pane = scenePane([0, 0, 420], [0, 0, 0]);
    drill.down!(pane.at([-12, 0, 85]));
    for (let x = -11; x <= 12; x++) drill.move!(pane.at([x, 0, 85]), 0, 0);
    drill.up!(pane.at([12, 0, 85]));
    await finish();
    const top = (x: number) => solidIntervals(shown(), [x, 0, 200], [0, 0, -1]).map(([from]) => 200 - from)[0];
    expect(top(-10)).toBeLessThan(84.5);
    expect(top(0)).toBeCloseTo(-79, 3);
    expect(top(10)).toBeLessThan(84.5);
  });

  it('ends at the depth limit in bone whose parts overlap, and goes through both without one', async () => {
    // 10 mm of bone in two plates, and the other side of the head
    const plates = mergeMeshes([box([40, 40, 6], 4, [0, 0, 78]), box([30, 30, 6], 4, [0, 0, 82]), box([40, 40, 6], 4, [0, 0, -82])]);
    for (const depthMm of [3, 5, 7]) {
      await openWith(plates, depthMm);
      await press(at(85));
      expect(view().hint).toMatch(/^Depth limit reached/);
      const depth = 85 - intervals()[0][0];
      expect(depth).toBeGreaterThan(depthMm - 0.2);
      expect(depth).toBeLessThan(depthMm + 0.05);
      expect(intervals().at(-1)!.map(Math.round)).toEqual([-79, -85]);
      drill.deactivate!();
    }
    await openWith(plates, 0);
    await press(at(85), 40);
    expect(view().hint).toMatch(away);
    expect(intervals().map((ends) => ends.map(Math.round))).toEqual([[-79, -85]]);
  });
});

describe('the drill in bone that has its tables as parts of their own', () => {
  const shell = (outer: number, inner: number): MeshData => mergeMeshes([icosphere(outer, 12), flipped(icosphere(inner, 12))]);
  const tables = { outer: shell(85, 82), inner: shell(81, 78) };
  it.each<[string, MeshData[]]>([['the outer one', [tables.outer]], ['the inner one', [tables.inner]], ['both', [tables.outer, tables.inner]]])('stops at the depth limit with %s', async (_which, more) => {
    for (const depthMm of [3, 5]) {
      await openBench({ skull: mergeMeshes([SKULL, ...more]) });
      setOptions('drill', { burr: 'round', diameterMm: BURR_MM, depthMm, targets: 'bone', step: '' });
      setView({ tool: 'drill', hint: null });
      drill = toolById('drill')!;
      drill.activate!();
      const at = scenePane([0, 0, 420], [0, 0, 0]).at([0, 0, 85]);
      drill.down!(at);
      for (let i = 0; i < 40 && !/^(Depth limit|The drill is through)/.test(view().hint ?? ''); i++) {
        await new Promise((done) => setTimeout(done));
        drill.move!(at, 0, 0);
      }
      drill.up!(at);
      await finish();
      expect(view().hint).toMatch(/^Depth limit reached/);
      const depth = solidIntervals(shown(), [0, 0, 200], [0, 0, -1])[0][0] - (200 - 85);
      expect(depth).toBeGreaterThan(depthMm - 0.2);
      expect(depth).toBeLessThan(depthMm + 0.05);
      drill.deactivate!();
    }
  });
});

describe('a tool that is held still', () => {
  it('goes deeper with every bite, also while the strokes before are being stored', async () => {
    await openBench({ skull: icosphere(85, 12) });
    setOptions('drill', { burr: 'round', diameterMm: BURR_MM, depthMm: 0, targets: 'bone', step: '' });
    drill = toolById('drill')!;
    drill.activate!();
    const at = scenePane([0, 0, 420], [0, 0, 0]).at([0, 0, 85]);
    drill.down!(at);
    drill.up!(at);
    const stored = finish();
    expect(useCarving.getState().writing).toBe(true);
    drill.down!(at);
    for (let i = 1; i < 30; i++) drill.move!(at, 0, 0);
    drill.up!(at);
    await stored;
    // 31 bites of a quarter of the diameter
    const depth = solidIntervals(shown(), [0, 0, 200], [0, 0, -1])[0][0] - (200 - 85);
    expect(depth / ((31 * BURR_MM) / 4)).toBeCloseTo(1, 1);
    expect(currentStage().operations).toHaveLength(2);
  });
});

describe('the aspirator', () => {
  const BEHIND = 'What lies here is behind a gap. Let go and press again to remove it.';
  const now = (): MeshData => session().meshes.exact(currentStage().objects.find((o) => o.mesh_id === 'tumor')!.version_id)!;
  /** The tumor on a line from the front, as distances from y = 300 */
  const left = (x = 0): number[][] => solidIntervals(now(), [x, 300, 0], [0, -1, 0]).map((ends) => ends.map(Math.round));
  async function openTumor(tumor: MeshData): Promise<void> {
    await openBench({ tumor });
    setOptions('resect', { method: 'aspirate', diameterMm: 8, targets: 'tumor' });
    setView({ tool: 'resect', hint: null });
    drill = toolById('resect')!;
    drill.activate!();
  }
  /** A press without waiting until what it has removed is stored: the places where the tool refuses to go on */
  async function stroke(places: ToolPointer[]): Promise<number[]> {
    setView({ hint: null });
    const refused: number[] = [];
    for (const [i, at] of places.entries()) {
      if (i) await new Promise((done) => setTimeout(done));
      if (i) drill.move!(at, 0, 0);
      else drill.down!(at);
      if (view().hint === BEHIND) refused.push(i);
    }
    drill.up!(places.at(-1)!);
    return refused;
  }
  async function press(places: ToolPointer[]): Promise<void> {
    await stroke(places);
    await finish();
  }
  const held = (at: ToolPointer, bites = 20): ToolPointer[] => Array.from({ length: bites }, () => at);

  it('stops once it is through the part that it was put on, and a new press removes what is seen behind it', async () => {
    const far = icosphere(10, 8, [0, -40, 0]);
    await openTumor(mergeMeshes([icosphere(6, 8, [0, 60, 0]), far]));
    const at = scenePane([0, 300, 0], [0, 0, 0]).at([0, 66, 0]);
    await press(held(at));
    expect(view().hint).toBe(BEHIND);
    expect(left()).toEqual([[330, 350]]);
    const rest = enclosedVolume(now())!;
    expect(rest).toBeGreaterThan(enclosedVolume(far)!);
    await press(held(at, 3));
    expect(view().hint).not.toBe(BEHIND);
    expect(left()[0][0]).toBeGreaterThan(332);
    expect(currentStage().operations).toHaveLength(2);
  });

  it('removes what lies behind also where the press before is not stored yet', async () => {
    const both = mergeMeshes([icosphere(9, 8, [0, 45, 0]), icosphere(16, 8, [0, -20, 0])]);
    await openTumor(both);
    const pane = scenePane([0, 300, 0], [0, 0, 0]);
    expect(await stroke(held(pane.at([0, 54, 0]), 40))).not.toEqual([]);
    // In small circles over the far part, where the first press has opened the near one
    const circles = Array.from({ length: 40 }, (_, k) => pane.at([1.5 * Math.cos(k / 3), -4, 1.5 * Math.sin(k / 3)]));
    for (const press of [2, 3]) expect(await stroke(circles), `press ${press}`).toEqual([]);
    await finish();
    // A bore of 8 mm through the near one, and one of 11 mm into the far one
    expect(enclosedVolume(now())!).toBeLessThan(enclosedVolume(both)! - 2000);
  });

  it('stops at a cavity, whether it was there or was made before, and bridges a narrow one', async () => {
    const ball = icosphere(20, 10);
    const front = (): ToolPointer => scenePane([0, 300, 0], [0, 0, 0]).at([0, 20, 0]);
    for (const [radius, stops] of [[12, true], [3, false]] as const) {
      await openTumor(mergeMeshes([ball, flipped(icosphere(radius, 8))]));
      await press(held(front(), 60));
      expect(view().hint === BEHIND, `${radius}`).toBe(stops);
      expect(left(), `${radius}`).toEqual(stops ? [[312, 320]] : []);
      drill.deactivate!();
    }
    await openTumor(ball);
    // A bore of 14 mm from the right through the middle, then from the front as far as into it
    setOptions('resect', { diameterMm: 14 });
    await press(held(scenePane([300, 0, 0], [0, 0, 0]).at([20, 0, 0]), 40));
    setOptions('resect', { diameterMm: 4 });
    await press(held(front(), 40));
    expect(view().hint).toBe(BEHIND);
    expect(left()).toEqual([[307, 320]]);
  });

  it('does not take the pit that the same press has made for a gap', async () => {
    await openTumor(icosphere(20, 10));
    setOptions('resect', { diameterMm: 16 });
    const pane = scenePane([0, 300, 0], [0, 0, 0]);
    const stops: number[] = [];
    // To and fro over the ball, lower each time
    for (let k = 0; k < 140; k++) {
      if (k) await new Promise((done) => setTimeout(done));
      const at = pane.at([17 * Math.sin(k / 5), 0, -16 + k / 5]);
      if (k) drill.move!(at, 0, 0);
      else drill.down!(at);
      if (at.hit && view().hint === BEHIND) stops.push(k);
    }
    drill.up!(pane.at([0, 0, 12]));
    await finish();
    expect(stops).toEqual([]);
    expect(currentStage().operations).toHaveLength(1);
    // More than half of the 33 mL: nothing was left out on the way. A tool that is held also cuts by the clock, so a slow machine removes more.
    expect(enclosedVolume(now())!).toBeLessThan(15_000);
  });

  it('follows a surface that slopes away, and does not change to another part on the way', async () => {
    await openTumor(mergeMeshes([icosphere(25, 10), icosphere(25, 10, [30, -90, 0])]));
    const pane = scenePane([0, 300, 0], [0, 0, 0]);
    await press([pane.at([0, 25, 0]), pane.at([24, 7, 0])]);
    expect(view().hint).not.toBe(BEHIND);
    expect(currentStage().operations.at(-1)!.params.strokes).toHaveLength(2 * 8);
    await press([pane.at([0, 20, 0]), pane.at([40, -70, 0]), pane.at([-20, 15, 0])]);
    expect(currentStage().operations.at(-1)!.params.strokes).toHaveLength(2 * 8);
  });
});

describe('bone that is locked in the step', () => {
  const lock = (ids: string[]): void => changeStage('Lock', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, locked: ids.includes(o.mesh_id) })) }));
  const said = () => vi.mocked(toast.info).mock.calls;

  it('is not drilled, and the tool says why, whether it was selected or is all there is', async () => {
    await open(0);
    lock(['skull']);
    const before = planData();
    for (const targets of ['bone', 'selected'] as const) {
      setOptions('drill', { targets });
      vi.mocked(toast.info).mockClear();
      drill.activate!();
      expect(drill.targets!()).toBeNull();
      expect(await click(onSlice([84, 0, 0], [0, 0, 1]))).toBe(0);
      expect(said()).toEqual(Array.from({ length: 2 }, () => ['“Skull” is locked', { description: 'Unlock it in the list on the left to change it.' }]));
    }
    expect(planData()).toBe(before);
    lock([]);
    expect(await click(onSlice([84, 0, 0], [0, 0, 1]))).toBeGreaterThan(0.008);
  });

  it('is passed over by the tools that work on all bone', async () => {
    await open(0);
    await openBench({ skull: SKULL, vertebra_c1: icosphere(10, 8, [0, 0, -110]) });
    lock(['vertebra_c1']);
    vi.mocked(toast.info).mockClear();
    const laminectomy = toolById('laminectomy')!;
    for (const tool of [drill, laminectomy]) {
      tool.activate!();
      expect(tool.targets!()).toEqual(['skull']);
    }
    expect(said()).toEqual([]);
    lock(['skull', 'vertebra_c1']);
    laminectomy.activate!();
    expect(laminectomy.targets!()).toEqual([]);
    expect(said()).toEqual([['“Skull”, “Vertebra_c1” are locked', { description: 'Unlock them in the list on the left to change them.' }]]);
  });
});

describe('a surface that is not loaded yet', () => {
  const tumor = icosphere(15, 12);
  const at = onSlice([0, 0, 14], [0, 0, 1]);

  it('is waited for: a stroke would be seen and leave nothing behind', async () => {
    await openBench({ tumor: null });
    setOptions('resect', { method: 'aspirate', diameterMm: 8, targets: 'tumor' });
    setView({ tool: 'resect', hint: null });
    drill = toolById('resect')!;
    drill.activate!();
    let arrive: () => void = () => undefined;
    const load = vi.spyOn(session().meshes, 'load').mockImplementation(() => new Promise((done) => { arrive = () => void session().meshes.put('tumor-v1', tumor).then(() => done(tumor)); }));
    drill.down!(at);
    expect(view().hint).toBe('The surface is still loading. The tool starts when it is there.');
    expect(useCarving.getState().active).toBe(false);
    expect(load).toHaveBeenCalledOnce();
    arrive();
    await vi.waitFor(() => expect(session().meshes.exact('tumor-v1')).toBeTruthy());
    // Held on, it begins.
    drill.move!(at, 0, 0);
    expect(view().hint).toBe('Hold on the tumor to remove it, or choose a method on the right.');
    drill.up!(at);
    await finish();
    expect(currentStage().operations).toMatchObject([{ type: 'carve', label: 'Aspirate tumor' }]);
  });

  it('is not cut when it cannot be loaded, and that is said', async () => {
    await openBench({ nodule: null }, [structure('nodule', { structure: 'tumor' })]);
    setView({ tool: 'resect', hint: null });
    drill = toolById('resect')!;
    drill.activate!();
    vi.spyOn(session().meshes, 'load').mockRejectedValue(new Error('No connection.'));
    drill.down!(at);
    await new Promise((done) => setTimeout(done));
    drill.move!(at, 0, 0);
    expect(view().hint).toBe('The surface could not be loaded, so nothing can be removed from it.');
    drill.up!(at);
    await finish();
    expect(currentStage().operations).toEqual([]);
  });
});

describe('what is taken away by hand', () => {
  it('is called after the structure that was cut, in a step that fits it', async () => {
    const work = async (tool: 'drill' | 'resect', selectedMesh: string): Promise<string[]> => {
      await openBench({ skull: icosphere(30, 12), brain: icosphere(30, 12), edema: icosphere(30, 12), tumor: icosphere(30, 12) });
      setOptions('drill', { burr: 'round', diameterMm: 6, depthMm: 0, targets: 'selected', step: 'Anterior clinoidectomy' });
      setOptions('resect', { method: 'aspirate', diameterMm: 6, targets: 'selected' });
      setView({ tool, selectedMesh });
      drill = toolById(tool)!;
      await click(scenePane([0, 0, 300], [0, 0, 0]).at([0, 0, 30]));
      const stage = currentStage();
      return [...stage.operations.map((o) => o.label), stage.kind];
    };
    expect(await work('drill', 'skull')).toEqual(['Anterior clinoidectomy', 'skull_base_drilling']);
    expect(await work('drill', 'brain')).toEqual(['Drill Brain', 'corridor']);
    expect(await work('resect', 'tumor')).toEqual(['Aspirate tumor', 'resection']);
    expect(await work('resect', 'edema')).toEqual(['Aspirate Edema', 'corridor']);
  });
});
