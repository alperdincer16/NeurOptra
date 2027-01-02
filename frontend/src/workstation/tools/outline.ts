/** Incision, muscle, craniotomy and dura: one way to place, draw and adjust a line on a surface. */
import { toast } from '@/components/ui';
import type { Vec3 } from '@/lib/api/types';
import { incisionPreset } from '@/lib/surgery/presets';
import { add, cross, dist, dot, lerp, normalize, pathLength, perpendicular, resample, scale, sub } from '@/lib/vec';
import { aimAt } from '../engine/live';
import { useCase } from '../state/case';
import { sayLocked } from '../state/edit';
import { applyOutline, drawOutline, isBase, isCruciate, isOnlyCut, layerObjects, layersAbove, LAYER_OF, lengthOf, lockedLayers, moveControl, outlineDraft, placeShape, placeUnder, sayOpen, setDraft, tissueNames, usesPreset, type OutlineTool } from '../state/outline';
import { options, setOptions, type ToolOptions } from '../state/tool-options';
import { setView } from '../state/view';
import { drawDot, drawPlate, strokeLine } from '../views/pane';
import { redrawOverlays } from '../views/panes';
import type { ScenePane } from '../views/scene-pane';
import { registerTool, type ToolPointer } from './types';

const COLOR = '#f2c14e';
let stroke: { meshId: string; points: Vec3[] } | null = null;
let dragging: number | null = null;
let hovered: number | null = null;

const PLACE: Record<Exclude<OutlineTool, 'incision'>, string> = {
  muscle: 'Draw the base of the flap across the muscle. Everything above it is detached. Enter cuts.',
  craniotomy: 'Click on the bone to place the outline, then drag its points. Enter cuts.',
  dura: 'Click on the dura to place the opening, then drag its points. Enter cuts.',
};
const DRAW: Record<OutlineTool, string> = {
  incision: 'Draw the incision on the skin, or click its points one by one. Enter cuts.',
  muscle: 'Draw the line on the muscle, or click its points one by one. Enter cuts.',
  craniotomy: 'Draw around the bone flap, or click its corners one by one. Enter cuts.',
  dura: 'Draw the incision on the dura. Enter cuts.',
};
export function showHint(tool: OutlineTool): void {
  const burr = tool === 'craniotomy' && options().craniotomy.shape === 'burr';
  const place = tool === 'incision' ? `${incisionPreset(options().incision.preset)?.place} Then drag its points. Enter cuts.` : PLACE[tool];
  setView({ hint: burr ? 'Click on the bone for every burr hole. Enter drills them.' : usesPreset(tool) || isBase(tool) ? place : DRAW[tool] });
}
/** Corners that can be dragged: of a drawn line, or of a placed shape. */
function controlAt(p: ToolPointer): number | null {
  const draft = outlineDraft();
  if (!draft || p.on !== '3d') return null;
  const projection = p.pane.projection();
  let best: number | null = null;
  let nearest = p.touch ? 20 : 10;
  draft.controls.forEach((point, i) => {
    const s = projection.project(point);
    const d = Math.hypot(s.x - p.x, s.y - p.y);
    if (s.visible && d < nearest) [best, nearest] = [i, d];
  });
  return best;
}
const isClosed = (tool: OutlineTool, points: Vec3[]): boolean =>
  tool === 'craniotomy' || (!isBase(tool) && points.length > 3 && dist(points[0], points[points.length - 1]) < Math.min(12, pathLength(points) * 0.12));

