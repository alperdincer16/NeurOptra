/**
 * Handles for moving, turning and scaling along three axes, drawn over the panes. The owner
 * keeps the matrix; the gizmo turns pointer movement into a change of that matrix.
 */
import type { Matrix4Elements, Vec3 } from '@/lib/api/types';
import { add, along, cross, dot, multiply, normalize, perpendicular, rotationAbout, scale, sub, translation } from '@/lib/vec';
import type { ViewProjection } from '../engine/camera';
import { drawText, SANS } from '../views/pane';
import type { SlicePane } from '../views/slice-pane';
import type { ToolPointer } from './types';

export type Handle =
  | { kind: 'move'; axis: 0 | 1 | 2 }
  | { kind: 'turn'; axis: 0 | 1 | 2 }
  | { kind: 'scale'; axis: 0 | 1 | 2 }
  | { kind: 'free' }
  | { kind: 'size' };
export interface GizmoFrame { pivot: Vec3; axes: [Vec3, Vec3, Vec3]; names: [[string, string], [string, string], [string, string]]; scalable: boolean }

const COLORS = ['#7fb2f5', '#8fd694', '#f0847c'];
const REACH = 74;
const RING = 56;
export const ANATOMICAL: Pick<GizmoFrame, 'axes' | 'names'> = { axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], names: [['R', 'L'], ['A', 'P'], ['S', 'I']] };

/** What the gizmo needs from a camera; slices provide it too. */
export type GizmoView = Pick<ViewProjection, 'axes' | 'project' | 'rayAt' | 'mmPerPixel'>;

interface Screen { x: number; y: number }
const segmentDistance = (p: Screen, a: Screen, b: Screen): number => {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const t = Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t);
};

/** Points of the ring around an axis, in the world. */
function ring(frame: GizmoFrame, axis: number, radiusMm: number): Vec3[] {
  const u = frame.axes[(axis + 1) % 3];
  const v = frame.axes[(axis + 2) % 3];
  return Array.from({ length: 49 }, (_, i) => {
    const a = (i / 48) * Math.PI * 2;
    return add(frame.pivot, add(scale(u, Math.cos(a) * radiusMm), scale(v, Math.sin(a) * radiusMm)));
  });
}

function layout(frame: GizmoFrame, view: GizmoView) {
  const mm = view.mmPerPixel(frame.pivot);
  const center = view.project(frame.pivot);
  return {
    mm, center,
    tips: frame.axes.map((axis) => [view.project(along(frame.pivot, axis, REACH * mm)), view.project(along(frame.pivot, axis, -REACH * mm))] as const),
    knobs: frame.axes.map((axis) => view.project(along(frame.pivot, axis, (REACH + 20) * mm))),
    rings: [0, 1, 2].map((axis) => ring(frame, axis, RING * mm).map((p) => view.project(p))),
    size: { x: center.x + REACH * 0.9, y: center.y + REACH * 0.9 },
  };
}

