/** Placing and adjusting straight or bent paths: approaches, depth electrodes and pedicle screws. */
import type { Implant, Trajectory, Vec3 } from '@/lib/api/types';
import { add, along, dist, dot, lerp, normalize, sub } from '@/lib/vec';
import { tissueOf } from '../state/anatomy';
import { findMesh, useCase } from '../state/case';
import { addTrajectory, findTrajectory, nextPathName, updateTrajectory } from '../state/objects';
import { newId } from '../state/plan-data';
import { options } from '../state/tool-options';
import { setView, view } from '../state/view';
import { drawDot, drawPlate, strokeLine } from '../views/pane';
import { redrawOverlays } from '../views/panes';
import { pointOf } from './basic';
import { registerTool, type Tool, type ToolPointer } from './types';

let entry: Vec3 | null = null;
let hover: Vec3 | null = null;
/** What keeps a dragged point at its depth: in 3D its distance from the camera, on a slice its offset from the point of the slice under the pointer */
let dragging: { id: string; index: number; key: string; depth: number; offset: Vec3 } | null = null;

const HINT = { trajectory: 'Click the entry point, then the target. Drag a point to adjust the path.', screw: 'Click the entry point on the bone, then a point along the pedicle.', electrode: 'Click the entry point, then the target of the electrode tip.' };

export function implantFor(tool: string): Implant | null {
  const { screw, electrode } = options();
  if (tool === 'screw') return { kind: 'screw', diameter_mm: screw.diameterMm, length_mm: screw.lengthMm, head_diameter_mm: 13, head_length_mm: 14 };
  if (tool === 'electrode') {
    return { kind: 'electrode', diameter_mm: electrode.diameterMm, contacts: electrode.contacts, contact_length_mm: electrode.contactMm, contact_spacing_mm: electrode.spacingMm, tip_length_mm: 1.5 };
  }
  return null;
}
/** A screw ends where its length ends, whatever was clicked. */
export function fitImplant(trajectory: Pick<Trajectory, 'points' | 'implant'>): Vec3[] {
  const { points, implant } = trajectory;
  if (implant?.kind !== 'screw' || points.length < 2) return points;
  return [points[0], along(points[0], normalize(sub(points[1], points[0])), implant.length_mm)];
}

/** The points of the selected trajectory in the pane under the pointer: how far each is from the pointer, in pixels, and from the slice or, in 3D, from the viewer. */
function handles(p: ToolPointer): { id: string; index: number; off: number; depth: number }[] {
  const trajectory = findTrajectory(view().selectedTrajectory);
  if (!trajectory?.visible) return [];
  const handle = (index: number, at: { x: number; y: number }, depth: number) => ({ id: trajectory.id, index, off: Math.hypot(at.x - p.x, at.y - p.y), depth });
  return trajectory.points.flatMap((point, index) => {
    if (p.on === 'slice') {
      const s = p.pane.toPane(point);
      return handle(index, s, Math.abs(s.depth));
    }
    const s = p.pane.projection().project(point);
    return s.visible ? handle(index, s, s.depth) : [];
  });
}
/** The point under the pointer. Where a view along the path shows several in one place it is the one in the slice, or next to it, and in 3D the one in front. */
function handleAt(p: ToolPointer) {
  const reached = handles(p).filter((h) => h.off < (p.touch ? 22 : 11));
  const nearest = Math.min(...reached.map((h) => h.off));
  return reached.filter((h) => h.off < nearest + 2).sort((a, b) => a.depth - b.depth)[0] ?? null;
}

/** In 3D the ray usually meets the skin first; for a target the tumor behind it is what is meant. */
function targetOf(p: ToolPointer): Vec3 | null {
  if (p.on === 'slice') return p.world;
  const hits = p.pane.pickAll(p.x, p.y);
  return (hits.find((h) => tissueOf(findMesh(h.id)?.structure ?? '') === 'tumor') ?? hits[0])?.point ?? null;
}

const draw = (ctx: CanvasRenderingContext2D, project: (p: Vec3) => { x: number; y: number }) => {
  if (!entry) return;
  const a = project(entry);
  drawDot(ctx, a.x, a.y, '#f2c14e', 5);
  if (!hover) return;
  const b = project(hover);
  strokeLine(ctx, [a, b], '#f2c14e', { dash: [5, 4] });
  drawPlate(ctx, `${dist(entry, hover).toFixed(1)} mm`, b.x + 34, b.y - 16, '#f2c14e', true);
};