for (const id of ['incision', 'muscle', 'craniotomy', 'dura'] as const) {
  const burrOnly = () => id === 'craniotomy' && options().craniotomy.shape === 'burr';
  /** Every structure of the layer is locked in this step: there is nothing to draw on. */
  const allLocked = (): boolean => {
    const locked = layerObjects(id).length ? [] : lockedLayers(id);
    if (locked.length) sayLocked(...locked);
    return locked.length > 0;
  };
  /** On the side of the head that is seen, and not what the pointer meets through an opening. A burr hole needs bone under the burr. */
  const under = (p: ToolPointer) => {
    const place = p.on === '3d' ? placeUnder(id, p.pane, p.x, p.y) : null;
    return place && place !== 'open' && burrOnly() && place.beside > options().craniotomy.burrDiameterMm / 2 ? 'open' : place;
  };
  const placeAt = (p: ToolPointer) => {
    const place = under(p);
    return place === 'open' ? null : place;
  };
  registerTool({
    id,
    works: '3d',
    targets: () => layerObjects(id).map((o) => o.mesh_id),
    cursor: (p) => (dragging !== null || controlAt(p) !== null ? 'move' : placeAt(p) ? 'crosshair' : 'grab'),
    activate() {
      showHint(id);
      if (outlineDraft()?.tool !== id) setDraft(null);
      if (!layerObjects(id).length && !allLocked()) toast.info(`No ${tissueNames[id]} surface in this step`, { description: `Build a surface from a segmentation of the ${tissueNames[id]} first, or show it if it is hidden.` });
      aimAt(() => ({ targets: layerObjects(id).map((o) => o.mesh_id), above: layersAbove(LAYER_OF[id]) }));
    },
    deactivate() {
      stroke = null;
      dragging = null;
      aimAt(null);
      setDraft(null);
    },
    down(p) {
      if (p.on !== '3d' || useCase.getState().readOnly) return false;
      const control = controlAt(p);
      if (control !== null) {
        dragging = control;
        return;
      }
      // With a preset or an existing line, dragging turns the view and a click places or adds.
      const start = usesPreset(id) || burrOnly() || (outlineDraft() && !isBase(id)) ? null : placeAt(p);
      if (!start) return false;
      stroke = { meshId: start.meshId, points: [start.point] };
    },
    move(p) {
      if (p.on !== '3d' || (dragging === null && !stroke)) return;
      const place = placeAt(p);
      if (!place) return;
      if (dragging !== null) return moveControl(dragging, place.point);
      if (!stroke || (!place.beside && place.meshId !== stroke.meshId)) return;
      if (isBase(id)) stroke.points = [stroke.points[0], place.point];
      else if (dist(place.point, stroke.points[stroke.points.length - 1]) > 1) stroke.points.push(place.point);
      redrawOverlays();
    },
    up() {
      dragging = null;
      const done = stroke;
      stroke = null;
      if (!done) return;
      const length = pathLength(done.points);
      if (isBase(id)) return length > 5 ? drawOutline(id, done.meshId, done.points, false) : redrawOverlays();
      if (length < 6) return drawOutline(id, done.meshId, [done.points[0]], isClosed(id, done.points));
      const closed = isClosed(id, done.points);
      drawOutline(id, done.meshId, resample(done.points, Math.min(14, Math.max(4, length / 14)), closed), closed);
    },
    click(p) {
      if (p.on !== '3d' || useCase.getState().readOnly) return;
      const place = under(p);
      if (!place) return void allLocked();
      if (place === 'open') return sayOpen(id);
      const draft = outlineDraft();
      if (burrOnly()) return drawOutline(id, place.meshId, draft?.meshId === place.meshId ? [...draft.controls, place.point] : [place.point], false);
      if (usesPreset(id)) return placeShape(id, place.meshId, place.point, place.normal);
      if (draft && (place.beside || draft.meshId === place.meshId) && !isBase(id)) drawOutline(id, draft.meshId, [...draft.controls, place.point], draft.closed);
    },
    hover(p) {
      const now = controlAt(p);
      if (now !== hovered) {
        hovered = now;
        redrawOverlays();
      }
    },
    wheel(_p, delta) {
      const factor = delta > 0 ? 0.95 : 1.05;
      if (!outlineDraft()?.placed) return false;
      const size = <K extends 'incision' | 'dura'>(key: K) => setOptions(key, { sizeMm: Math.round(options()[key].sizeMm * factor * 10) / 10 } as Partial<ToolOptions[K]>);
      if (id === 'incision' || id === 'dura') size(id);
      else if (id === 'craniotomy') setOptions('craniotomy', { widthMm: options().craniotomy.widthMm * factor, heightMm: options().craniotomy.heightMm * factor });
      return true;
    },
    key(event) {
      const draft = outlineDraft();
      if (event.key === 'Enter' && draft) return void applyOutline(), true;
      if (event.key === 'Escape' && draft) return setDraft(null), true;
      if (event.key === 'Backspace' && draft && !draft.placed && draft.controls.length > 1) return drawOutline(id, draft.meshId, draft.controls.slice(0, -1), draft.closed), true;
      return false;
    },
    drawScene: (ctx, pane) => drawDraft(ctx, pane),
    drawSlice(ctx, pane) {
      const draft = outlineDraft();
      const plane = pane.plane();
      if (!draft || !plane) return;
      // Where the cut crosses this slice.
      const line = draft.closed ? [...draft.line, draft.line[0]] : draft.line;
      for (let i = 1; i < line.length; i++) {
        const [a, b] = [pane.toPane(line[i - 1], plane), pane.toPane(line[i], plane)];
        if (a.depth > 0 === b.depth > 0) continue;
        const q = lerp([a.x, a.y, a.depth], [b.x, b.y, b.depth], a.depth / (a.depth - b.depth));
        const inward = scale(draft.normals[i - 1] ?? [0, 0, 0], -10);
        const end = pane.toPane(add(line[i], inward), plane);
        strokeLine(ctx, [{ x: q[0], y: q[1] }, { x: q[0] + end.x - b.x, y: q[1] + end.y - b.y }], COLOR, { width: 2 });
        drawDot(ctx, q[0], q[1], COLOR, 3.5);
      }
    },
  });
}

