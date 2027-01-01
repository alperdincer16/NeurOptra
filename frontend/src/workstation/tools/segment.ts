/** Painting into the selected segmentation. */
import { toast } from '@/components/ui';
import type { Series, Vec3 } from '@/lib/api/types';
import { changeText } from '@/lib/masks/measure';
import { growRegion } from '@/lib/masks/ops';
import { brushVoxels, layerAxis, outlineVoxels, voxelOnSlice } from '@/lib/masks/slice';
import { along, dot, sub } from '@/lib/vec';
import { fullBox } from '../engine/mask-volume';
import { gridOf, type Grid } from '../engine/volume';
import { session } from '../session';
import { findSeries, useCase } from '../state/case';
import { beginStroke, cancelStroke, endStroke, imageValues, maskReady, maskVoxelMl, paint, replaceMask, sayNotReady, selectedSegmentation } from '../state/masks';
import { growTolerance, options, setOptions, valueDecimals, valueRange } from '../state/tool-options';
import { setView, view } from '../state/view';
import { drawDot, strokeLine } from '../views/pane';
import { redrawOverlays } from '../views/panes';
import type { SlicePane } from '../views/slice-pane';
import { registerTool, type SlicePointer, type Tool, type ToolPointer } from './types';

interface Target { id: string; series: Series; grid: Grid }

/** The segmentation that receives the edit, or a message why there is none. */
function editable(p: SlicePointer): Target | null {
  const { readOnly, ended } = useCase.getState();
  // The right to change the case can end while a tool is chosen. What would be drawn then could not be stored.
  if (readOnly) {
    toast.info('You can view this case but not change it.', { description: ended ?? undefined });
    return null;
  }
  const target = selectedSegmentation();
  if (!target) {
    toast.info('Select or create a segmentation first', { description: 'The list is in the panel on the right.' });
    return null;
  }
  const series = findSeries(target.series_id);
  if (!series) return null;
  if (!maskReady(target.id)) {
    sayNotReady(target.id);
    return null;
  }
  if (p.pane.series?.id !== series.id) toast.info(`Editing on ${p.pane.series?.description ?? 'another image'}`, { description: `The mask belongs to “${series.description}”. Voxels are set in that image’s grid.` });
  return { id: target.id, series, grid: gridOf(series) };
}

/**
 * The image values a tool compares with: those of the mask's own series, in the frame that is
 * shown. Without them the tool does nothing, says so, and they are fetched.
 */
function valuesFor(target: Target): ArrayLike<number> | null {
  const data = imageValues(target.series);
  if (!data) toast.info('The image of this mask is still loading', { description: `The values of “${target.series.description}” are needed here. Try again in a moment.` });
  return data;
}

/** Additional conditions a voxel has to meet, from the brush settings. Null when they cannot be checked now; a message says why. */
function voxelFilter(target: Target, value: boolean): ((index: number) => boolean) | null {
  const { limit, protect } = options().brush;
  if (!value) return () => true;
  const { low, high } = valueRange(target.series);
  const data = limit ? valuesFor(target) : null;
  if (limit && !data) return null;
  const volume = session().masks.volumes.get(target.series.id);
  const others = protect && volume ? useCase.getState().segmentations.filter((s) => s.id !== target.id && s.series_id === target.series.id && volume.has(s.id) && !view().hiddenMasks[s.id]).map((s) => s.id) : [];
  return (index) => (!data || (data[index] >= low && data[index] <= high)) && !others.some((other) => volume!.isSet(other, index));
}

// -------------------------------------------------------------------- brush

let brushing: (Target & { last: Vec3; value: boolean; filter: (index: number) => boolean }) | null = null;
let hovered: SlicePointer | null = null;

