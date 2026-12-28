import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Segmentation, Series, Vec3 } from '@/lib/api/types';
import { along, cross, transformPoint } from '@/lib/vec';
import { toast } from '@/components/ui';
import { gridOf } from '../engine/volume';
import { useCase } from '../state/case';
import { resetMaskEdits } from '../state/masks';
import { fakeSession, makeSegmentation, makeSeries, middleOf, slicePointer } from '../state/masks.fixtures';
import { DEFAULTS, setOptions } from '../state/tool-options';
import { resetView, setView, sliceAxes, view, type SliceKind } from '../state/view';
import './segment';
import { toolById } from './types';

const fake = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/components/ui', () => ({ toast: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('../session', async (original) => ({ ...(await original<typeof import('../session')>()), session: () => fake.session, hasSession: () => fake.session !== null }));
vi.stubGlobal('window', globalThis);

let session: ReturnType<typeof fakeSession>;
let series: Series;
let mask: Segmentation;

/** Opens a workstation with one empty segmentation on a generated series, the crosshair in the middle of the image. */
async function open(made: Series): Promise<void> {
  series = made;
  mask = makeSegmentation('tumor', series);
  session = fakeSession();
  fake.session = session;
  useCase.setState({ series: [series], segmentations: [mask], readOnly: false });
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
/** The voxels of the mask. */
function voxels(): Vec3[] {
  const [nx, ny] = series.dims;
  const out: Vec3[] = [];
  volume().read(mask.id).forEach((set, index) => set && out.push([index % nx, Math.floor(index / nx) % ny, Math.floor(index / (nx * ny))]));
  return out;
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

  it('paint one voxel in every line across a tilted slice, without gaps', async () => {
    await open(makeSeries([64, 64, 56], [0.8, 0.8, 0.8], { origin: [-25.23, -26.73, -19.69] }));
    setOptions('brush', { diameterMm: 16, shape: 'disc' });
    // Slices tilted by 17 degrees about the left-right axis and by 9 about the new anterior one.
    const a = (17 * Math.PI) / 180;
    const b = (9 * Math.PI) / 180;
    const anterior: Vec3 = [0, Math.cos(a), Math.sin(a)];
    const right: Vec3 = [Math.cos(b), Math.sin(b) * Math.sin(a), -Math.sin(b) * Math.cos(a)];
    setView({ axes: [right, anterior, cross(right, anterior)] });
    for (const kind of ['axial', 'coronal', 'sagittal'] as const) {
      erase();
      click('brush', kind, 2.1, -1.7);
      const { normal } = sliceAxes(kind);
      // Lines of voxels run along the axis that leads farthest across the slice.
      const across = ([0, 1, 2] as const).reduce((best, axis) => (Math.abs(normal[axis]) > Math.abs(normal[best]) ? axis : best));
      const [u, v] = ([0, 1, 2] as const).filter((axis) => axis !== across);
      const lines = new Map<string, number>();
      for (const voxel of voxels()) {
        expect(lines.has(`${voxel[u]},${voxel[v]}`), `${kind}: two voxels in one line`).toBe(false);
        lines.set(`${voxel[u]},${voxel[v]}`, voxel[across]);
      }
      // The disc of 16 mm is covered: one voxel for every line that crosses it.
      const expected = (Math.PI * 64 * Math.abs(normal[across])) / 0.64;
      expect(Math.abs(lines.size - expected) / expected, `${kind}: ${lines.size} voxels`).toBeLessThan(0.08);
      for (const [key, index] of lines) {
        const [p, q] = key.split(',').map(Number);
        for (const next of [`${p + 1},${q}`, `${p},${q + 1}`]) if (lines.has(next)) expect(Math.abs(lines.get(next)! - index)).toBeLessThanOrEqual(1);
      }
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
    setView({ frame: 1 });
    setOptions('brush', { diameterMm: 6, shape: 'disc', limit: true, low: 100, high: 200 });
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

  it('grow a region from the values of the frame in view', async () => {
    await open(makeSeries([32, 32, 8], [1, 1, 1], { frames: 3 }));
    // In the third frame a bright square, in the others nothing to tell apart.
    const bright = new Int16Array(32 * 32 * 8);
    for (let index = 0; index < bright.length; index++) if (index % 32 < 20 && Math.floor(index / 32) % 32 < 20) bright[index] = 500;
    const load = vi.fn(() => new Promise(() => undefined));
    session.images.load = load;
    session.images.peek = (_id, frame) => (frame === 2 ? { volume: { data: bright } } : null);
    setOptions('grow', { tolerance: 0.05, radiusMm: 100, flat: true });
    setView({ frame: 1 });
    click('grow', 'axial', 3, 3);
    expect(painted()).toBe(0);
    expect(load).toHaveBeenCalledWith(series, 1);
    setView({ frame: 2 });
    click('grow', 'axial', 3, 3);
    expect(painted()).toBe(400);
    expect(extent()).toEqual([20, 20, 1]);
  });
});
