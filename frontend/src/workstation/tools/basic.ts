/** Looking around and measuring. */
import type { Measurement, MeasurementType, MeasurementUnit, StageObject, Vec3 } from '@/lib/api/types';
import { toast } from '@/components/ui';
import { formatMeasure } from '@/lib/format';
import { seriesName } from '@/lib/series';
import { angleAt, dist, formatPoint, pathLength } from '@/lib/vec';
import { gridOf } from '../engine/volume';
import { session } from '../session';
import { findMesh, findSeries, useCase } from '../state/case';
import { finalId, withFinalIds } from '../state/ids';
import { changeStage, currentStage, isSimulated, planData, stageObjectOf, usePlan } from '../state/plan';
import { newId, now } from '../state/plan-data';
import { sayWhere, stageNow } from '../state/target';
import { frameOf, setView, setWindow, view, windowOf } from '../state/view';
import { isNamed, nameOf } from '../views/names';
import { drawDot, drawPlate, drawText, SANS, strokeLine } from '../views/pane';
import { redrawOverlays } from '../views/panes';
import { takenOn } from './measured';
import { DEEP_MM, SURFACE_PATHS, type Across, type Patch } from './surface-path';
import { registerTool, type Tool, type ToolPointer } from './types';

/** World position a click stands for: the slice point, or what is seen in 3D, a surface or the images drawn there. */
export const pointOf = (p: ToolPointer): Vec3 | null => (p.on === 'slice' ? p.world : (p.hit?.point ?? p.pane.inVolume(p.x, p.y)));

// ----------------------------------------------------------------- navigate

/** Where the pointer rests on a structure in 3D */
let pointed: { pane: unknown; x: number; y: number } | null = null;
const point = (next: typeof pointed): void => {
  if (!pointed && !next) return;
  pointed = next;
  redrawOverlays();
};
/** Dragging turns the model; a click places the crosshair and selects the structure. The structure under the pointer is named. */
registerTool({
  id: 'navigate',
  works: '3d',
  cursor: () => 'grab',
  down: () => {
    point(null);
    return false;
  },
  hover: (p) => point(p.on === '3d' && p.hit && view().names !== 'off' && view().labels ? { pane: p.pane, x: p.x, y: p.y } : null),
  leave: () => point(null),
  deactivate: () => point(null),
  drawScene(ctx, pane) {
    // Looked up anew: the model may have turned under the pointer, or the structure may be gone.
    const id = pointed?.pane === pane ? pane.pick(pointed.x, pointed.y)?.id : undefined;
    const name = id && !isNamed(pane, id) ? nameOf(id, stageObjectOf(id)) : null;
    if (!pointed || !id || !name) return;
    ctx.font = `500 11px ${SANS}`;
    const half = ctx.measureText(name).width / 2 + 5;
    drawPlate(ctx, name, Math.min(Math.max(pointed.x + 12 + half, half + 2), pane.width - half - 2), Math.max(pointed.y - 16, 11), stageObjectOf(id)?.color ?? '#9fb0c8');
  },
  click(p) {
    if (p.on !== '3d') return;
    const cursor = pointOf(p);
    setView({ ...(cursor && { cursor }), selectedMesh: p.hit?.id ?? null });
  },
});

registerTool({ id: 'pan', works: 'both', cursor: () => 'grab', move: (p, dx, dy) => p.pane.panBy(dx, dy), down: () => true });

registerTool({
  id: 'window',
  works: 'slice',
  cursor: () => 'ns-resize',
  down: () => true,
  move(p, dx, dy) {
    if (p.on !== 'slice') return;
    const { series } = p.pane;
    if (!series) return;
    const w = windowOf(series);
    const range = Math.max(series.intensity.p99 - series.intensity.p01, 1e-6);
    const speed = Math.max(w.width, range * 0.05) / 260;
    setWindow(series.id, { center: w.center - dy * speed, width: Math.max(range * 0.002, w.width + dx * speed) });
  },
});

// -------------------------------------------------------------------- probe