function dab(p: SlicePointer, from: Vec3, to: Vec3): void {
  if (!brushing) return;
  const { grid, value, filter } = brushing;
  const { diameterMm, shape } = options().brush;
  const plane = p.pane.plane();
  if (!plane) return;
  const { normal } = plane;
  // The disc works on the slice that is in view now, also when the wheel turned since the last position.
  const start = shape === 'disc' ? along(from, normal, dot(sub(plane.center, from), normal)) : from;
  const { box, has } = brushVoxels(grid, start, to, diameterMm / 2, shape === 'disc' ? normal : null);
  paint(box, value, (i, j, k, index) => has(i, j, k) && filter(index));
}
const resize = (_p: ToolPointer, delta: number): boolean => {
  setOptions('brush', { diameterMm: Math.min(80, Math.max(0.5, options().brush.diameterMm * (delta > 0 ? 0.89 : 1.12))) });
  redrawOverlays();
  return true;
};
function drawCursor(ctx: CanvasRenderingContext2D, pane: SlicePane): void {
  if (hovered?.pane !== pane) return;
  const plane = pane.plane();
  if (!plane) return;
  ctx.beginPath();
  ctx.arc(hovered.x, hovered.y, Math.max(1.5, options().brush.diameterMm / 2 / plane.mmPerPixel), 0, Math.PI * 2);
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(0,0,0,.55)';
  ctx.stroke();
  ctx.lineWidth = 1.25;
  ctx.strokeStyle = selectedSegmentation()?.color ?? '#ffffff';
  ctx.stroke();
}
for (const [id, erase] of [['brush', false], ['eraser', true]] as const) {
  registerTool({
    id,
    works: 'slice',
    cursor: () => 'none',
    activate: () => setView({ hint: erase ? 'Paint over voxels to remove them. Alt+wheel changes the size.' : 'Paint voxels into the selected segmentation. Ctrl removes instead, Alt+wheel changes the size.' }),
    deactivate() { cancelStroke(); brushing = null; hovered = null; },
    down(p) {
      if (p.on !== 'slice') return false;
      const target = editable(p);
      if (!target) return;
      const value = erase === (p.ctrl ?? false);
      const filter = voxelFilter(target, value);
      if (!filter || !beginStroke(target.id)) return;
      brushing = { ...target, last: p.world, value, filter };
      dab(p, p.world, p.world);
    },
    move(p) {
      if (p.on !== 'slice') return;
      hovered = p;
      if (brushing) {
        dab(p, brushing.last, p.world);
        brushing.last = p.world;
      }
      redrawOverlays();
    },
    up() {
      if (brushing) endStroke(brushing.value ? 'Brush' : 'Erase');
      brushing = null;
    },
    hover(p) { hovered = p.on === 'slice' ? p : null; redrawOverlays(); },
    leave() { hovered = null; redrawOverlays(); },
    wheel: resize,
    key(event) {
      if (event.key !== 'Escape' || !brushing) return false;
      cancelStroke();
      brushing = null;
      return true;
    },
    drawSlice: drawCursor,
  } satisfies Tool);
}

// -------------------------------------------------------- contour and polygon

let outline: { pane: SlicePane; points: Vec3[]; hover: Vec3 | null; tool: string } | null = null;

/** Fills what the slice in view shows inside an outline. */
function fillOutline(p: SlicePointer, points: Vec3[], value: boolean): void {
  const target = editable(p);
  const plane = p.pane.plane();
  if (!target || !plane || points.length < 3) return;
  const filter = voxelFilter(target, value);
  if (!filter || !beginStroke(target.id)) return;
  const { box, has } = outlineVoxels(target.grid, points, plane);
  paint(box, value, (i, j, k, index) => has(i, j, k) && filter(index));
  endStroke(value ? 'Fill outline' : 'Erase outline');
}
/** Whether an outline can be started: there is a mask to fill, and what its filling depends on is at hand. Asked before the user draws, not after. */
const canOutline = (p: SlicePointer): boolean => {
  const target = editable(p);
  return !!target && (p.ctrl || !!voxelFilter(target, true));
};
function drawOutline(ctx: CanvasRenderingContext2D, pane: SlicePane): void {
  if (outline?.pane !== pane) return;
  const color = selectedSegmentation()?.color ?? '#ffffff';
  const points = (outline.hover ? [...outline.points, outline.hover] : outline.points).map((q) => pane.toPane(q));
  strokeLine(ctx, points, color, { closed: outline.tool === 'polygon' && points.length > 2, width: 1.75 });
  if (outline.tool === 'polygon') points.forEach((q) => drawDot(ctx, q.x, q.y, color, 3));
}
const drop = () => { outline = null; redrawOverlays(); };

registerTool({
  id: 'contour',
  works: 'slice',
  cursor: () => 'crosshair',
  activate: () => setView({ hint: 'Draw around the region. The inside is filled on this slice; Ctrl removes it instead.' }),
  deactivate: drop,
  down(p) {
    if (p.on !== 'slice') return false;
    if (!canOutline(p)) return;
    outline = { pane: p.pane, points: [p.world], hover: null, tool: 'contour' };
  },
  move(p) {
    if (!outline || p.on !== 'slice') return;
    outline.points.push(p.world);
    redrawOverlays();
  },
  up(p) {
    if (outline && p.on === 'slice') fillOutline(p, outline.points, !p.ctrl);
    drop();
  },
  key: (event) => (event.key === 'Escape' && outline ? (drop(), true) : false),
  drawSlice: drawOutline,
});

