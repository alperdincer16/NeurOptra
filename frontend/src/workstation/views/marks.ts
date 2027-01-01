/** Measurements, annotations, trajectories and tracts, drawn over slices and in 3D. */
import * as THREE from 'three';
import type { Annotation, CameraState, Measurement, PlanStage, Trajectory, Vec3 } from '@/lib/api/types';
import { formatMeasure } from '@/lib/format';
import { nearestOnPath } from '@/lib/surgery/corridor';
import { along, centroid, dist, dot, lerp } from '@/lib/vec';
import type { ViewProjection } from '../engine/camera';
import { clipObject, solidMaterial } from '../engine/scene-renderer';
import { corridorMesh, corridorRadius, implantParts, shadedGeometry, smallContour, sphereMesh, sweep } from '../engine/shapes';
import type { SlicePlane } from '../engine/slice-renderer';
import type { MeshData } from '@/lib/geometry/mesh';
import { withCorridor } from '../state/access';
import { meetsLine, openSurface, type Clearance } from '../state/analysis';
import { useCase } from '../state/case';
import { currentAnalysis } from '../state/current-analysis';
import { placeInDoubt } from '../state/distances';
import { changedSince, isEstimated, keptLabel } from '../state/kept';
import { marginTone } from '../state/margins';
import { currentStage } from '../state/plan';
import { markedAcPc } from '../state/stereotaxy';
import { tractObject, tractPoints, tractView, useTracts } from '../state/tracts';
import { PLANE_COLORS, view } from '../state/view';
import { nameLabels } from './names';
import { drawDot, drawLabels, drawText, type Label, SANS, strokeLine } from './pane';
import type { ScenePane } from './scene-pane';
import type { SlicePane } from './slice-pane';

export const MEASURE_COLOR = '#f2d06b';
const ACPC_COLOR = '#7fd4ff';
const SIMULATED_COLOR = '#c9a6ff';
const markColor = (m: Measurement): string => (m.basis === 'simulated' ? SIMULATED_COLOR : MEASURE_COLOR);
/** A mark belongs to a slice when it lies within this distance of it. */
const NEAR_MM = 1.6;

// --------------------------------------------------------------- 3D objects

interface TrajectoryParts {
  solids: THREE.Object3D[];
  glass: THREE.Object3D[];
  corridor: MeshData | null;
  implant: { mesh: MeshData; color: string }[];
  /** Among the solids: the line of the path and the balls at its ends */
  line: THREE.Object3D | null;
  ends: { at: Vec3; ball: THREE.Object3D }[];
}
const built = new WeakMap<Trajectory, TrajectoryParts>();

/** Trajectories never change in place, so their parts are built once and dropped with them. */
export function trajectoryParts(trajectory: Trajectory): TrajectoryParts {
  let parts = built.get(trajectory);
  if (parts) return parts;
  const { points, color } = trajectory;
  const corridor = corridorMesh(trajectory);
  const implant = trajectory.implant ? implantParts(points, trajectory.implant) : [];
  const solids: THREE.Object3D[] = implant.map((part) => new THREE.Mesh(shadedGeometry(part.mesh), solidMaterial(part.color)));
  const line = !implant.length && points.length > 1 ? new THREE.Mesh(shadedGeometry(sweep(points, points.map(() => 0.55), 12)), solidMaterial(color)) : null;
  const ends = points.length ? [
    { at: points[0], ball: new THREE.Mesh(shadedGeometry(sphereMesh(points[0], 1.5)), solidMaterial(color)) },
    { at: points[points.length - 1], ball: new THREE.Mesh(shadedGeometry(sphereMesh(points[points.length - 1], 1.1)), solidMaterial('#ffffff')) },
  ] : [];
  solids.push(...(line ? [line] : []), ...ends.map((end) => end.ball));
  const glass = corridor ? [new THREE.Mesh(shadedGeometry(corridor), solidMaterial(color, { opacity: 0.32 }))] : [];
  parts = { solids, glass, corridor, implant, line, ends };
  built.set(trajectory, parts);
  return parts;
}