let probe: { p: ToolPointer; lines: string[] } | null = null;
function readProbe(p: ToolPointer): void {
  const at = pointOf(p);
  const lines: string[] = [];
  if (at) {
    lines.push(formatPoint(at));
    for (const series of useCase.getState().series) {
      const image = session().images.peek(series.id, frameOf(series));
      const value = image?.volume.valueAt(at);
      if (value !== null && value !== undefined) lines.push(`${seriesName(series)}  ${Number.isInteger(value) ? value : value.toFixed(3)}${series.unit === 'HU' ? ' HU' : ''}`);
    }
    for (const s of useCase.getState().segmentations) {
      const volume = session().masks.volumes.get(s.series_id);
      const series = findSeries(s.series_id);
      if (!volume?.has(s.id) || !series || view().hiddenMasks[s.id]) continue;
      const g = gridOf(series);
      const m = g.voxelFromWorld;
      const [i, j, k] = [0, 1, 2].map((r) => Math.round(m[r] * at[0] + m[r + 4] * at[1] + m[r + 8] * at[2] + m[r + 12]));
      if (i < 0 || j < 0 || k < 0 || i >= g.dims[0] || j >= g.dims[1] || k >= g.dims[2]) continue;
      if (volume.isSet(s.id, i + g.dims[0] * (j + g.dims[1] * k))) lines.push(`in ${s.name}`);
    }
    if (p.on === '3d' && p.hit) lines.push(`on ${findMesh(p.hit.id)?.name ?? 'surface'}`);
  }
  probe = lines.length ? { p, lines } : null;
  redrawOverlays();
}
const drawProbe = (ctx: CanvasRenderingContext2D, pane: unknown) => {
  if (!probe || probe.p.pane !== pane) return;
  const { x, y } = probe.p;
  const left = x > ctx.canvas.clientWidth - 170;
  probe.lines.forEach((line, i) => drawText(ctx, line, x + (left ? -14 : 14), y + 18 + i * 15, { align: left ? 'right' : 'left' }));
};
registerTool({
  id: 'probe', works: 'both', hover: readProbe, down: (p) => { readProbe(p); const at = pointOf(p); if (at) setView({ cursor: at }); }, move: readProbe,
  leave() { probe = null; redrawOverlays(); }, deactivate() { probe = null; }, drawSlice: drawProbe, drawScene: drawProbe,
});

// ------------------------------------------------------------- measurements

/** What a point in 3D was set on: a structure in the shape and place the step showed at that moment. */
interface Under { mesh: string; version: string; transform: readonly number[] }
const underOf = (object: StageObject): Under => ({ mesh: object.mesh_id, version: object.version_id, transform: object.transform });
/** The structure as the step shows it now, if that is still what the point was set on. */
function stillUnder(under: Under): StageObject | null {
  const object = stageObjectOf(under.mesh);
  const same = !!object && finalId(object.version_id) === finalId(under.version) && object.transform.every((value, i) => value === under.transform[i]);
  return same ? object : null;
}
/**
 * Points of the measurement being placed. `on` keeps it in the kind of view where it was started,
 * `under` says for every point set in 3D what it lies on, and `mesh` is the structure a path or an outline stays on.
 * `drawn` counts the points that the pointer has added since the button was pressed.
 */
interface Draft {
  tool: string; points: Vec3[]; under: Under[]; on: 'slice' | '3d'; mesh: string | null; hover: Vec3 | null; drawn: number;
  /** As long as something is read that the area depends on: whether the case is still open when that is done */
  reading?: Promise<boolean>;
}
let draft: Draft | null = null;
/** Outlines that were closed before what their area depends on was there. Each one belongs to the step in which it was drawn, and is measured by itself. */
const waiting: { points: Vec3[]; stageId: string }[] = [];
export const cancelDraft = (): boolean => {
  if (!draft) return false;
  draft = null;
  redrawOverlays();
  return true;
};