function drawDraft(ctx: CanvasRenderingContext2D, pane: ScenePane): void {
  const projection = pane.projection();
  const { position } = projection.state;
  const facing = (point: Vec3, normal: Vec3) => dot(projection.state.orthographic ? scale(projection.axes.forward, -1) : sub(position, point), normal) > 0;
  if (stroke) strokeLine(ctx, stroke.points.map((q) => projection.project(q)), COLOR, { width: 2.5 });
  const draft = outlineDraft();
  if (!draft) return;
  const { line, normals, closed, controls } = draft;
  const cruciate = isCruciate(draft);
  // The far side of the head is drawn faintly.
  if (cruciate) {
    for (const arm of controls.slice(1)) strokeLine(ctx, [controls[0], arm].map((q) => projection.project(q)), COLOR, { width: 2.5 });
    strokeLine(ctx, controls.slice(1).map((q) => projection.project(q)), COLOR, { width: 1.2, dash: [4, 4], closed: true });
  } else {
    const count = closed ? line.length : line.length - 1;
    for (let i = 0; i < count; ) {
      const front = facing(line[i], normals[i] ?? [0, 0, 0]);
      const run = [line[i]];
      while (i < count && facing(line[i], normals[i] ?? [0, 0, 0]) === front) run.push(line[(++i) % line.length]);
      ctx.globalAlpha = front ? 1 : 0.25;
      strokeLine(ctx, run.map((q) => projection.project(q)), COLOR, { width: 2.5 });
    }
    ctx.globalAlpha = 1;
  }
  if (draft.arms) {
    const [a, b, c, d] = draft.arms.map((arm) => projection.project(arm.point));
    for (const cut of [[a, projection.project(line[0]), b], [c, projection.project(line[line.length - 1]), d]]) strokeLine(ctx, cut, COLOR, { width: 2.5 });
    for (const base of [[a, c], [b, d]]) strokeLine(ctx, base, COLOR, { width: 1.2, dash: [4, 4] });
  }
  const hinged = !closed && !cruciate && !draft.arms && draft.tool !== 'muscle' && line.length > 2 && (draft.tool !== 'incision' || !isOnlyCut(options().incision));
  if (hinged) strokeLine(ctx, [line[line.length - 1], ...(draft.closing ?? []), line[0]].map((q) => projection.project(q)), COLOR, { width: 1.2, dash: [4, 4] });
  if (isBase(draft.tool) && line.length > 1) {
    const middle = lerp(line[0], line[line.length - 1], 0.5);
    const along = normalize(sub(line[line.length - 1], line[0]));
    let up = cross(along, normals[0] ?? [1, 0, 0]);
    if (dot(up, draft.free) < 0) up = scale(up, -1);
    const [a, b] = [projection.project(middle), projection.project(add(middle, scale(up, 16)))];
    strokeLine(ctx, [a, b], COLOR, { width: 2 });
    drawPlate(ctx, 'detach', b.x, b.y - 8, COLOR, true);
  }
  for (const hole of draft.burrHoles) {
    if (!facing(hole.center, hole.normal)) continue;
    const r = options().craniotomy.burrDiameterMm / 2;
    const u = perpendicular(hole.normal);
    const v = cross(hole.normal, u);
    strokeLine(ctx, Array.from({ length: 24 }, (_, i) => projection.project(add(hole.center, add(scale(u, Math.cos((i / 12) * Math.PI) * r), scale(v, Math.sin((i / 12) * Math.PI) * r))))), '#ffffff', { closed: true, width: 1.5 });
  }
  controls.forEach((point, i) => {
    const s = projection.project(point);
    if (!s.visible) return;
    ctx.globalAlpha = facing(point, normalize(sub(point, draft.placed?.center ? add(draft.placed.center, scale(draft.placed.normal, -80)) : point), [0, 0, 1])) || !draft.placed ? 1 : 0.3;
    drawDot(ctx, s.x, s.y, i === hovered || i === dragging ? '#ffffff' : COLOR, i === hovered || i === dragging ? 6 : 4);
  });
  ctx.globalAlpha = 1;
  if (line.length > 1 && !isBase(draft.tool)) {
    const s = projection.project(line[0]);
    drawPlate(ctx, `${(lengthOf(draft) / 10).toFixed(1)} cm`, s.x + 34, s.y - 14, COLOR, true);
  }
}