/** Closer to the line of a path, or to a ball at its end, an eye would see little else. In mm */
const LINE_IN_FACE = 3;
const BALL_IN_FACE = 8;
/**
 * What of a path is drawn for an eye that may stand on it, as the tip of an endoscope does. There the inside of the line
 * would fill the picture and the wall of the corridor would lie over the anatomy like a veil. They only mark the path;
 * an implant is drawn in any case, for it would be there.
 */
function partsSeenFrom(trajectory: Trajectory, camera: CameraState | null): Pick<TrajectoryParts, 'solids' | 'glass'> {
  const { solids, glass, line, ends } = trajectoryParts(trajectory);
  const { points } = trajectory;
  if (!camera || camera.orthographic || points.length < 2) return { solids, glass };
  const near = nearestOnPath(points, camera.position);
  const wall = corridorRadius(trajectory, near.along);
  const hidden = new Set([...(near.distance < LINE_IN_FACE ? [line] : []), ...ends.filter((end) => dist(end.at, camera.position) < BALL_IN_FACE).map((end) => end.ball)]);
  return { solids: hidden.size ? solids.filter((part) => !hidden.has(part)) : solids, glass: near.distance < wall ? [] : glass };
}

/** 3D objects of a step besides its anatomy, for an eye in the place of the camera. */
export function decorations(stage: PlanStage, camera: CameraState | null, tracts: boolean): { solids: THREE.Object3D[]; glass: THREE.Object3D[] } {
  const solids: THREE.Object3D[] = [];
  const glass: THREE.Object3D[] = [];
  for (const trajectory of stage.trajectories) {
    if (!trajectory.visible) continue;
    const parts = partsSeenFrom(trajectory, camera);
    solids.push(...parts.solids);
    glass.push(...parts.glass);
  }
  for (const tract of tracts ? useCase.getState().tractograms : []) {
    if (!tractView(tract.id).visible) continue;
    const object = tractObject(tract);
    if (!object) continue;
    // Planes that cut everything cut the fibers too; those meant for single structures do not.
    clipObject(object, stage.clips.filter((clip) => clip.enabled && !clip.scope));
    (tractView(tract.id).xray ? glass : solids).push(object);
  }
  return { solids, glass };
}

// ------------------------------------------------------------------- slices

export function drawSliceMarks(ctx: CanvasRenderingContext2D, pane: SlicePane, plane: SlicePlane): void {
  const stage = currentStage();
  const at = (p: Vec3) => pane.toPane(p, plane);
  drawTracts(ctx, pane, plane);
  for (const trajectory of stage.trajectories) if (trajectory.visible) drawTrajectory(ctx, pane, plane, trajectory);

  drawAcPc(ctx, pane, plane);

  const labels: Label[] = [];
  for (const measurement of stage.measurements) {
    if (!measurement.points.length) continue;
    drawPolyline(ctx, pane, plane, measurement.points, markColor(measurement), measurement.type === 'surface_area' || measurement.type === 'image_area', measurement.id === view().selectedMeasurement);
    const anchor = labelAnchor(measurement);
    const p = at(anchor);
    if (Math.abs(p.depth) < NEAR_MM * 2) labels.push(measureLabel(measurement, p, stage));
  }
  for (const note of stage.annotations) {
    const p = at(note.point);
    if (Math.abs(p.depth) < NEAR_MM * 2) labels.push(noteLabel(ctx, note, p));
  }
  drawLabels(ctx, labels, pane.width, pane.height);
}

/** The commissures and the line between them, for checking where they were set. */
function drawAcPc(ctx: CanvasRenderingContext2D, pane: SlicePane, plane: SlicePlane): void {
  const { ac, pc, midline } = markedAcPc();
  if (ac && pc) drawPolyline(ctx, pane, plane, [ac, pc], ACPC_COLOR, false);
  for (const [name, point] of [['AC', ac], ['PC', pc], ['Midline', midline]] as const) {
    if (!point) continue;
    const p = pane.toPane(point, plane);
    if (Math.abs(p.depth) > NEAR_MM) continue;
    drawDot(ctx, p.x, p.y, ACPC_COLOR, 3);
    drawText(ctx, name, p.x + 7, p.y - 6, { font: `600 11px ${SANS}`, color: ACPC_COLOR });
  }
}