export function drawGizmo(ctx: CanvasRenderingContext2D, frame: GizmoFrame, view: GizmoView, active: Handle | null): void {
  const { center, tips, knobs, rings, size } = layout(frame, view);
  if (!center.visible) return;
  const is = (kind: Handle['kind'], axis = -1) => active?.kind === kind && (!('axis' in active) || active.axis === axis);
  ctx.lineCap = 'round';
  for (let axis = 0; axis < 3; axis++) {
    ctx.strokeStyle = COLORS[axis];
    ctx.globalAlpha = active && !is('turn', axis) ? 0.25 : 0.75;
    ctx.lineWidth = is('turn', axis) ? 3 : 1.5;
    ctx.beginPath();
    rings[axis].forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.stroke();
  }
  for (let axis = 0; axis < 3; axis++) {
    ctx.globalAlpha = active && !is('move', axis) ? 0.35 : 1;
    ctx.strokeStyle = COLORS[axis];
    ctx.lineWidth = is('move', axis) ? 4 : 2.5;
    ctx.beginPath();
    ctx.moveTo(tips[axis][1].x, tips[axis][1].y);
    ctx.lineTo(tips[axis][0].x, tips[axis][0].y);
    ctx.stroke();
    // An axis that points at the viewer has no direction on screen to label.
    if (Math.hypot(tips[axis][0].x - center.x, tips[axis][0].y - center.y) > 14) {
      const font = `600 12px ${SANS}`;
      const away = (tip: Screen, by: number) => ({ x: tip.x + ((tip.x - center.x) / REACH) * by, y: tip.y + ((tip.y - center.y) / REACH) * by });
      const a = away(tips[axis][0], frame.scalable ? 34 : 13);
      const b = away(tips[axis][1], 13);
      drawText(ctx, frame.names[axis][0], a.x, a.y + 4, { color: COLORS[axis], font, align: 'center' });
      drawText(ctx, frame.names[axis][1], b.x, b.y + 4, { color: COLORS[axis], font, align: 'center' });
    }
    if (frame.scalable) {
      ctx.globalAlpha = active && !is('scale', axis) ? 0.35 : 1;
      ctx.fillStyle = COLORS[axis];
      ctx.fillRect(knobs[axis].x - 4.5, knobs[axis].y - 4.5, 9, 9);
    }
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = is('free') ? '#ffffff' : 'rgba(255,255,255,.75)';
  ctx.fillRect(center.x - 6, center.y - 6, 12, 12);
  if (frame.scalable) {
    ctx.save();
    ctx.translate(size.x, size.y);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = is('size') ? '#ffffff' : 'rgba(255,255,255,.75)';
    ctx.fillRect(-5, -5, 10, 10);
    ctx.restore();
  }
}

export function handleAt(frame: GizmoFrame, view: GizmoView, p: Screen, touch = false): Handle | null {
  const { center, tips, knobs, rings, size } = layout(frame, view);
  if (!center.visible) return null;
  const reach = touch ? 18 : 9;
  const near = (q: Screen) => Math.hypot(p.x - q.x, p.y - q.y) < reach + 2;
  if (near(center)) return { kind: 'free' };
  if (frame.scalable) {
    if (near(size)) return { kind: 'size' };
    const knob = knobs.findIndex(near);
    if (knob >= 0) return { kind: 'scale', axis: knob as 0 };
  }
  const moves = tips.map(([a, b]) => Math.min(segmentDistance(p, center, a), segmentDistance(p, center, b)));
  const turns = rings.map((points) => Math.min(...points.slice(1).map((q, i) => segmentDistance(p, points[i], q))));
  const move = moves.indexOf(Math.min(...moves));
  const turn = turns.indexOf(Math.min(...turns));
  if (Math.min(moves[move], turns[turn]) > reach) return null;
  return moves[move] <= turns[turn] ? { kind: 'move', axis: move as 0 } : { kind: 'turn', axis: turn as 0 };
}

/** One drag of a handle. `update` returns the whole change since the start, in world coordinates. */
export class GizmoDrag {
  private readonly at: { x: number; y: number };
  private readonly angle: number;
  private readonly offset: number;
  constructor(private readonly frame: GizmoFrame, private readonly view: GizmoView, readonly handle: Handle, p: Screen) {
    this.at = { x: p.x, y: p.y };
    this.angle = handle.kind === 'turn' ? this.angleAt(p, handle.axis) : 0;
    this.offset = handle.kind === 'move' || handle.kind === 'scale' ? this.along(p, handle.axis) : 0;
  }

  /** Position on an axis closest to the pointer's ray. */
  private along(p: Screen, axis: number): number {
    const { origin, direction } = this.view.rayAt(p.x, p.y);
    const a = this.frame.axes[axis];
    const w = sub(this.frame.pivot, origin);
    const b = dot(a, direction);
    const denominator = 1 - b * b;
    if (denominator < 1e-3) return 0;
    return (b * dot(direction, w) - dot(a, w)) / denominator;
  }
  private angleAt(p: Screen, axis: number): number {
    const { origin, direction } = this.view.rayAt(p.x, p.y);
    const n = this.frame.axes[axis];
    const facing = dot(direction, n);
    if (Math.abs(facing) < 0.12) {
      // Seen from the side the ring is a line; moving along it turns the object.
      const mm = this.view.mmPerPixel(this.frame.pivot);
      const side = normalize(cross(n, direction));
      const a = this.view.project(this.frame.pivot);
      const b = this.view.project(along(this.frame.pivot, side, mm * 10));
      return ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / 10 / RING;
    }
    const hit = along(origin, direction, dot(sub(this.frame.pivot, origin), n) / facing);
    const d = sub(hit, this.frame.pivot);
    return Math.atan2(dot(d, this.frame.axes[(axis + 2) % 3]), dot(d, this.frame.axes[(axis + 1) % 3]));
  }

  update(p: Screen, snap = false): { matrix: Matrix4Elements; text: string } {
    const { frame, handle } = this;
    if (handle.kind === 'move') {
      let mm = this.along(p, handle.axis) - this.offset;
      if (snap) mm = Math.round(mm);
      return { matrix: translation(scale(frame.axes[handle.axis], mm)), text: `${Math.abs(mm).toFixed(1)} mm ${frame.names[handle.axis][mm >= 0 ? 0 : 1]}` };
    }
    if (handle.kind === 'turn') {
      let angle = this.angleAt(p, handle.axis) - this.angle;
      angle = Math.atan2(Math.sin(angle), Math.cos(angle));
      if (snap) angle = (Math.round(((angle * 180) / Math.PI) / 5) * 5 * Math.PI) / 180;
      return { matrix: rotationAbout(frame.pivot, frame.axes[handle.axis], angle), text: `${((angle * 180) / Math.PI).toFixed(1)}°` };
    }
    if (handle.kind === 'free') {
      const mm = this.view.mmPerPixel(frame.pivot);
      const { right, up } = this.view.axes;
      const delta = add(scale(right, (p.x - this.at.x) * mm), scale(up, -(p.y - this.at.y) * mm));
      const length = Math.hypot(...delta);
      const moved = snap ? Math.round(length) : length;
      return { matrix: translation(scale(delta, length ? moved / length : 0)), text: `${moved.toFixed(1)} mm` };
    }
    const center = this.view.project(frame.pivot);
    const factor = handle.kind === 'scale'
      ? Math.max(0.05, this.along(p, handle.axis) / (Math.abs(this.offset) < 1e-6 ? 1e-6 : this.offset))
      : Math.max(0.05, Math.hypot(p.x - center.x, p.y - center.y) / Math.max(1, Math.hypot(this.at.x - center.x, this.at.y - center.y)));
    return { matrix: scaling(frame, handle.kind === 'scale' ? handle.axis : null, factor), text: `${Math.round(factor * 100)}%` };
  }
}

/** Scales about the pivot, along one axis or evenly. */
export function scaling(frame: Pick<GizmoFrame, 'pivot' | 'axes'>, axis: 0 | 1 | 2 | null, factor: number): Matrix4Elements {
  const m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const a = axis === null ? null : frame.axes[axis];
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) m[c * 4 + r] = a ? (r === c ? 1 : 0) + (factor - 1) * a[r] * a[c] : r === c ? factor : 0;
  return multiply(translation(frame.pivot), multiply(m, translation(scale(frame.pivot, -1))));
}

