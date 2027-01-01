import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Segmentation, Series, StageObject, Vec3 } from '@/lib/api/types';
import { IDENTITY, transformPoint } from '@/lib/vec';
import { live } from '../engine/live';
import { prepareMesh } from '../engine/mesh-prep';
import { GpuMesh } from '../engine/scene-renderer';
import { sphereMesh } from '../engine/shapes';
import type { MaskLayer, SlicePlane } from '../engine/slice-renderer';
import { gridCenter, gridOf, sliceRange } from '../engine/volume';
import { resetCase, useCase } from '../state/case';
import { drawnFrom, resetPlan, usePlan } from '../state/plan';
import { resetView, restoreView, savedView, setView, sliceAxes, view, type SliceKind } from '../state/view';
import { registerTool } from '../tools/types';
import type { PanePointer } from './pane';
import { compareSeries, countingDirection, inSecondPane, SlicePane, wheelSteps } from './slice-pane';
import { recordingContext } from './canvas.fixtures';

/** The stores of an open workstation; each test puts in what it needs. */
const stores = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../session', async (original) => ({ ...(await original<typeof import('../session')>()), session: () => stores.current, hasSession: () => true }));

const I4 = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
/** A straight grid; a negative spacing counts its voxels against the world axis. */
const series = (id: string, dims: Vec3 = [256, 256, 24], spacing: Vec3 = [0.9, 0.9, 6], origin: Vec3 = [-115, -115, -70]): Series => ({
  id, description: id, sequence: 'OTHER', metadata: {}, frames: 1, dims, spacing: spacing.map(Math.abs), unit: '',
  affine: [[spacing[0], 0, 0, origin[0]], [0, spacing[1], 0, origin[1]], [0, 0, spacing[2], origin[2]], [0, 0, 0, 1]],
  to_world: I4, window: { center: 500, width: 1000 }, intensity: { min: 0, max: 1000, p01: 0, p50: 100, p99: 900 },
}) as unknown as Series;

/** A pane without a page around it: the constructor needs a document, the methods under test do not. */
interface TestPane {
  series: Series | undefined;
  scroll(slices: number): void;
  plane(): SlicePlane | null;
  onWheel(p: PanePointer, delta: number): void;
  drawLabels(ctx: CanvasRenderingContext2D, plane: SlicePlane): void;
  drawContours(ctx: CanvasRenderingContext2D, plane: SlicePlane): void;
}
function pane(kind: SliceKind, compare = false): TestPane {
  return Object.assign(Object.create(SlicePane.prototype) as object, { kind, compare, width: 500, height: 400, wheelRest: 0, contourCache: new Map() }) as unknown as TestPane;
}
const pointer: PanePointer = { x: 10, y: 10, button: 0, buttons: 0, shift: false, alt: false, ctrl: false, clicks: 1, touch: false };

beforeEach(() => {
  resetCase();
  resetPlan();
  resetView();
  stores.current = {};
});

describe('second pane of the comparison layout', () => {
  beforeEach(() => {
    useCase.setState({ series: [series('T1'), series('T2'), series('CT')] });
    setView({ seriesId: 'T1' });
  });

  it('shows another series as soon as the layout is chosen', () => {
    setView({ layout: 'images' }); // Layout > Compare images sets nothing else
    expect(pane('axial').series?.id).toBe('T1');
    expect(pane('axial', true).series?.id).toBe('T2');
    // The settings show this series as chosen, too.
    expect(compareSeries()?.id).toBe('T2');
    // It never repeats the main image by itself.
    setView({ seriesId: 'T2' });
    expect(pane('axial', true).series?.id).toBe('T1');
  });

  it('shows the series that was chosen', () => {
    setView({ compareSeriesId: 'CT', layout: 'images' }); // "Compare side by side" in the menu of a series
    expect(pane('axial', true).series?.id).toBe('CT');
  });

  it('keeps the chosen series when the case is opened again', () => {
    setView({ compareSeriesId: 'CT', layout: 'images' });
    const remembered: unknown = JSON.parse(JSON.stringify(savedView()));
    resetView();
    setView({ seriesId: 'T1' });
    restoreView(remembered);
    expect(view().layout).toBe('images');
    expect(pane('axial', true).series?.id).toBe('CT');
  });

  it('shows another series when the chosen one is no longer there', () => {
    setView({ compareSeriesId: 'deleted', layout: 'images' });
    expect(pane('axial', true).series?.id).toBe('T2');
    expect(compareSeries()?.id).toBe('T2');
  });

  it('marks the series it shows in the list of images, whether it was chosen or not', () => {
    const marked = () => useCase.getState().series.filter((s) => inSecondPane(s)).map((s) => s.id);
    expect(marked()).toEqual([]); // the slices and the 3D view, no second pane
    setView({ layout: 'images' }); // nothing chosen yet
    expect(marked()).toEqual(['T2']);
    setView({ compareSeriesId: 'CT' });
    expect(marked()).toEqual(['CT']);
    setView({ compareSeriesId: 'deleted' });
    expect(marked()).toEqual([pane('axial', true).series!.id]);
    setView({ compareSeriesId: 'CT', layout: 'quad' });
    expect(marked()).toEqual([]);
    useCase.setState({ series: [series('T1')] });
    setView({ layout: 'images' });
    expect(marked()).toEqual([]);
  });

  it('says why it is empty when the case has one series only', () => {
    useCase.setState({ series: [series('T1')] });
    setView({ layout: 'images' });
    const second = pane('axial', true);
    expect(second.series).toBeUndefined();
    const { ctx, texts } = recordingContext();
    second.drawLabels(ctx, second.plane()!);
    expect(texts).toContain('No second series to compare');
  });
});