/** Drops the last outline that is still waiting. */
function giveUp(): boolean {
  if (!waiting.pop()) return false;
  redrawOverlays();
  return true;
}

/** The point under the pointer and, in 3D, what it lies on. Null where the step has nothing to measure on. */
function spot(p: ToolPointer): { at: Vec3; under: Under | null } | null {
  const at = pointOf(p);
  if (!at) return null;
  if (p.on === 'slice') return { at, under: null };
  const object = p.hit ? stageObjectOf(p.hit.id) : undefined;
  return object ? { at, under: underOf(object) } : null;
}
function place({ at, under }: NonNullable<ReturnType<typeof spot>>): void {
  if (!draft) return;
  draft.points.push(at);
  if (under) draft.under.push(under);
}
/** The ends of a line may lie on different structures; a path and an outline stay on the one they were started on. */
const strays = (p: ToolPointer): boolean => p.on === '3d' && !!draft?.mesh && NEED[draft.tool] === Infinity && (!p.hit || p.hit.face < 0 || finalId(p.hit.id) !== finalId(draft.mesh));

/**
 * Where a measurement comes from. In 3D it names the shape of every structure one of its points
 * lies on, and it describes the simulation as soon as one of them was changed by a simulated step.
 */
type Provenance = Pick<Measurement, 'basis' | 'source' | 'mesh_version_ids' | 'mesh_transforms'>;
function provenance(on: 'slice' | '3d', touched: StageObject[]): Provenance {
  if (on === 'slice') return { basis: 'original', source: 'image', mesh_version_ids: [] };
  return { basis: touched.some(isSimulated) ? 'simulated' : 'original', source: 'model', ...takenOn(touched) };
}
export function addMeasurement(type: MeasurementType, value: number, unit: MeasurementUnit, points: Vec3[], options: Provenance & { label?: string }, stageId = currentStage().id): void {
  const { label = '', ...rest } = options;
  const measurement: Measurement = { id: newId(), type, label, points, value, unit, created_at: now(), ...rest };
  changeStage(`Measure ${formatMeasure(value, unit)}`, (stage) => ({ ...stage, measurements: [...stage.measurements, measurement] }), { stageId });
  if (stageId === currentStage().id) setView({ selectedMeasurement: measurement.id });
}

/** Area of a planar outline. */
export function outlineArea(points: Vec3[]): number {
  let sum: Vec3 = [0, 0, 0];
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum = [sum[0] + a[1] * b[2] - a[2] * b[1], sum[1] + a[2] * b[0] - a[0] * b[2], sum[2] + a[0] * b[1] - a[1] * b[0]];
  }
  return Math.hypot(...sum) / 2;
}

const NEED: Record<string, number> = { distance: 2, angle: 3, path: Infinity, area: Infinity };
const HINTS: Record<string, string> = {
  distance: 'Click the two end points.', angle: 'Click a point, the corner, and a second point.',
  path: 'Click along the path. Double-click or Enter finishes, Backspace removes the last point.',
  area: 'Click or drag around the region. Double-click or Enter closes it, Backspace removes the last point.',
};

const DRAWN = '#f2d06b';

/** What an area is called that is not that of the surface inside its outline, and why it is not. */
const ACROSS = 'Area straight across';
const WHY: Record<Across, string> = {
  open: 'The surface inside this outline has an opening or an edge, or it goes on beside the outline',
  deep: `The surface inside this outline goes deeper than ${DEEP_MM} mm`,
  folded: 'The surface inside this outline folds back beneath itself',
  ring: 'This outline runs around the structure like a ring, or across the rim of a cavity',
};