type Spot = { x: number; y: number };
const measureLabel = (m: Measurement, at: Spot, step: PlanStage): Label => ({ text: `${m.label ? `${m.label}: ` : ''}${formatMeasure(m.value, m.unit)}${doubt(m, step)}`, color: markColor(m), strong: m.id === view().selectedMeasurement, x: at.x, y: at.y - 14, at });
/** A picture has no panel beside it that says that the step shows something else by now than what was measured. */
function doubt(m: Measurement, step: PlanStage): string {
  const since = changedSince(m, step);
  return !since ? '' : since.how === 'moved?' ? ' (may be out of date)' : ' (out of date)';
}

function labelAnchor(m: Measurement): Vec3 {
  if (m.type === 'angle') return m.points[1];
  if (m.type === 'path') return m.points[Math.floor(m.points.length / 2)];
  return centroid(m.points);
}

/** Solid where the line lies in the slice, nothing elsewhere; dots mark points and crossings. */
function drawPolyline(ctx: CanvasRenderingContext2D, pane: SlicePane, plane: SlicePlane, points: Vec3[], color: string, closed: boolean, strong = false): void {
  const list = points.map((p) => ({ p, s: pane.toPane(p, plane) }));
  const segments = closed && list.length > 2 ? [...list, list[0]] : list;
  for (let i = 1; i < segments.length; i++) {
    const a = segments[i - 1];
    const b = segments[i];
    const span = b.s.depth - a.s.depth;
    // Part of the segment whose depth lies within ±NEAR_MM.
    let t0 = 0;
    let t1 = 1;
    if (Math.abs(span) < 1e-9) {
      if (Math.abs(a.s.depth) > NEAR_MM) continue;
    } else {
      const u = (-NEAR_MM - a.s.depth) / span;
      const v = (NEAR_MM - a.s.depth) / span;
      t0 = Math.max(0, Math.min(u, v));
      t1 = Math.min(1, Math.max(u, v));
      if (t0 >= t1) continue;
    }
    const mix = (t: number) => ({ x: a.s.x + (b.s.x - a.s.x) * t, y: a.s.y + (b.s.y - a.s.y) * t });
    strokeLine(ctx, [mix(t0), mix(t1)], color, { width: strong ? 2.4 : 1.6 });
    if (t0 > 0 && t1 < 1) drawDot(ctx, mix((t0 + t1) / 2).x, mix((t0 + t1) / 2).y, color, 3);
  }
  // Freehand outlines have many points; marking each would hide the line.
  if (points.length <= 12) for (const { s } of list) if (Math.abs(s.depth) <= NEAR_MM) drawDot(ctx, s.x, s.y, color, 3);
}

