/** Painting into the selected segmentation. */
import { toast } from '@/components/ui';
import type { Vec3 } from '@/lib/api/types';
import { growRegion, type Axis } from '@/lib/masks/ops';
import { dot, sub, transformPoint } from '@/lib/vec';
import { clampBox, fullBox, type Box } from '../engine/mask-volume';
import { gridOf, type Grid } from '../engine/volume';
import { session } from '../session';
import { findSeries, useCase } from '../state/case';
import { beginStroke, cancelStroke, endStroke, maskReady, paint, replaceMask, selectedSegmentation } from '../state/masks';
import { options, setOptions } from '../state/tool-options';
import { setView, view } from '../state/view';
import { drawDot, strokeLine } from '../views/pane';
import { redrawOverlays } from '../views/panes';
import type { SlicePane } from '../views/slice-pane';
import { registerTool, type SlicePointer, type Tool, type ToolPointer } from './types';

/** The segmentation that receives the edit, or a message why there is none. */
function editable(p: SlicePointer): { id: string; grid: Grid } | null {
  const target = selectedSegmentation();
  if (!target) {
    toast.info('Select or create a segmentation first', { description: 'The list is in the panel on the right.' });
    return null;
  }
  const series = findSeries(target.series_id);
  if (!series) return null;
  if (!maskReady(target.id)) {
    toast.info('The mask is still loading.');
    return null;
  }
  if (p.pane.series?.id !== series.id) toast.info(`Editing on ${p.pane.series?.description ?? 'another image'}`, { description: `The mask belongs to “${series.description}”. Voxels are set in that image’s grid.` });
  return { id: target.id, grid: gridOf(series) };
}

/** Half the size of a voxel across the slice: voxels closer than this belong to the slice. */
const halfVoxel = (grid: Grid, normal: Vec3): number => {
  const m = grid.worldFromVoxel;
  return (Math.abs(dot([m[0], m[1], m[2]], normal)) + Math.abs(dot([m[4], m[5], m[6]], normal)) + Math.abs(dot([m[8], m[9], m[10]], normal))) / 2;
};

/** Voxel box around world points with a margin in mm. */
function boxAround(grid: Grid, points: Vec3[], mm: number): Box {
  const voxels = points.map((p) => transformPoint(grid.voxelFromWorld, p));
  const box: Box = {
    min: [0, 1, 2].map((a) => Math.min(...voxels.map((v) => v[a])) - mm / grid.spacing[a] - 1) as Vec3,
    max: [0, 1, 2].map((a) => Math.max(...voxels.map((v) => v[a])) + mm / grid.spacing[a] + 2) as Vec3,
  };
  return clampBox(box, grid.dims);
}

/** Additional conditions a voxel has to meet, from the brush settings. */
function voxelFilter(id: string, value: boolean): (index: number) => boolean {
  const { limit, low, high, protect } = options().brush;
  if (!value) return () => true;
  const target = selectedSegmentation();
  const image = limit && target ? session().images.peek(target.series_id, 0) : null;
  const volume = target ? session().masks.volumes.get(target.series_id) : undefined;
  const others = protect && volume ? useCase.getState().segmentations.filter((s) => s.id !== id && s.series_id === target!.series_id && volume.has(s.id) && !view().hiddenMasks[s.id]).map((s) => s.id) : [];
  return (index) => (!image || (image.volume.data[index] >= low && image.volume.data[index] <= high)) && !others.some((other) => volume!.isSet(other, index));
}

// -------------------------------------------------------------------- brush

let brushing: { id: string; grid: Grid; last: Vec3; value: boolean; filter: (index: number) => boolean } | null = null;
let hovered: SlicePointer | null = null;