/** Writes the area inside an outline into the step in which it was drawn. */
function keepArea(patch: Patch | 'crosses' | null, from: Provenance, stageId: string): void {
  if (!patch || patch === 'crosses') return void toast.info('Nothing was measured', { description: `The outline ${patch ? 'crosses itself' : 'encloses no part of the surface'}. Draw it again${patch ? ', with points closer together across furrows' : ''}.` });
  if (patch.across) {
    addMeasurement('image_area', outlineArea(patch.outline) / 100, 'cm²', patch.outline, { ...from, label: ACROSS }, stageId);
    toast.info(ACROSS, { description: `${WHY[patch.across]}, so this is the area straight across it.` });
  } else addMeasurement('surface_area', patch.areaMm2 / 100, 'cm²', patch.outline, from, stageId);
}
/** The same once everything is there that the area depends on. By then, the user can have gone on to anything else. */
async function keepLater(reading: Promise<boolean>, enclosed: ReturnType<typeof SURFACE_PATHS.outlined>, points: Vec3[], from: Provenance): Promise<void> {
  const { id: planId } = usePlan.getState().meta;
  const mine = { points, stageId: currentStage().id };
  waiting.push(mine);
  const isOpen = await reading;
  const at = waiting.indexOf(mine);
  if (at < 0) return; // given up
  waiting.splice(at, 1);
  redrawOverlays();
  if (!isOpen) return;
  // A copy of a plan has the same steps.
  const isThere = (planId === null || planId === usePlan.getState().meta.id) && planData().stages.some(({ id }) => id === mine.stageId);
  if (!isThere) return void toast.info('Nothing was measured', { description: 'The step in which the outline was drawn was closed or deleted before the original surface was there. Draw the outline again.' });
  // The surface can have been stored in the meantime.
  keepArea(enclosed(), withFinalIds(from), mine.stageId);
  sayWhere(stageNow(mine.stageId), mine.stageId);
}

function finish(): void {
  if (!draft) return;
  const { tool, points, on, mesh, under, reading } = draft;
  const touched = under.map(stillUnder);
  // An undo or another step in between: a number from points on a shape that is no longer shown would describe nothing.
  if (touched.includes(null)) {
    draft = null;
    redrawOverlays();
    return void toast.info('Nothing was measured', { description: 'A structure changed while the points were being set. Set them again.' });
  }
  const p = provenance(on, touched as StageObject[]);
  if (tool === 'distance' && points.length === 2) addMeasurement('distance', dist(points[0], points[1]), 'mm', points, p);
  else if (tool === 'angle' && points.length === 3) addMeasurement('angle', angleAt(points[0], points[1], points[2]), '°', points, p);
  else if (tool === 'path' && points.length > 1) {
    const curve = on === '3d' && mesh ? SURFACE_PATHS.follow(mesh, points, false) : points;
    addMeasurement('path', pathLength(curve), 'mm', curve, p);
  } else if (tool === 'area' && points.length > 2) {
    if (on === '3d' && mesh) {
      const enclosed = SURFACE_PATHS.outlined(mesh, points);
      if (reading) void keepLater(reading, enclosed, points, p);
      else keepArea(enclosed(), p, currentStage().id);
    } else addMeasurement('image_area', outlineArea(points) / 100, 'cm²', points, p);
  } else return;
  draft = null;
  redrawOverlays();
}

function preview(): string | null {
  if (!draft) return null;
  const points = draft.hover ? [...draft.points, draft.hover] : draft.points;
  if (draft.tool === 'angle') return points.length === 3 ? formatMeasure(angleAt(points[0], points[1], points[2]), '°') : null;
  if (draft.tool === 'area') return points.length > 2 && draft.on === 'slice' ? formatMeasure(outlineArea(points) / 100, 'cm²') : null;
  return points.length > 1 ? formatMeasure(pathLength(points), 'mm') : null;
}
function drawDraft(ctx: CanvasRenderingContext2D, project: (p: Vec3) => { x: number; y: number }): void {
  if (!draft) return;
  const points = (draft.hover ? [...draft.points, draft.hover] : draft.points).map(project);
  strokeLine(ctx, points, DRAWN, { closed: draft.tool === 'area' && points.length > 2, dash: [5, 4] });
  if (points.length <= 14) points.forEach((p) => drawDot(ctx, p.x, p.y, DRAWN, 3));
  const text = preview();
  const last = points.at(-1);
  if (text && last) drawPlate(ctx, text, last.x + 34, last.y - 16, DRAWN, true);
}