for (const id of ['trajectory', 'screw', 'electrode'] as const) {
  registerTool({
    id,
    works: 'both',
    cursor: (p) => (handleAt(p) ? 'move' : 'crosshair'),
    activate: () => setView({ hint: HINT[id] }),
    deactivate() { entry = null; hover = null; dragging = null; },
    down(p) {
      if (useCase.getState().readOnly) return false;
      const handle = handleAt(p);
      if (handle && !entry) {
        const point = findTrajectory(handle.id)!.points[handle.index];
        const pane = p.on === '3d' ? p.pane.projection() : null;
        // A slice shows every point of the path where it projects, also one far in front of it or behind it. That is no reason to bring it into the slice.
        const offset: Vec3 = p.on === 'slice' ? sub(point, p.world) : [0, 0, 0];
        dragging = { id: handle.id, index: handle.index, key: newId(), depth: pane ? dot(sub(point, pane.rayAt(p.x, p.y).origin), pane.rayAt(p.x, p.y).direction) : 0, offset };
        return;
      }
      const at = entry ? targetOf(p) : pointOf(p);
      if (!at) return false;
      if (!entry) {
        entry = at;
        setView({ hint: id === 'screw' ? 'Now click a point along the pedicle, best on the axial slice.' : 'Now click the target.', cursor: at }); // the slices show what lies under the point
        redrawOverlays();
        return;
      }
      const implant = implantFor(id);
      const names = { trajectory: 'Trajectory', screw: 'Screw', electrode: 'Electrode' };
      const purpose = ({ trajectory: 'surgical', screw: 'screw', electrode: 'electrode' } as const)[id];
      if (dist(entry, at) < 2) return;
      addTrajectory({ points: fitImplant({ points: [entry, at], implant }), purpose, implant, name: nextPathName(names[id]) });
      entry = null;
      hover = null;
      setView({ hint: HINT[id], cursor: at });
    },
    move(p) {
      if (!dragging) return;
      const trajectory = findTrajectory(dragging.id);
      if (!trajectory) return;
      let at: Vec3 | null;
      if (p.on === 'slice') at = add(p.world, dragging.offset);
      else if (dragging.index === 0 && p.hit) at = p.hit.point;
      else {
        const ray = p.pane.projection().rayAt(p.x, p.y);
        at = along(ray.origin, ray.direction, dragging.depth);
      }
      movePoint(trajectory, dragging.index, at, dragging.key);
    },
    up() { dragging = null; },
    hover(p) {
      if (!entry) return;
      hover = targetOf(p);
      redrawOverlays();
    },
    key(event) {
      if (event.key !== 'Escape' || !entry) return false;
      entry = null;
      hover = null;
      setView({ hint: HINT[id] });
      redrawOverlays();
      return true;
    },
    drawSlice: (ctx, pane) => draw(ctx, (q) => pane.toPane(q)),
    drawScene: (ctx, pane) => {
      const projection = pane.projection();
      draw(ctx, (q) => projection.project(q));
    },
  } satisfies Tool);
}

/** Moves one point of a path. The movements of one `drag` are one step of the history. */
export function movePoint({ id, points, implant }: Trajectory, index: number, to: Vec3, drag?: string): void {
  const label = index === 0 ? 'Move entry' : index === points.length - 1 ? 'Move target' : 'Move bend';
  updateTrajectory(id, { points: fitImplant({ points: points.with(index, to), implant }) }, label, drag ?? false);
}
/** Adds a point in the longest stretch, which can then be dragged. */
export function addBend(trajectory: Trajectory): void {
  const { points } = trajectory;
  let at = 1;
  for (let i = 1; i < points.length; i++) if (dist(points[i], points[i - 1]) > dist(points[at], points[at - 1])) at = i;
  updateTrajectory(trajectory.id, { points: points.toSpliced(at, 0, lerp(points[at - 1], points[at], 0.5)) }, 'Add bend', false);
}
export const straighten = (trajectory: Trajectory): void => updateTrajectory(trajectory.id, { points: [trajectory.points[0], trajectory.points[trajectory.points.length - 1]] }, 'Straighten path', false);