describe('slice position', () => {
  const flair = series('FLAIR');
  const voxel = (s: Series, p: Vec3 = view().cursor) => transformPoint(gridOf(s).voxelFromWorld, p);
  beforeEach(() => {
    useCase.setState({ series: [flair] });
    setView({ seriesId: 'FLAIR' });
  });

  it('starts on an acquired slice and steps from slice to slice', () => {
    setView({ cursor: gridCenter(gridOf(flair)) }); // as the workstation does when a case opens
    const axial = pane('axial');
    const start = voxel(flair)[2];
    expect(Math.abs(start - Math.round(start))).toBeLessThan(1e-9);
    // The picture stays in the middle of the pane; with 256 voxels that is between two of them.
    const { center } = axial.plane()!;
    expect(voxel(flair, center)[0]).toBeCloseTo(127.5, 9);
    expect(voxel(flair, center)[1]).toBeCloseTo(127.5, 9);
    expect(voxel(flair, center)[2]).toBeCloseTo(start, 9);
    const seen: number[] = [];
    for (let i = 0; i < 4; i++) {
      axial.scroll(1);
      seen.push(voxel(flair)[2]);
    }
    seen.forEach((k, i) => expect(k).toBeCloseTo(start + i + 1, 9));
    axial.scroll(-5);
    expect(voxel(flair)[2]).toBeCloseTo(start - 1, 9);
    // The other two directions are untouched.
    expect(voxel(flair)[0]).toBeCloseTo(voxel(flair, gridCenter(gridOf(flair)))[0], 9);
    expect(voxel(flair)[1]).toBeCloseTo(voxel(flair, gridCenter(gridOf(flair)))[1], 9);
  });

  it('goes from between two slices to the next one in that direction, without passing one', () => {
    const between = (k: number): Vec3 => transformPoint(gridOf(flair).worldFromVoxel, [100.2, 90.7, k]);
    // 11.5 is where the view started before, and what a remembered view may still hold.
    for (const k of [11.3, 11.5, 11.8]) {
      setView({ cursor: between(k) });
      pane('axial').scroll(1);
      expect(voxel(flair)[2]).toBeCloseTo(12, 9);
      setView({ cursor: between(k) });
      pane('axial').scroll(-1);
      expect(voxel(flair)[2]).toBeCloseTo(11, 9);
    }
    setView({ cursor: between(11.3) });
    pane('axial').scroll(5);
    expect(voxel(flair)[2]).toBeCloseTo(16, 9);
  });

  it('steps towards superior, anterior and right, however the voxels are counted', () => {
    const flipped = series('flipped', [160, 200, 30], [-1, -1, -4], [80, 100, 60]);
    useCase.setState({ series: [flipped] });
    setView({ seriesId: 'flipped', cursor: [0.3, 0.3, 0.3] });
    for (const [kind, axis] of [['sagittal', 0], ['coronal', 1], ['axial', 2]] as [SliceKind, number][]) {
      const before = view().cursor[axis];
      pane(kind).scroll(1);
      const index = voxel(flipped)[axis];
      expect(Math.abs(index - Math.round(index))).toBeLessThan(1e-9);
      expect(view().cursor[axis]).toBeGreaterThan(before);
      expect(view().cursor[axis] - before).toBeLessThanOrEqual(Math.abs(flipped.spacing[axis]) + 1e-9);
    }
  });

  it('lands on the slices of the series that the pane shows', () => {
    const thin = series('T1', [176, 256, 256], [1, 1, 1], [-88, -128, -128]);
    useCase.setState({ series: [thin, flair] });
    setView({ seriesId: 'T1', compareSeriesId: 'FLAIR', layout: 'images', cursor: gridCenter(gridOf(thin)) });
    pane('axial', true).scroll(1);
    const k = voxel(flair)[2];
    expect(Math.abs(k - Math.round(k))).toBeLessThan(1e-9);
  });

  it('keeps free, even steps where the plane is tilted against the grid', () => {
    // A registered series, turned by 0.05 rad about the left-right axis: no pane shows its slices as acquired.
    const c = Math.cos(0.05);
    const s = Math.sin(0.05);
    const tilted = { ...series('tilted'), to_world: [[1, 0, 0, 0], [0, c, -s, 0], [0, s, c, 0], [0, 0, 0, 1]] } as unknown as Series;
    useCase.setState({ series: [tilted] });
    const start: Vec3 = [3.1, 4.2, 5.3];
    setView({ seriesId: 'tilted', cursor: start });
    const axial = pane('axial');
    axial.scroll(1);
    const once = view().cursor;
    expect(once[0]).toBeCloseTo(start[0], 9);
    expect(once[1]).toBeCloseTo(start[1], 9);
    // One slice further, measured across the tilted slices of 6 mm.
    expect(once[2] - start[2]).toBeCloseTo(6 / c, 9);
    axial.scroll(-1);
    expect(view().cursor[2]).toBeCloseTo(start[2], 9);
  });
});