for (const id of ['distance', 'angle', 'path', 'area']) {
  registerTool({
    id,
    works: 'both',
    activate: () => setView({ hint: HINTS[id] }),
    deactivate: () => void cancelDraft(),
    down(p) {
      const found = spot(p);
      if (!found) return false;
      if (p.on === '3d' && p.hit!.face < 0 && NEED[id] === Infinity) {
        toast.info('This follows the surface of a structure', { description: 'A clip plane has cut through it here. Click on its surface, or measure on the slices.' });
        return true;
      }
      if (!draft || draft.on !== p.on || draft.tool !== id) draft = { tool: id, points: [], under: [], on: p.on, mesh: p.on === '3d' ? (p.hit?.id ?? null) : null, hover: null, drawn: 0 };
      draft.drawn = 0;
      if (id === 'area' && draft.mesh && !draft.points.length) {
        const mine = draft;
        mine.reading = SURFACE_PATHS.prepareOutline(draft.mesh)?.then((isOpen) => {
          mine.reading = undefined;
          if (!isOpen && draft === mine) draft = null;
          return isOpen;
        });
      }
      // Picking the second point on another structure is fine for lines, but a path stays on one surface.
      if (strays(p)) return true;
      if (p.clicks > 1 && NEED[id] === Infinity) return finish();
      place(found);
      draft.hover = null;
      if (draft.points.length >= NEED[id]) finish();
      redrawOverlays();
    },
    move(p) {
      const found = spot(p);
      if (!draft || !found) return;
      // Dragging draws freehand for outlines, and stretches the line for distances.
      if (id === 'area' || id === 'path') {
        const spacing = p.on === 'slice' ? (p.pane.plane()?.mmPerPixel ?? 1) * 4 : p.pane.projection().mmPerPixel(found.at) * 6;
        if (!strays(p) && dist(found.at, draft.points[draft.points.length - 1]) > spacing) {
          place(found);
          draft.drawn++;
        }
      } else draft.hover = found.at;
      redrawOverlays();
    },
    up(p) {
      const found = spot(p);
      if (draft && id === 'distance' && draft.points.length === 1 && found && draft.hover && dist(found.at, draft.points[0]) > 1) {
        place(found);
        finish();
      } else if (draft && id === 'area' && draft.drawn > 14) finish(); // drawn in one go; an outline of clicks is closed by the user
    },
    hover(p) {
      if (!draft?.points.length) return;
      draft.hover = p.on === draft.on ? pointOf(p) : null;
      redrawOverlays();
    },
    key(event) {
      if (event.key === 'Enter') return finish(), true;
      if (event.key === 'Backspace' && draft) {
        draft.points.pop();
        draft.under.pop();
        if (!draft.points.length) draft = null;
        redrawOverlays();
        return true;
      }
      return event.key === 'Escape' && (cancelDraft() || giveUp());
    },
    drawSlice: (ctx, pane) => draft?.on === 'slice' && drawDraft(ctx, (p) => pane.toPane(p)),
    drawScene: (ctx, pane) => {
      const projection = pane.projection();
      for (const { points, stageId } of waiting) if (stageId === currentStage().id) strokeLine(ctx, points.map((p) => projection.project(p)), DRAWN, { closed: true, dash: [5, 4] });
      if (draft?.on === '3d') drawDraft(ctx, (p) => projection.project(p));
    },
  } satisfies Tool);
}

// -------------------------------------------------------------------- notes

registerTool({
  id: 'annotate',
  works: 'both',
  activate: () => setView({ hint: 'Click the point the note belongs to.' }),
  down(p) {
    const at = pointOf(p);
    if (!at) return false;
    noteRequest.ask(at, p.on === '3d' ? (p.hit?.id ?? null) : null);
  },
});
/** Set by the workstation; opens the text dialog. */
export const noteRequest = { ask: (point: Vec3, meshId: string | null): void => void [point, meshId] };
