import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Segmentation, Series, Vec3 } from '@/lib/api/types';
import { along, dot, rotate, sub, transformPoint } from '@/lib/vec';
import { toast } from '@/components/ui';
import { gridOf, stepSlices } from '../engine/volume';
import { useCase } from '../state/case';
import { resetMaskEdits } from '../state/masks';
import { fakeSession, makeSegmentation, makeSeries, middleOf, slicePane, slicePointer } from '../state/masks.fixtures';
import { DEFAULTS, setOptions } from '../state/tool-options';
import { resetView, setView, sliceAxes, view, type SliceKind } from '../state/view';
import './segment';
import { toolById } from './types';

const fake = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/components/ui', () => ({ toast: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('../session', async (original) => ({ ...(await original<typeof import('../session')>()), session: () => fake.session, hasSession: () => fake.session !== null }));
// Timers are those of the test, and the page listens to nothing.
vi.stubGlobal('window', Object.assign(Object.create(globalThis) as object, { addEventListener: () => undefined, removeEventListener: () => undefined }));

let session: ReturnType<typeof fakeSession>;
let series: Series;
let mask: Segmentation;

/** Opens a workstation with one empty segmentation on a generated series, the crosshair in the middle of the image. */
async function open(made: Series): Promise<void> {
  series = made;
  mask = makeSegmentation('tumor', series);
  session = fakeSession();
  fake.session = session;
  useCase.setState({ series: [series], segmentations: [mask], readOnly: false, ended: null });
  setView({ seriesId: series.id, selectedSegmentation: mask.id, cursor: middleOf(series) });
  await session.masks.load(mask, series);
}
const volume = () => session.masks.volumes.get(series.id)!;
const painted = () => volume().count(mask.id);
/** Voxel indices the mask spans along each axis; null when it is empty. */
function extent(): Vec3 | null {
  const box = volume().boundsOf(mask.id);
  return box && [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
}
const erase = () => volume().write(mask.id, new Uint8Array(series.dims[0] * series.dims[1] * series.dims[2]));
/** Presses and releases a tool at a point of a pane, in millimetres from the middle of the image. */
function click(tool: string, kind: SliceKind, right = 0, up = 0): void {
  const p = slicePointer(kind, series, right, up);
  toolById(tool)!.down!(p);
  toolById(tool)!.up?.(p);
}
/** Puts the crosshair on a position given in voxels. */
const lookAt = (voxel: Vec3): void => setView({ cursor: transformPoint(gridOf(series).worldFromVoxel, voxel) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(toast.info).mockClear();
  resetMaskEdits();
  resetView();
  setOptions('brush', DEFAULTS.brush);
  setOptions('grow', DEFAULTS.grow);
});

describe('tools that work on the slice in view', () => {
  // Sizes and spacings of ordinary head images. The middle of the image lies between two voxel
  // layers on every axis with an even number of voxels.
  const images: [string, Vec3, Vec3][] = [
    ['0.8 mm isotropic', [64, 64, 56], [0.8, 0.8, 0.8]],
    ['0.9 x 0.9 x 3 mm', [58, 66, 22], [0.9, 0.9, 3]],
    ['0.4688 x 0.4688 x 5 mm', [96, 96, 16], [0.4688, 0.4688, 5]],
  ];
  const origin = (dims: Vec3, spacing: Vec3): Vec3 => [-dims[0] * spacing[0] * 0.5 + 0.37, -dims[1] * spacing[1] * 0.5 - 1.13, -dims[2] * spacing[2] * 0.5 + 2.71];

  it.each(images)('paint one voxel layer when the wheel moves the slice from the middle of the image: %s', async (_name, dims, spacing) => {
    await open(makeSeries(dims, spacing, { origin: origin(dims, spacing) }));
    setOptions('brush', { diameterMm: 6, shape: 'disc' });
    const layers: number[] = [];
    const steps = Math.floor(dims[2] / 2) - 2;
    setView({ cursor: along(view().cursor, [0, 0, 1], -steps * spacing[2]) });
    for (let step = -steps; step <= steps; step++) {
      erase();
      click('brush', 'axial', 1.3, -0.6);
      layers.push(extent()?.[2] ?? 0);
      setView({ cursor: along(view().cursor, [0, 0, 1], spacing[2]) });
    }
    expect(layers).toEqual(layers.map(() => 1));
  });

  it.each(images)('paint the one layer nearest to the slice, on every pane and wherever the slice lies: %s', async (_name, dims, spacing) => {
    await open(makeSeries(dims, spacing, { origin: origin(dims, spacing) }));
    setOptions('brush', { diameterMm: 6, shape: 'disc' });
    // Exactly between two layers, on a layer, and anywhere else.
    const offsets = [0.5, 0, 0.25, -0.4999, 0.4999];
    const panes: [SliceKind, 0 | 1 | 2][] = [['axial', 2], ['coronal', 1], ['sagittal', 0]];
    for (const [kind, axis] of panes) {
      for (let layer = 2; layer < dims[axis] - 2; layer += Math.max(1, Math.floor(dims[axis] / 9))) {
        for (const offset of offsets) {
          const at = dims.map((n) => (n - 1) / 2) as Vec3;
          at[axis] = layer + offset;
          lookAt(at);
          erase();
          click('brush', kind, 1.3, -0.6);
          const box = volume().boundsOf(mask.id);
          const found = box ? [box.min[axis], box.max[axis] - box.min[axis]] : null;
          // A slice exactly between two layers belongs to the higher one, as a texture is sampled.
          expect(found, `${kind}, layer ${layer} + ${offset}`).toEqual([offset === 0.5 ? layer + 1 : layer, 1]);
        }
      }
    }
  });

  /** Changes the area within 6 mm of a place on a pane with one of the tools that work on the slice in view; with the polygon the eight corners lie there. */
  function work(tool: string, kind: SliceKind, right: number, up: number): void {
    const round = (n: number, of: number): [number, number] => [right + 6 * Math.cos((2 * Math.PI * n) / of), up + 6 * Math.sin((2 * Math.PI * n) / of)];
    const t = toolById(tool)!;
    if (tool === 'brush' || tool === 'eraser') {
      setOptions('brush', { diameterMm: 12, shape: 'disc' });
      return click(tool, kind, right, up);
    }
    if (tool === 'contour') {
      t.down!(slicePointer(kind, series, ...round(0, 90)));
      for (let n = 1; n < 90; n++) t.move!(slicePointer(kind, series, ...round(n, 90)), 0, 0);
      return t.up!(slicePointer(kind, series, ...round(89, 90)));
    }
    for (let n = 0; n < 8; n++) t.down!(slicePointer(kind, series, ...round(n, 8)));
    t.key!({ key: 'Enter', ctrlKey: false } as KeyboardEvent);
  }
  /** How many mm a place lies inside that area, seen from its middle; negative outside. */
  const depth = (tool: string, x: number, y: number): number => (tool !== 'polygon' ? 6 - Math.hypot(x, y)
    : Math.min(...[1, 3, 5, 7, 9, 11, 13, 15].map((n) => 6 * Math.cos(Math.PI / 8) - x * Math.cos((n * Math.PI) / 8) - y * Math.sin((n * Math.PI) / 8))));
  const grids = ([[[44, 44, 44], [1, 1, 1]], [[88, 88, 15], [0.5, 0.5, 3]], [[88, 88, 9], [0.5, 0.5, 5]]] as [Vec3, Vec3][])
    .flatMap(([dims, spacing]) => [0, 3, 17].map((degrees) => [`${spacing.join(' x ')} mm, tilted by ${degrees} degrees`, dims, spacing, degrees] as const));

  it.each(grids)('change what the slice shows of the area worked on, and nothing else: %s', async (_name, dims, spacing, degrees) => {
    // Turned about the left-right axis and by half as much about the front-back one, as an oblique acquisition is.
    const turn = (v: Vec3) => rotate(rotate(v, [1, 0, 0], (degrees * Math.PI) / 180), [0, 1, 0], (degrees * Math.PI) / 360);
    await open(makeSeries(dims, spacing, { origin: [-21.3, -23.1, -20.7], directions: [turn([1, 0, 0]), turn([0, 1, 0]), turn([0, 0, 1])] }));
    setView({ cursor: along(view().cursor, [1, 1, 1], 0.37) });
    const { worldFromVoxel, voxelFromWorld } = gridOf(series);
    const index = ([i, j, k]: Vec3) => i + dims[0] * (j + dims[1] * k);
    for (const kind of ['axial', 'coronal', 'sagittal'] as const) {
      const plane = slicePane(kind, series).plane()!;
      for (const tool of ['brush', 'eraser', 'contour', 'polygon']) {
        // The voxels the slice shows, and how deep inside the area their centers lie. A pixel shows the
        // voxel whose cell it lies in, as in the shader of the panes (engine/slice-renderer.ts).
        const seen = new Map<number, number>();
        for (let y = -10; y <= 10; y += 0.17) for (let x = -10; x <= 10; x += 0.17) {
          const voxel = transformPoint(voxelFromWorld, along(along(plane.center, plane.right, x), plane.up, y)).map((q) => Math.floor(q + 0.5)) as Vec3;
          if (voxel.some((v, a) => v < 0 || v >= dims[a]) || seen.has(index(voxel))) continue;
          const center = sub(transformPoint(worldFromVoxel, voxel), plane.center);
          seen.set(index(voxel), depth(tool, dot(center, plane.right) - 2.1, dot(center, plane.up) + 1.7));
        }
        const start = tool === 'eraser' ? 1 : 0;
        volume().write(mask.id, new Uint8Array(dims[0] * dims[1] * dims[2]).fill(start));
        work(tool, kind, 2.1, -1.7);
        const bits = volume().read(mask.id);
        let inside = 0;
        let left = 0;
        let beside = 0;
        // The corners of the outline are 0.4 mm apart, so it runs 0.004 mm inside its circle.
        for (const [at, deep] of seen) {
          if (deep > 0.005) inside++;
          if (deep > 0.005 && bits[at] === start) left++;
          if (deep < -0.005 && bits[at] !== start) beside++;
        }
        // The voxels whose cells the slice does not run through are in front of it or behind it.
        let unseen = 0;
        bits.forEach((bit, at) => {
          if (bit === start) return;
          const voxel: Vec3 = [at % dims[0], Math.floor(at / dims[0]) % dims[1], Math.floor(at / (dims[0] * dims[1]))];
          const sides = [-0.5, 0.5].flatMap((i) => [-0.5, 0.5].flatMap((j) => [-0.5, 0.5].map((k) => dot(sub(transformPoint(worldFromVoxel, [voxel[0] + i, voxel[1] + j, voxel[2] + k]), plane.center), plane.normal))));
          if (Math.min(...sides) >= 0 || Math.max(...sides) <= 0) unseen++;
        });
        expect({ kind, tool, left, beside, unseen }).toEqual({ kind, tool, left: 0, beside: 0, unseen: 0 });
        expect(inside).toBeGreaterThan(10);
      }
    }
  });

  it.each(grids)('measure a ball outlined on every slice as large as it is, give or take what a slice shows in front of it and behind it: %s', async (_name, dims, spacing, degrees) => {
    const turn = (v: Vec3) => rotate(rotate(v, [1, 0, 0], (degrees * Math.PI) / 180), [0, 1, 0], (degrees * Math.PI) / 360);
    await open(makeSeries(dims, spacing, { origin: [-21.3, -23.1, -20.7], directions: [turn([1, 0, 0]), turn([0, 1, 0]), turn([0, 0, 1])] }));
    const grid = gridOf(series);
    const middle = middleOf(series);
    const ball = 12;
    for (const kind of ['axial', 'coronal', 'sagittal'] as const) {
      const { normal } = sliceAxes(kind, view());
      erase();
      // From one end of the ball to the other, each time one step of the mouse wheel on.
      setView({ cursor: along(middle, normal, -ball) });
      let height = -ball;
      let step = 0;
      for (;;) {
        const next = stepSlices(grid, view().cursor, normal, 1);
        step = dot(sub(next, view().cursor), normal);
        height = dot(sub(next, middle), normal);
        if (height > ball) break;
        setView({ cursor: next });
        const radius = Math.sqrt(ball ** 2 - height ** 2);
        const round = (n: number) => slicePointer(kind, series, radius * Math.cos((n * Math.PI) / 45), radius * Math.sin((n * Math.PI) / 45));
        const tool = toolById('contour')!;
        tool.down!(round(0));
        for (let n = 1; n < 90; n++) tool.move!(round(n), 0, 0);
        tool.up!(round(89));
      }
      // The center of a voxel that a slice shows lies this far from it at the most, and on it where the slices are layers.
      const off = degrees ? [0, 4, 8].reduce((sum, at) => sum + Math.abs(dot(grid.worldFromVoxel.slice(at, at + 3) as Vec3, normal)) / 2, 0) : 0;
      let left = 0;
      let beside = 0;
      volume().read(mask.id).forEach((bit, at) => {
        const center = sub(transformPoint(grid.worldFromVoxel, [at % dims[0], Math.floor(at / dims[0]) % dims[1], Math.floor(at / (dims[0] * dims[1]))]), middle);
        const away = Math.abs(dot(center, normal));
        const across = Math.sqrt(Math.max(0, dot(center, center) - away ** 2));
        if (bit && Math.hypot(across, Math.max(0, away - off)) > ball) beside++;
        if (!bit && Math.hypot(across, away + step) < ball - 0.05) left++;
      });
      expect({ kind, left, beside }).toEqual({ kind, left: 0, beside: 0 });
      const volumeMl = (painted() * spacing[0] * spacing[1] * spacing[2]) / 1000;
      const trueMl = ((4 / 3) * Math.PI * ball ** 3) / 1000;
      expect(volumeMl / trueMl, kind).toBeGreaterThan(0.97);
      expect(volumeMl / trueMl, kind).toBeLessThan(1.02 + (Math.PI * ball ** 2 * 2 * off) / 1000 / trueMl);
    }
  });

  it('fill an outline in the same single layer as the brush', async () => {
    await open(makeSeries([64, 64, 56], [0.8, 0.8, 0.8], { origin: [-25.23, -26.73, -19.69] }));
    for (let step = 0; step < 20; step++) {
      erase();
      const corners: [number, number][] = [[-6, -5], [7, -4], [5, 6], [-4, 5]];
      const tool = toolById('polygon')!;
      for (const [right, up] of corners) tool.down!(slicePointer('axial', series, right, up));
      tool.key!({ key: 'Enter', ctrlKey: false } as KeyboardEvent);
      const outline = volume().boundsOf(mask.id);
      expect(outline && outline.max[2] - outline.min[2]).toBe(1);
      expect(painted()).toBeGreaterThan(150);
      click('brush', 'axial', 0, 0);
      expect(extent()?.[2]).toBe(1);
      setView({ cursor: along(view().cursor, [0, 0, 1], 0.8) });
    }
  });

  it('paint the voxel under the pointer when the brush is thinner than the slices', async () => {
    // Thick axial slices seen from the side: slice centers are 5 mm apart on the sagittal pane.
    await open(makeSeries([48, 48, 12], [0.5, 0.5, 5], { origin: [-12, -12, -30] }));
    lookAt([24, 24, 6]);
    const middle = middleOf(series);
    const center = transformPoint(gridOf(series).worldFromVoxel, [24, 24, 6]);
    for (const diameterMm of [2, 3, 4]) {
      setOptions('brush', { diameterMm, shape: 'disc' });
      const counts: number[] = [];
      for (const away of [0, 0.5, 1, 1.5, 2, 2.4]) {
        erase();
        click('brush', 'sagittal', 0, center[2] - middle[2] + away);
        counts.push(painted());
        expect(extent()?.[0] ?? 0, `${diameterMm} mm brush, ${away} mm from the slice center`).toBe(1);
        expect(volume().boundsOf(mask.id)!.min[2]).toBe(6);
      }
      expect(counts.every((n) => n >= 1), `${diameterMm} mm brush paints ${counts.join(', ')} voxels`).toBe(true);
    }
    // A stroke of 20 mm that runs 2 mm beside the slice centers leaves a line in that slice.
    setOptions('brush', { diameterMm: 2, shape: 'disc' });
    erase();
    const tool = toolById('brush')!;
    const start = slicePointer('sagittal', series, -10, center[2] - middle[2] + 2);
    tool.down!(start);
    tool.move!(slicePointer('sagittal', series, 10, center[2] - middle[2] + 2), 0, 0);
    tool.up!(start);
    expect(extent()).toEqual([1, 41, 1]);
    expect(volume().boundsOf(mask.id)!.min[2]).toBe(6);
    // The ball takes the voxel under the pointer, too.
    setOptions('brush', { diameterMm: 2, shape: 'ball' });
    erase();
    click('brush', 'sagittal', 0, center[2] - middle[2] + 2);
    expect(painted()).toBeGreaterThanOrEqual(1);
  });

  it('grow a region on the slice in view, not across it, on a tilted grid with long voxels', async () => {
    // 0.5 x 0.5 x 5 mm, tilted by 6 degrees about the left-right axis: an ordinary oblique axial acquisition.
    const angle = (6 * Math.PI) / 180;
    await open(makeSeries([40, 40, 12], [0.5, 0.5, 5], { directions: [[1, 0, 0], [0, Math.cos(angle), Math.sin(angle)], [0, -Math.sin(angle), Math.cos(angle)]], origin: [-10, -8, -30] }));
    const data = new Int16Array(40 * 40 * 12).fill(500);
    session.images.peek = () => ({ volume: { data } });
    setOptions('grow', { tolerance: 0.1, radiusMm: 8, flat: true });
    click('grow', 'coronal', 0, 0);
    expect(painted()).toBeGreaterThan(50);
    // One layer across the anterior-posterior voxel axis, which is the one the coronal pane shows.
    expect(extent()![1]).toBe(1);
    expect(extent()![2]).toBeGreaterThan(1);
  });

  it('do not paint when the range cannot be checked, and fetch the image', async () => {
    await open(makeSeries([32, 32, 8], [1, 1, 1], { frames: 2 }));
    const asked: [string | null, number | undefined][] = [];
    let image: unknown = null;
    session.images.peek = (id, frame) => (asked.push([id, frame]), image);
    const load = vi.fn(() => new Promise(() => undefined));
    session.images.load = load;
    setView({ frames: { series: 1 } });
    setOptions('brush', { diameterMm: 6, shape: 'disc', limit: true, ranges: { [series.id]: { low: 100, high: 200 } } });
    click('brush', 'axial');
    expect(painted()).toBe(0);
    expect(load).toHaveBeenCalledWith(series, 1);
    expect(vi.mocked(toast.info).mock.calls.at(-1)?.[0]).toMatch(/image .* still loading/);
    // An outline is refused before it is drawn, not after.
    const contour = toolById('contour')!;
    contour.down!(slicePointer('axial', series, -4, -4));
    contour.move!(slicePointer('axial', series, 4, -4), 0, 0);
    contour.move!(slicePointer('axial', series, 0, 4), 0, 0);
    contour.up!(slicePointer('axial', series, 0, 4));
    expect(painted()).toBe(0);
    // Once the image is there, the values of the frame in view decide.
    const data = new Int16Array(32 * 32 * 8);
    for (let index = 0; index < data.length; index++) data[index] = index % 32 < 16 ? 150 : 900;
    image = { volume: { data } };
    asked.length = 0;
    click('brush', 'axial');
    expect(asked).toContainEqual([series.id, 1]);
    expect(asked.every(([, frame]) => frame === 1)).toBe(true);
    expect(painted()).toBeGreaterThan(0);
    const box = volume().boundsOf(mask.id)!;
    expect(box.max[0]).toBeLessThanOrEqual(16);
    // Erasing needs no values.
    image = null;
    const before = painted();
    const eraser = toolById('eraser')!;
    const p = slicePointer('axial', series, 0, 0);
    eraser.down!(p);
    eraser.up!(p);
    expect(painted()).toBeLessThan(before);
  });

  it('draw nothing once the case can only be viewed, because it could not be stored', async () => {
    await open(makeSeries([32, 32, 8], [1, 1, 1]));
    click('brush', 'axial');
    const before = painted();
    expect(before).toBeGreaterThan(0);
    useCase.setState({ readOnly: true, ended: 'This case is archived. Move it back to active to change it.' });
    for (const tool of ['brush', 'eraser', 'contour', 'polygon', 'grow']) click(tool, 'axial', 6, 6);
    expect(painted()).toBe(before);
    expect(vi.mocked(toast.info).mock.calls).toEqual(Array(5).fill(['You can view this case but not change it.', { description: 'This case is archived. Move it back to active to change it.' }]));
  });

  it('go by the values of the image the mask belongs to, also while another image is in view', async () => {
    await open(makeSeries([32, 32, 8], [1, 1, 1]));
    const data = Int16Array.from({ length: 32 * 32 * 8 }, (_, index) => (index % 32 < 16 ? 700 : 100));
    session.images.peek = (id) => (id === series.id ? { volume: { data } } : null);
    const ct = { ...makeSeries([32, 32, 8], [1, 1, 1], { id: 'ct' }), description: 'CT', unit: 'HU', intensity: { min: -1024, max: 3071, p01: -1000, p50: 20, p99: 80 } } as Series;
    useCase.setState({ series: [series, ct] });
    setView({ seriesId: ct.id });
    setOptions('brush', { diameterMm: 6, shape: 'disc', limit: true });
    const stroke = (): void => {
      const p = slicePointer('axial', ct, 0, 0);
      toolById('brush')!.down!(p);
      toolById('brush')!.up!(p);
    };
    // Nothing was set yet: from the middle value of this image to its brightest ones, not those of the CT.
    stroke();
    expect(painted()).toBeGreaterThan(0);
    expect(volume().boundsOf(mask.id)!.max[0]).toBe(16);
    // What was set for the CT stays with the CT.
    erase();
    setOptions('brush', { ranges: { ct: { low: 30, high: 80 }, [series.id]: { low: 50, high: 200 } } });
    stroke();
    expect(volume().boundsOf(mask.id)!.min[0]).toBe(16);
  });

  it('grow a region on a CT by the HU given, and on other images by a share of their range', async () => {
    // Along x the values are those of a CT from -100 HU on, 5 more in each voxel. The seed has 0.
    const made = makeSeries([64, 9, 3], [1, 1, 1]);
    const data = Int16Array.from({ length: 64 * 9 * 3 }, (_, index) => ((index % 64) - 20) * 5);
    const taken = () => {
      const box = volume().boundsOf(mask.id)!;
      return [box.min[0], box.max[0] - 1].map((x) => (x - 20) * 5);
    };
    for (const [unit, change, range] of [['HU', {}, 50], ['HU', { toleranceHu: 20 }, 20], ['', {}, 25], ['', { toleranceHu: 5 }, 25]] as const) {
      await open({ ...made, unit, intensity: { min: -100, max: 220, p01: -50, p50: 0, p99: 200 } } as unknown as Series);
      session.images.peek = () => ({ volume: { data } });
      setOptions('grow', { ...DEFAULTS.grow, ...(unit ? {} : { tolerance: 0.1 }), radiusMm: 150, ...change });
      click('grow', 'axial', 31.5 - 20, 0);
      expect([unit, change, taken()]).toEqual([unit, change, [-range, range]]);
      expect(vi.mocked(toast.success).mock.calls.at(-1)![1]).toEqual({ description: `Values from ${-range} to ${range}` });
    }
  });

  it('grow the same region from every voxel of a thin vessel, without the brain around it', async () => {
    const DIMS = [16, 16, 8] as const;
    for (const width of [1, 2]) {
      const inside = (index: number) => [index % DIMS[0], Math.floor(index / DIMS[0]) % DIMS[1]].every((v) => v >= 7 && v < 7 + width);
      const data = Int16Array.from({ length: DIMS[0] * DIMS[1] * DIMS[2] }, (_, index) => (inside(index) ? 300 : 30));
      for (let x = 0; x < width; x++) for (let y = 0; y < width; y++) {
        await open({ ...makeSeries([...DIMS], [1, 1, 1]), unit: 'HU' } as unknown as Series);
        session.images.peek = () => ({ volume: { data } });
        click('grow', 'axial', 0.5 - x, y - 0.5);
        expect([x, y, painted(), extent()]).toEqual([x, y, width * width * DIMS[2], [width, width, DIMS[2]]]);
        expect(vi.mocked(toast.success).mock.calls.at(-1)![1]).toEqual({ description: 'Values from 250 to 350' });
      }
    }
  });

  it('says the values of an image with a narrow range as exactly as they differ', async () => {
    await open({ ...makeSeries([32, 32, 8], [1, 1, 1]), intensity: { min: 0, max: 10.4, p01: 0, p50: 2, p99: 10 } } as unknown as Series);
    session.images.peek = () => ({ volume: { data: new Float32Array(32 * 32 * 8).fill(3.12) } });
    setOptions('grow', { tolerance: 0.05, flat: true });
    click('grow', 'axial', 3, 3);
    expect(vi.mocked(toast.success).mock.calls.at(-1)![1]).toEqual({ description: 'Values from 2.62 to 3.62' });
  });

  it('grow a region from the values of the frame in view', async () => {
    await open(makeSeries([32, 32, 8], [1, 1, 1], { frames: 3 }));
    // In the third frame a bright square, in the others nothing to tell apart.
    const bright = new Int16Array(32 * 32 * 8);
    for (let index = 0; index < bright.length; index++) if (index % 32 < 20 && Math.floor(index / 32) % 32 < 20) bright[index] = 500;
    const load = vi.fn(() => new Promise(() => undefined));
    session.images.load = load;
    session.images.peek = (_id, frame) => (frame === 2 ? { volume: { data: bright } } : null);
    setOptions('grow', { tolerance: 0.05, radiusMm: 100, flat: true });
    setView({ frames: { series: 1 } });
    click('grow', 'axial', 3, 3);
    expect(painted()).toBe(0);
    expect(load).toHaveBeenCalledWith(series, 1);
    setView({ frames: { series: 2 } });
    click('grow', 'axial', 3, 3);
    expect(painted()).toBe(400);
    expect(extent()).toEqual([20, 20, 1]);
  });
});