describe('a picture between two slices', () => {
  const flair = series('FLAIR');
  const at = (k: number): Vec3 => transformPoint(gridOf(flair).worldFromVoxel, [100, 90, k]);
  const NOTE = 'between two slices';
  /** What is written on a pane. */
  function texts(kind: SliceKind = 'axial', compare = false): string[] {
    const target = pane(kind, compare);
    const { ctx, texts: written } = recordingContext();
    target.drawLabels(ctx, target.plane()!);
    return written;
  }
  beforeEach(() => {
    stores.current = { images: { peek: () => ({ texture: { reduction: 1 }, volume: { valueAt: () => 100 } }), state: () => ({ status: 'ready', progress: 1 }) } };
    useCase.setState({ series: [flair] });
    setView({ seriesId: 'FLAIR' });
  });

  it('says so, and stops saying so with the first step', () => {
    setView({ cursor: at(11.5) }); // after a click in another pane, or as a view of long ago is remembered
    expect(texts()).toContain(NOTE);
    // The other panes show slices of their own.
    expect(texts('coronal')).not.toContain(NOTE);
    expect(texts('sagittal')).not.toContain(NOTE);
    pane('axial').scroll(1);
    expect(texts()).not.toContain(NOTE);
    expect(texts().some((text) => text.endsWith(' mm'))).toBe(true); // the position is still there
  });

  it('does not hide what the number below the window is', () => {
    expect(texts()).toContain('Value 100');
    useCase.setState({ series: [{ ...flair, unit: 'HU' }] });
    expect(texts()).toContain('100 HU'); // the unit says it
  });

  it('is asked for the series that the pane shows', () => {
    const thin = series('T1', [176, 256, 256], [1, 1, 1], [-88, -128, -128]);
    useCase.setState({ series: [thin, flair] });
    setView({ seriesId: 'T1', compareSeriesId: 'FLAIR', layout: 'images', cursor: gridCenter(gridOf(thin)) });
    expect(texts('axial')).not.toContain(NOTE);
    expect(texts('axial', true)).toContain(NOTE);
  });

  it('is not said where the picture is no blend of two slices', () => {
    setView({ cursor: at(11.5), smooth: false }); // every pixel shows the nearest voxel
    expect(texts()).not.toContain(NOTE);
    // A slab is made of many slices, and says how thick it is.
    setView({ smooth: true, slab: { mode: 'mip', thicknessMm: 20 } });
    expect(texts()).toContain('MIP 20 mm');
    expect(texts()).not.toContain(NOTE);
  });
});