function dab(p: SlicePointer, from: Vec3, to: Vec3): void {
  if (!brushing) return;
  const { grid, value, filter } = brushing;
  const { diameterMm, shape } = options().brush;
  const r = diameterMm / 2;
  const plane = p.pane.plane();
  if (!plane) return;
  const { normal } = plane;
  const half = halfVoxel(grid, normal);
  const m = grid.worldFromVoxel;
  const line = sub(to, from);
  const length2 = Math.max(1e-9, dot(line, line));
  const flat = shape === 'disc';
  const r2 = Math.max(r, Math.min(...grid.spacing) * 0.51) ** 2;
  paint(boxAround(grid, [from, to], flat ? r + half : r), value, (i, j, k, index) => {
    const x = m[0] * i + m[4] * j + m[8] * k + m[12] - from[0];
    const y = m[1] * i + m[5] * j + m[9] * k + m[13] - from[1];
    const z = m[2] * i + m[6] * j + m[10] * k + m[14] - from[2];
    const t = Math.min(1, Math.max(0, (x * line[0] + y * line[1] + z * line[2]) / length2));
    const dx = x - line[0] * t;
    const dy = y - line[1] * t;
    const dz = z - line[2] * t;
    let d2 = dx * dx + dy * dy + dz * dz;
    if (flat) {
      const h = dx * normal[0] + dy * normal[1] + dz * normal[2];
      if (h <= -half || h > half) return false;
      d2 -= h * h;
    }
    return d2 <= r2 && filter(index);
  });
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
      if (!target || !beginStroke(target.id)) return;
      const value = erase === (p.ctrl ?? false);
      brushing = { ...target, last: p.world, value, filter: voxelFilter(target.id, value) };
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

/** Fills the voxels of this slice whose centers lie inside an outline. */
function fillOutline(p: SlicePointer, points: Vec3[], value: boolean): void {
  const target = editable(p);
  const plane = p.pane.plane();
  if (!target || !plane || points.length < 3 || !beginStroke(target.id)) return;
  const { grid } = target;
  const { right, up, normal } = plane;
  const base = points[0];
  const polygon = points.map((q) => [dot(sub(q, base), right), dot(sub(q, base), up)]);
  const half = halfVoxel(grid, normal);
  const m = grid.worldFromVoxel;
  const filter = voxelFilter(target.id, value);
  paint(boxAround(grid, points, half), value, (i, j, k, index) => {
    const x = m[0] * i + m[4] * j + m[8] * k + m[12] - base[0];
    const y = m[1] * i + m[5] * j + m[9] * k + m[13] - base[1];
    const z = m[2] * i + m[6] * j + m[10] * k + m[14] - base[2];
    const h = x * normal[0] + y * normal[1] + z * normal[2];
    if (h <= -half || h > half) return false;
    const u = x * right[0] + y * right[1] + z * right[2];
    const v = x * up[0] + y * up[1] + z * up[2];
    let inside = false;
    for (let a = 0, b = polygon.length - 1; a < polygon.length; b = a++) {
      const [ua, va] = polygon[a];
      const [ub, vb] = polygon[b];
      if (va > v !== vb > v && u < ((ub - ua) * (v - va)) / (vb - va) + ua) inside = !inside;
    }
    return inside && filter(index);
  });
  endStroke(value ? 'Fill outline' : 'Erase outline');
}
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
    if (!editable(p)) return;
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
      if (!editable(p)) return;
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
    const segmentation = selectedSegmentation();
    const series = findSeries(segmentation?.series_id ?? null);
    const image = series && session().images.peek(series.id, 0);
    if (!target || !series) return;
    if (!image) return void toast.info('The image of this mask is still loading.');
    const { grid } = target;
    const seed = transformPoint(grid.voxelFromWorld, p.world).map(Math.round) as Vec3;
    if (seed.some((v, a) => v < 0 || v >= grid.dims[a])) return;
    const { data } = image.volume;
    // The value of a small neighborhood is steadier than that of one noisy voxel.
    const near: number[] = [];
    for (let k = -1; k <= 1; k++) for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
      const q = [seed[0] + i, seed[1] + j, seed[2] + k];
      if (q.every((v, a) => v >= 0 && v < grid.dims[a])) near.push(data[q[0] + grid.dims[0] * (q[1] + grid.dims[1] * q[2])]);
    }
    const value = near.sort((a, b) => a - b)[near.length >> 1];
    const { tolerance, radiusMm, flat } = options().grow;
    const range = (series.intensity.p99 - series.intensity.p01) * tolerance;
    const normal = p.pane.plane()!.normal;
    const m = grid.worldFromVoxel;
    const axis = ([0, 1, 2] as Axis[]).reduce((best, a) => (Math.abs(dot([m[a * 4], m[a * 4 + 1], m[a * 4 + 2]], normal)) > Math.abs(dot([m[best * 4], m[best * 4 + 1], m[best * 4 + 2]], normal)) ? a : best), 0 as Axis);
    const index = seed[0] + grid.dims[0] * (seed[1] + grid.dims[1] * seed[2]);
    const low = Math.min(value, data[index]) - range;
    const high = Math.max(value, data[index]) + range;
    const { mask, count } = growRegion(data, grid.dims, grid.spacing, seed, { low, high, radiusMm, axis: flat ? axis : null });
    if (!count) return;
    const volume = session().masks.volumes.get(series.id)!;
    const current = volume.read(target.id, fullBox(grid.dims));
    for (let i = 0; i < current.length; i++) if (mask[i]) current[i] = p.ctrl ? 0 : 1;
    const change = replaceMask(target.id, p.ctrl ? 'Remove region' : 'Region growing', current);
    const ml = (Math.abs(change) * grid.spacing[0] * grid.spacing[1] * grid.spacing[2]) / 1000;
    toast.success(`${ml.toFixed(2)} mL ${change < 0 ? 'removed' : 'added'}`, { description: `Values from ${low.toFixed(0)} to ${high.toFixed(0)}` });
  },
});