function drawTrajectory(ctx: CanvasRenderingContext2D, pane: SlicePane, plane: SlicePlane, trajectory: Trajectory): void {
  const selected = trajectory.id === view().selectedTrajectory;
  const { points, color } = trajectory;
  const projected = points.map((p) => pane.toPane(p, plane));
  // The whole path, projected: dashed because it does not lie in this slice.
  ctx.globalAlpha = selected ? 0.75 : 0.4;
  strokeLine(ctx, projected, color, { width: 1.2, dash: [5, 5] });
  ctx.globalAlpha = 1;
  drawPolyline(ctx, pane, plane, points, color, false, selected);
  const { corridor, implant } = trajectoryParts(trajectory);
  const offset = dot(plane.center, plane.normal);
  for (const mesh of [corridor, ...implant.map((part) => part.mesh)]) {
    if (!mesh) continue;
    ctx.beginPath();
    for (const [a, b] of smallContour(mesh, plane.normal, offset)) {
      const p = pane.toPane(a, plane);
      const q = pane.toPane(b, plane);
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(q.x, q.y);
    }
    ctx.lineWidth = selected ? 2 : 1.4;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  if (selected && projected.length > 1) {
    const end = projected[projected.length - 1];
    drawDot(ctx, projected[0].x, projected[0].y, color, 5, Math.abs(projected[0].depth) < NEAR_MM);
    drawDot(ctx, end.x, end.y, '#ffffff', 5, Math.abs(end.depth) < NEAR_MM);
    const name = (text: string, at: Spot, side: 'left' | 'right') => drawText(ctx, text, at.x + (side === 'left' ? -9 : 9), at.y + 4, { font: `500 11px ${SANS}`, color, align: side === 'left' ? 'right' : 'left' });
    const [entry, target] = sidesOfNames(projected, pane.width);
    name('Entry', projected[0], entry);
    name('Target', end, target);
  }
}

/** The names of entry and target stand where the path does not go on, each on its own side: together they would be unreadable where the path comes toward the viewer. */
export function sidesOfNames(path: Spot[], width: number): ['left' | 'right', 'left' | 'right'] {
  const [entry, target] = [path[0], path[path.length - 1]];
  const LONGEST = 50;
  const side = (at: Spot, left: boolean) => ((left ? at.x > LONGEST : at.x > width - LONGEST) ? 'left' : 'right');
  return [side(entry, path[1].x >= entry.x), side(target, path[path.length - 2].x > target.x)];
}

function drawTracts(ctx: CanvasRenderingContext2D, pane: SlicePane, plane: SlicePlane): void {
  const offset = dot(plane.center, plane.normal);
  for (const tract of useCase.getState().tractograms) {
    const lines = useTracts.getState().loaded[tract.id];
    const { visible } = tractView(tract.id);
    if (!visible || !lines) continue;
    ctx.fillStyle = tract.color;
    ctx.globalAlpha = 0.8;
    for (const i of tractPoints(tract.id, plane.normal, offset, 0.7)) {
      const p = pane.toPane([lines.points[i], lines.points[i + 1], lines.points[i + 2]], plane);
      ctx.fillRect(p.x - 0.9, p.y - 0.9, 1.8, 1.8);
    }
    ctx.globalAlpha = 1;
  }
}

// ----------------------------------------------------------------------- 3D

export function drawSceneMarks(ctx: CanvasRenderingContext2D, pane: ScenePane, projection: ViewProjection): void {
  const state = view();
  const { stage } = pane;
  const at = (p: Vec3) => projection.project(p);
  const labels: Label[] = [];

  for (const measurement of stage.measurements) {
    if (!measurement.points.length) continue;
    const color = markColor(measurement);
    const points = measurement.points.map(at);
    if (points.some((p) => !p.visible)) continue;
    const closed = measurement.type === 'surface_area' || measurement.type === 'image_area';
    strokeLine(ctx, points, color, { closed, width: measurement.id === state.selectedMeasurement ? 2.4 : 1.6 });
    if (points.length <= 12) for (const p of points) drawDot(ctx, p.x, p.y, color, 3);
    if (state.labels) {
      const p = at(labelAnchor(measurement));
      labels.push(measureLabel(measurement, p, stage));
    }
  }
  if (state.labels) {
    for (const note of stage.annotations) {
      const p = at(note.point);
      if (p.visible) labels.push(noteLabel(ctx, note, p));
    }
    for (const trajectory of stage.trajectories) {
      if (!trajectory.visible || trajectory.points.length < 2) continue;
      const p = at(trajectory.points[0]);
      if (p.visible) labels.push({ text: trajectory.preferred ? `${trajectory.name} · preferred` : trajectory.name, x: p.x, y: p.y - 16, color: trajectory.color, strong: trajectory.id === state.selectedTrajectory, at: p });
    }
  }
  labels.push(...drawClearances(ctx, projection, pane, pane.width < 700 ? 2 : 4));
  if (state.labels && pane.names) labels.push(...nameLabels(ctx, pane, projection));
  if (state.crosshair && !pane.source) drawCursor(ctx, projection, state.cursor);
  drawLabels(ctx, labels, pane.width, pane.height);
}

/** Shortest distances from the selected path to the critical structures close to it, or to the closest one. */
const NEARBY_MM = 15;
/** The tones of the panel of the path */
const TONE_COLORS = { danger: '#f0847c', warn: '#e5ab4f', ok: '#8fd694' };
function drawClearances(ctx: CanvasRenderingContext2D, projection: ViewProjection, { stage, source }: ScenePane, most: number): Label[] {
  const { selectedTrajectory, tool } = view();
  // Another step may not have the path at all.
  const trajectory = stage.trajectories.find((t) => t.id === selectedTrajectory && t.visible);
  // A corridor that is still being sized is seen in the pane of the active step only. A picture of the step has the path without it.
  const analysis = trajectory && currentAnalysis(source ? trajectory : withCorridor(trajectory, tool), stage);
  if (!analysis) return [];
  const labels: Label[] = [];
  const critical = analysis.structures.filter((s) => s.critical).sort((a, b) => a.marginMm - b.marginMm);
  for (const c of critical.filter((s, i) => i === 0 || s.marginMm < NEARBY_MM).slice(0, most)) {
    // As long as the margin: from the wall of the corridor or implant, or from the path when it has no width.
    // Where the path meets the surface at a point, rounding can leave a margin above 0 beside a distance of 0.
    const a = projection.project(c.marginMm > 0 && c.distanceMm > 0 ? lerp(c.onStructure, c.onPath, c.marginMm / c.distanceMm) : c.onPath);
    const b = projection.project(c.onStructure);
    if (!a.visible || !b.visible) continue;
    const color = TONE_COLORS[marginTone(c)];
    strokeLine(ctx, [a, b], color, { width: 1.4, dash: [3, 4] });
    const middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (view().labels) labels.push({ text: clearanceText(c, trajectory), ...middle, color, at: middle });
  }
  return labels;
}
/** The margin with what the panel of the path says of it. A picture has no panel beside it, so what limits the figure follows as in a margin that is kept. */
const clearanceText = (c: Clearance, path: Pick<Trajectory, 'implant'>): string => keptLabel(marginText(c, path), { estimated: isEstimated(c.id), open: openSurface(c), place: placeInDoubt(c.id), fibers: c.crossing });
/** Where the margin of a screw is not how deep it reaches */
const CUTS: Record<NonNullable<Clearance['cut']>, string> = { through: 'passes through', tip: 'the tip reaches into', unknown: 'reaches into' };
/**
 * The figure of the panel, in words where the path meets the structure. A long name is shortened, never the figure.
 * A margin below 0 says how far the structure reaches in behind the wall of a corridor or an electrode, which is not how
 * deep that cuts: a thin vessel in the middle of a corridor lies far behind its wall. Of a screw the depth is known.
 */
function marginText(c: Clearance, { implant }: Pick<Trajectory, 'implant'>): string {
  const name = shortened(c.name);
  if (meetsLine(c)) return `${CUTS.through} ${name}`;
  if (c.marginMm >= 0) return `${name} ${formatMeasure(c.marginMm, 'mm')}`;
  if (c.marginMm > -0.05) return `touches ${name}`;
  if (c.cut) return `${CUTS[c.cut]} ${name}`;
  const depth = formatMeasure(-c.marginMm, 'mm');
  return implant?.kind === 'screw' ? `cuts ${depth} into ${name}` : `${name} ${depth} inside the ${implant?.kind ?? 'corridor'}`;
}
/** Room for the text of a label in a picture */
const shortened = (text: string): string => (text.length > 60 ? `${text.slice(0, 58)}…` : text);

function drawCursor(ctx: CanvasRenderingContext2D, projection: ViewProjection, cursor: Vec3): void {
  const c = projection.project(cursor);
  if (!c.visible) return;
  const reach = projection.mmPerPixel(cursor) * 13;
  for (const [axis, color] of [[[1, 0, 0], PLANE_COLORS.sagittal], [[0, 1, 0], PLANE_COLORS.coronal], [[0, 0, 1], PLANE_COLORS.axial]] as [Vec3, string][]) {
    strokeLine(ctx, [projection.project(along(cursor, axis, -reach)), projection.project(along(cursor, axis, reach))], color, { width: 1.2 });
  }
}

function noteLabel(ctx: CanvasRenderingContext2D, note: Annotation, at: Spot): Label {
  drawDot(ctx, at.x, at.y, note.color, 3);
  const text = shortened(note.text);
  ctx.font = `500 11px ${SANS}`;
  return { text, x: at.x + 16 + ctx.measureText(text).width / 2, y: at.y - 26, color: note.color, at, lead: true };
}