describe('slider along the edge of a slice', () => {
  it('counts its positions like the wheel, from whichever side the pane is seen', () => {
    const flair = series('FLAIR');
    useCase.setState({ series: [flair] });
    for (const neurological of [false, true]) {
      setView({ seriesId: 'FLAIR', cursor: gridCenter(gridOf(flair)), neurological });
      for (const [kind, axis] of [['sagittal', 0], ['coronal', 1], ['axial', 2]] as [SliceKind, number][]) {
        const direction = countingDirection(sliceAxes(kind).normal);
        const { min, step } = sliceRange(gridOf(flair), direction);
        const steps = () => (view().cursor.reduce((sum, v, i) => sum + v * direction[i], 0) - min) / step;
        const before = steps();
        expect(before).toBeCloseTo(Math.floor((flair.dims[axis] - 1) / 2), 6);
        pane(kind).scroll(1);
        expect(steps() - before).toBeCloseTo(1, 6);
      }
    }
  });
});

describe('mouse wheel on a slice', () => {
  /** Slices moved by each of a row of equal wheel events; positive is towards superior. */
  function wheel(delta: number, events: number): number[] {
    const moved: number[] = [];
    const target = pane('axial');
    for (let i = 0; i < events; i++) {
      let step = 0;
      target.scroll = (slices) => { step += slices; };
      target.onWheel(pointer, delta);
      moved.push(step);
    }
    return moved;
  }

  it('moves one slice per notch, whatever the browser reports for a notch', () => {
    // Chrome and Edge on Windows report 100 per notch, Firefox three lines (90 here), others 120.
    for (const delta of [100, 90, 120, 53, 40]) expect(wheel(delta, 8)).toEqual(Array<number>(8).fill(-1));
    expect(wheel(-100, 3)).toEqual([1, 1, 1]);
  });

  it('adds up the small movements of a touchpad to single slices', () => {
    const moved = wheel(4, 30);
    expect(moved.filter((step) => step !== 0)).toEqual([-1, -1, -1]);
    expect(moved.indexOf(-1)).toBe(9);
  });

  it('keeps what a touchpad has moved so far, and nothing of a notch', () => {
    expect(wheelSteps(0, 100)).toEqual({ steps: 1, rest: 0 });
    expect(wheelSteps(-10, -120)).toEqual({ steps: -1, rest: 0 });
    // A notch after a small movement is still one slice.
    expect(wheelSteps(36, 100)).toEqual({ steps: 1, rest: 0 });
    expect(wheelSteps(36, 4)).toEqual({ steps: 1, rest: 0 });
    expect(wheelSteps(30, 30)).toEqual({ steps: 1, rest: 20 });
    expect(wheelSteps(30, -4)).toEqual({ steps: 0, rest: 26 });
    expect(wheelSteps(-30, -30)).toEqual({ steps: -1, rest: -20 });
  });

  it('turns around at once', () => {
    const target = pane('axial');
    const moved: number[] = [];
    target.scroll = (slices) => { moved.push(slices); };
    for (const delta of [100, 100, -100, -100, 100]) target.onWheel(pointer, delta);
    expect(moved).toEqual([-1, -1, 1, 1, -1]);
  });
});

