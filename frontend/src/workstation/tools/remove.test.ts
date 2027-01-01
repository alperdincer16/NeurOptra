import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { solidIntervals } from '@/lib/surgery/chart';
import { normalize, scale } from '@/lib/vec';
import { session } from '../session';
import { finish, useCarving } from '../state/carving';
import { openBench, scenePane } from '../state/edit.fixtures';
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