let lastPointer: SlicePointer | null = null;
const closePolygon = (value: boolean) => {
  if (outline && lastPointer && outline.points.length > 2) fillOutline({ ...lastPointer, pane: outline.pane }, outline.points, value);
  drop();
};
registerTool({
  id: 'polygon',
  works: 'slice',
  cursor: () => 'crosshair',
  activate: () => setView({ hint: 'Click the corners. Clicking the first one again, a double-click or Enter fills the region; with Ctrl it is removed. Backspace deletes the last corner.' }),
  deactivate: drop,
  down(p) {
    if (p.on !== 'slice') return false;
    lastPointer = p;
    if (!outline || outline.pane !== p.pane) {
      if (!canOutline(p)) return;
      outline = { pane: p.pane, points: [], hover: null, tool: 'polygon' };
    }
    const first = outline.points.length > 2 ? p.pane.toPane(outline.points[0]) : null;
    if (p.clicks > 1 || (first && Math.hypot(first.x - p.x, first.y - p.y) < 8)) return closePolygon(!p.ctrl);
    outline.points.push(p.world);
    redrawOverlays();
  },
  hover(p) {
    if (!outline) return;
    outline.hover = p.on === 'slice' && p.pane === outline.pane ? p.world : null;
    redrawOverlays();
  },
  key(event) {
    if (!outline) return false;
    if (event.key === 'Enter') return closePolygon(!event.ctrlKey), true;
    if (event.key === 'Escape') return drop(), true;
    if (event.key === 'Backspace') {
      outline.points.pop();
      if (!outline.points.length) outline = null;
      redrawOverlays();
      return true;
    }
    return false;
  },
  drawSlice: drawOutline,
});

// ----------------------------------------------------------- region growing

registerTool({
  id: 'grow',
  works: 'slice',
  cursor: () => 'crosshair',
  activate: () => setView({ hint: 'Click inside the structure. Connected voxels with similar intensity are added; Ctrl removes them.' }),
  down(p) {
    if (p.on !== 'slice') return false;
    const target = editable(p);
    const plane = p.pane.plane();
    if (!target || !plane) return;
    const data = valuesFor(target);
    if (!data) return;
    const { grid, series } = target;
    // The voxel of the slice in view under the pointer, the same one the brush would take.
    const seed = voxelOnSlice(grid, p.world, plane.normal);
    if (seed.some((v, a) => v < 0 || v >= grid.dims[a])) return;
    const range = growTolerance(series);
    const at = ([i, j, k]: number[]) => data[i + grid.dims[0] * (j + grid.dims[1] * k)];
    const clicked = at(seed);
    // The value of a small neighborhood is steadier than that of one noisy voxel. Voxels beyond the tolerance belong to something else: around a thin vessel, these are most of them.
    const near: number[] = [];
    for (let k = -1; k <= 1; k++) for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const q = [seed[0] + i, seed[1] + j, seed[2] + k];
      if (q.every((v, a) => v >= 0 && v < grid.dims[a]) && Math.abs(at(q) - clicked) <= range) near.push(at(q));
    }
    const value = near.sort((a, b) => a - b)[near.length >> 1];
    const { radiusMm, flat } = options().grow;
    const [low, high] = [value - range, value + range];
    // "Only this slice" stays in the layer of voxels that lies most nearly in the slice in view.
    const { mask, count } = growRegion(data, grid.dims, grid.spacing, seed, { low, high, radiusMm, axis: flat ? layerAxis(grid.worldFromVoxel, plane.normal) : null });
    if (!count) return;
    const volume = session().masks.volumes.get(series.id)!;
    const current = volume.read(target.id, fullBox(grid.dims));
    for (let i = 0; i < current.length; i++) if (mask[i]) current[i] = p.ctrl ? 0 : 1;
    const text = changeText(replaceMask(target.id, p.ctrl ? 'Remove region' : 'Region growing', current), maskVoxelMl({ series_id: series.id }));
    toast.success(text[0].toUpperCase() + text.slice(1), { description: `Values from ${low.toFixed(valueDecimals(series))} to ${high.toFixed(valueDecimals(series))}` });
  },
});