describe('outlines of surfaces on a slice', () => {
  const plane: SlicePlane = { center: [0, 0, 0], right: [1, 0, 0], up: [0, 1, 0], normal: [0, 0, 1], mmPerPixel: 1 };
  const object = (id: string, visible: boolean): StageObject => ({ mesh_id: id, version_id: `v-${id}`, visible, color: '#ff0000', opacity: 1, wireframe: false, locked: false, transform: IDENTITY, flap: null });
  const requested: string[] = [];
  const loaded = new Map<string, unknown>();
  beforeEach(() => {
    requested.length = 0;
    loaded.clear();
    // Nothing was loaded by a 3D pane or a thumbnail: the layout shows slices only.
    stores.current = {
      meshes: {
        peek: (id: string) => loaded.get(id) ?? null,
        error: () => null,
        load: (version: { id: string }) => { requested.push(version.id); return Promise.resolve(); },
      },
    };
    const state = usePlan.getState();
    const [stage] = state.document.data.stages;
    usePlan.setState({ document: { ...state.document, data: { ...state.document.data, stages: [{ ...stage, objects: [object('tumor', true), object('skin', false)] }] } } });
    vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('asks for the surfaces of all visible structures', () => {
    setView({ contours: 'all' });
    pane('axial').drawContours(recordingContext().ctx, plane);
    expect(requested).toEqual(['v-tumor']);
  });

  it('asks for the surface of the selected structure, also when it is hidden', () => {
    setView({ contours: 'selected', selectedMesh: 'skin' });
    pane('axial').drawContours(recordingContext().ctx, plane);
    expect(requested).toEqual(['v-skin']);
  });

  it('asks for nothing when outlines are off, and draws the outline once the surface is there', () => {
    setView({ contours: 'off' });
    const target = pane('axial');
    target.drawContours(recordingContext().ctx, plane);
    expect(requested).toEqual([]);

    setView({ contours: 'all' });
    const data = sphereMesh([0, 0, 0], 20);
    loaded.set('v-tumor', { data, gpu: new GpuMesh(data, prepareMesh(data)), preview: false });
    const { ctx, stroked } = recordingContext();
    target.drawContours(ctx, plane);
    expect(requested).toEqual([]);
    // Dark underlay and colored line of one outline.
    expect(stroked).toHaveLength(2);
  });
});

describe('an enlarged slice', () => {
  /** The part of the constructor that follows the crosshair, for a pane without a page around it */
  const following = (kind: SliceKind) => {
    const it = pane(kind) as unknown as { gesture: unknown; follow(from: Vec3, to: Vec3): void; toPane(p: Vec3): { x: number; y: number } };
    return (cursor: Vec3) => {
      const from = view().cursor;
      setView({ cursor });
      it.follow(from, cursor);
      return it.toPane(cursor);
    };
  };
  beforeEach(() => {
    useCase.setState({ series: [series('T1')] });
    setView({ seriesId: 'T1' });
  });

  it('moves along when a click elsewhere takes the crosshair out of it', () => {
    setView({ slices: { ...view().slices, axial: { center: [0, 0, 0], mmPerPixel: 0.1 } } }); // 50 by 40 mm
    const click = following('axial');
    expect(click([10, 5, 20])).toMatchObject({ x: 150 }); // still in view: the picture stays (patient's right on the left)
    expect(view().slices.axial.center).toEqual([0, 0, 0]);
    expect(click([41, 32, 40])).toMatchObject({ x: 250, y: 200 });
    // The coronal pane shows the whole image and has nothing to do.
    expect(following('coronal')([60, 0, 0])).toBeTruthy();
    expect(view().slices.coronal.center).toBeNull();
  });

  it('stays where somebody moved it while they go on slice by slice', () => {
    setView({ cursor: [0, 0, 0], slices: { ...view().slices, axial: { center: [60, 60, 0], mmPerPixel: 0.1 } } });
    const step = following('axial');
    step([0, 0, 6]);
    step([0, 3, 6]);
    expect(view().slices.axial.center).toEqual([60, 60, 0]);
    // Much deeper, after a click on the model, but hardly to the side: the picture stays where it is.
    step([0, 6, -30]);
    expect(view().slices.axial.center).toEqual([60, 60, 0]);
    step([0, 40, -30]);
    expect(view().slices.axial.center).toEqual([0, 40, -30]);
  });
});

describe('what a slice does by itself', () => {
  const at: PanePointer = { ...pointer, x: 250, y: 200 };
  const working = () => {
    const calls: string[] = [];
    registerTool({ id: 'test-slice', works: 'both', down: () => void calls.push('down'), move: () => void calls.push('move'), up: () => void calls.push('up'), hover: () => void calls.push('hover') });
    setView({ tool: 'test-slice' });
    const target = Object.assign(pane('axial'), { element: { style: {} }, invalidateOverlay: () => undefined, pointer: null, gesture: null }) as unknown as Record<'onDown' | 'onUp' | 'onHover', (p: PanePointer) => void> & { onMove(p: PanePointer, dx: number, dy: number): void };
    return () => {
      target.onHover(at);
      target.onDown(at);
      target.onMove({ ...at, x: 260 }, 10, 0);
      target.onUp({ ...at, x: 260 });
      return calls.splice(0);
    };
  };
  beforeEach(() => {
    useCase.setState({ series: [series('T1'), series('FLAIR')] });
    setView({ seriesId: 'T1', crosshair: false });
  });
  afterEach(() => {
    live.playback = null;
  });

  it('lets no tool work while the steps play', () => {
    const drag = working();
    expect(drag()).toEqual(['hover', 'down', 'move', 'up']);
    live.playback = {} as typeof live.playback;
    expect(drag()).toEqual([]);
    live.playback = null;
    expect(drag()).toEqual(['hover', 'down', 'move', 'up']);
  });

  it('asks for images that are not there, and leaves those alone that failed', () => {
    const load = vi.fn(async () => undefined);
    const states: Record<string, { status: string } | null> = { T1: null, FLAIR: { status: 'error' } };
    stores.current = { gpu: { begin: () => undefined, present: () => undefined }, slices: { draw: () => undefined }, masks: { volumes: new Map() }, images: { peek: () => null, state: (id: string) => states[id], load } };
    setView({ fusion: { ...view().fusion, seriesId: 'FLAIR' } });
    const target = pane('axial') as unknown as { drawImage(width: number, height: number): void };
    target.drawImage(500, 400);
    expect(load.mock.calls.map(([asked]: unknown[]) => (asked as Series).id)).toEqual(['T1']);
    states.T1 = { status: 'error' };
    target.drawImage(500, 400);
    expect(load).toHaveBeenCalledTimes(1);
  });
});

it('draws the masks that are shown, except for those that do not belong to the plan of a picture', () => {
  const drawn: number[][] = [];
  const draw = (_plane: SlicePlane, _width: number, _height: number, _volumes: unknown, layers: MaskLayer[]) => void drawn.push(layers.flatMap(({ styles }) => styles.map(({ slot }) => slot)));
  const volume = { has: () => true, slotOf: (id: string) => Number(id) };
  stores.current = { gpu: { begin: () => undefined, present: () => undefined }, slices: { draw }, masks: { volumes: new Map([['T1', volume]]) }, images: { peek: () => null, state: () => ({ status: 'error' }) } };
  useCase.setState({ series: [series('T1')], segmentations: ['1', '2', '3'].map((id) => ({ id, series_id: 'T1', color: '#ffffff' }) as Segmentation) });
  setView({ seriesId: 'T1', hiddenMasks: { 3: true } });
  const target = pane('axial') as unknown as { drawImage(target: null, width: number, height: number): void };
  const picture = () => target.drawImage(null, 500, 400);
  picture();
  drawnFrom(usePlan.getState().document.data, new Set(['2']), picture);
  picture();
  expect(drawn).toEqual([[1, 2], [1], [1, 2]]);
});

describe('the text in a slice', () => {
  it('names the volume of a series with several', () => {
    const dwi = { ...series('DWI'), sequence: 'DWI', frames: 2, metadata: { b_values: [0, 1000] } } as unknown as Series;
    useCase.setState({ series: [dwi] });
    setView({ seriesId: 'DWI' });
    stores.current = { images: { peek: () => null, state: () => null } };
    const { ctx, texts } = recordingContext();
    const shown = pane('axial');
    shown.drawLabels(ctx, shown.plane()!);
    expect(texts).toContain('Volume 2 of 2, b = 1,000 s/mm²');
  });
  it('names what lies over the main image, with its volume', () => {
    const dwi = { ...series('DWI'), sequence: 'DWI', frames: 2, metadata: { b_values: [0, 1000] } } as unknown as Series;
    useCase.setState({ series: [series('T1'), dwi, { ...series('x'), description: '' }] });
    stores.current = { images: { peek: () => null, state: () => null } };
    const written = (compare = false) => {
      const { ctx, texts } = recordingContext();
      const shown = pane('axial', compare);
      shown.drawLabels(ctx, shown.plane()!);
      return texts;
    };
    setView({ seriesId: 'T1', fusion: { ...view().fusion, seriesId: 'DWI' } });
    expect(written()).toContain('Overlay DWI, volume 2 of 2, b = 1,000 s/mm²');
    expect(written(true).join()).not.toContain('Overlay'); // the second pane shows one series
    setView({ fusion: { ...view().fusion, seriesId: 'x' } });
    expect(written()).toContain('Overlay Unnamed series');
    setView({ fusion: { ...view().fusion, seriesId: null } });
    expect(written().join()).not.toContain('Overlay');
  });
});