/** On slices only the in-plane part is offered: a handle to move and a ring to turn. */
export function sliceView(pane: SlicePane): GizmoView | null {
  const plane = pane.plane();
  if (!plane) return null;
  const { right, up, normal, mmPerPixel } = plane;
  return {
    axes: { right, up, forward: scale(normal, -1) },
    mmPerPixel: () => mmPerPixel,
    project: (p: Vec3) => ({ ...pane.toPane(p, plane), visible: true, depth: 0 }),
    rayAt: (x: number, y: number) => ({ origin: along(pane.toWorld(x, y, plane), normal, 1000), direction: scale(normal, -1) }),
  };
}
export const viewOf = (p: ToolPointer): GizmoView | null => (p.on === '3d' ? p.pane.projection() : sliceView(p.pane));

/** Axes that follow an object: its own columns, orthonormal. */
export function objectAxes(matrix: Matrix4Elements): Pick<GizmoFrame, 'axes' | 'names'> {
  const x = normalize([matrix[0], matrix[1], matrix[2]]);
  const z = normalize(perpendicular(x, [matrix[8], matrix[9], matrix[10]]));
  return { axes: [x, normalize(cross(z, x)), z], names: [['+X', '−X'], ['+Y', '−Y'], ['+Z', '−Z']] };
}
