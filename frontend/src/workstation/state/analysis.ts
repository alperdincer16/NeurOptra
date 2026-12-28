/**
 * What a trajectory passes through and how close it comes to other structures. Computed in the
 * background on the exact surfaces of the step, and again when the path or the anatomy changes.
 */
import { create } from 'zustand';
import type { PlanStage, StageObject, Tractogram, Trajectory, Vec3 } from '@/lib/api/types';
import type { CorridorProfile } from '@/lib/geometry/analysis';
import type { MeshData } from '@/lib/geometry/mesh';
import { transformMesh } from '@/lib/geometry/mesh';
import type { ScrewFit } from '@/lib/surgery/screw';
import { along, angleAt, dist, dot, isIdentity, lerp, normalize, pathLength, sub, transformPoint } from '@/lib/vec';
import { corridorRadius } from '../engine/shapes';
import { session } from '../session';
import { isLoose, tissueOf } from './anatomy';
import { findMesh, useCase } from './case';
import { resetDistances } from './distances';
import { planData } from './plan';
import { placedMesh, reasonOf } from './surfaces';
import { tractLines, tractView, useTracts } from './tracts';

export interface Clearance {
  id: string;
  name: string;
  color: string;
  critical: boolean;
  kind: 'mesh' | 'tract';
  /** Between the path's center line and the structure, at the place of the smallest margin; 0 where the center line meets or enters it */
  distanceMm: number;
  /**
   * Smallest gap between the corridor or implant and the structure. Every point of the structure
   * is compared with the radius at its own depth along the path; negative = it cuts into the structure
   */
  marginMm: number;
  onPath: Vec3;
  onStructure: Vec3;
  /** Lengths of the center line inside the structure; empty for open surfaces and tracts */
  inside: { fromMm: number; toMm: number }[];
  /**
   * For tracts: fibers that pass through the corridor at the depth where they meet it, or within
   * half a millimeter of a bare line; of how many that were analyzed; and how many the file holds
   */
  crossing?: { count: number; total: number; inFile: number };
  /** The surface is not closed, so passing through cannot be determined */
  open: boolean;
}
/** A structure or tract that takes part in the analysis but could not be compared */
export interface Unchecked {
  id: string;
  name: string;
  critical: boolean;
  kind: 'mesh' | 'tract';
  /** Why, in words to show */
  reason: string;
  /** The version or tract that could not be loaded. Once it is in memory the analysis runs again. */
  missing: string | null;
}
export interface TrajectoryAnalysis {
  key: string;
  status: 'running' | 'ready' | 'error';
  error: string | null;
  lengthMm: number;
  /** Largest change of direction along the path in degrees; 0 for straight paths */
  bendDeg: number;
  /** Direction from entry to target against the anatomical planes, in degrees */
  angles: { sagittal: number; axial: number; coronal: number };
  /** What lies on the straight line in front of the entry point and would block view and instruments, from outside in */
  before: string[];
  structures: Clearance[];
  /** What the path was not compared with although it should have been */
  unchecked: Unchecked[];
  /** For screws: how far they stay in bone. Null without bone around them */
  screw: ScrewFit | null;
}

export const useAnalysis = create<{ results: Record<string, TrajectoryAnalysis> }>(() => ({ results: {} }));
export const resetAnalysis = (): void => {
  useAnalysis.setState({ results: {} }, true);
  resetDistances();
};

export const pathAngles = (points: Vec3[]): TrajectoryAnalysis['angles'] => {
  const d = normalize(sub(points[points.length - 1], points[0]));
  const toPlane = (axis: Vec3) => (Math.asin(Math.min(1, Math.abs(dot(d, axis)))) * 180) / Math.PI;
  return { sagittal: toPlane([1, 0, 0]), coronal: toPlane([0, 1, 0]), axial: toPlane([0, 0, 1]) };
};
const bend = (points: Vec3[]): number => Math.max(0, ...points.slice(1, -1).map((p, i) => 180 - angleAt(points[i], p, points[i + 2])));

/** Radius that must stay free around the path at a given depth. */
export function clearRadius(trajectory: Trajectory, at: number): number {
  return Math.max(corridorRadius(trajectory, at), trajectory.implant ? trajectory.implant.diameter_mm / 2 : 0);
}

/**
 * The path with the radius that must stay free at each of its points. In between the radius
 * changes evenly, as the corridor is drawn and removed; a point is added where an implant
 * becomes the wider of the two.
 */
export function corridorProfile(trajectory: Trajectory): CorridorProfile {
  const { points } = trajectory;
  const length = pathLength(points);
  const implant = trajectory.implant ? trajectory.implant.diameter_mm / 2 : 0;
  const path: Vec3[] = [];
  const radii: number[] = [];
  let at = 0;
  points.forEach((point, i) => {
    if (i > 0) {
      const step = dist(points[i - 1], point);
      const [from, to] = [corridorRadius(trajectory, at, length) - implant, corridorRadius(trajectory, at + step, length) - implant];
      if (from * to < 0) {
        path.push(lerp(points[i - 1], point, from / (from - to)));
        radii.push(implant);
      }
      at += step;
    }
    path.push(point);
    radii.push(Math.max(corridorRadius(trajectory, at, length), implant));
  });
  return { path, radii };
}

/**
 * The corridor or implant cuts into the structure, the center line meets it, or fibers pass
 * through the corridor. A bare line has no width, so its margin never falls below 0: there the
 * distance and the fibers tell.
 */
export const cutsInto = (c: Pick<Clearance, 'marginMm' | 'distanceMm' | 'inside' | 'crossing'>): boolean =>
  c.inside.length > 0 || c.marginMm < 0 || c.distanceMm === 0 || (c.crossing?.count ?? 0) > 0;

/** The center line of the path runs inside the structure or meets its surface. Fibers have no inside: for a tract the margin and the count tell. */
export const meetsLine = (c: Pick<Clearance, 'kind' | 'distanceMm' | 'inside'>): boolean => c.kind === 'mesh' && (c.inside.length > 0 || c.distanceMm === 0);

export interface PathSummary {
  /** Smallest margin to a structure marked as critical or to a tract; null when there is none to compare with */
  marginMm: number | null;
  /** The structure that margin belongs to */
  nearest: string | null;
  /** The center line passes through that structure or meets its surface: there is no margin to give */
  crosses: boolean;
  /** Critical structures and tracts the path or its corridor cuts into */
  conflicts: number;
  /** Critical structures and tracts that could not be compared */
  unchecked: number;
}
/** What paths are compared by. Null while a path is being analyzed or the analysis has failed: numbers of an earlier geometry are not put beside current ones. */
export function summarize(analysis: Pick<TrajectoryAnalysis, 'status' | 'structures' | 'unchecked'> | undefined): PathSummary | null {
  if (!analysis || analysis.status !== 'ready') return null;
  const critical = analysis.structures.filter((s) => s.critical);
  const worst = critical.reduce<Clearance | null>((least, s) => (!least || s.marginMm < least.marginMm ? s : least), null);
  return {
    marginMm: worst?.marginMm ?? null, nearest: worst?.name ?? null, crosses: worst ? meetsLine(worst) : false,
    conflicts: critical.filter(cutsInto).length, unchecked: analysis.unchecked.filter((u) => u.critical).length,
  };
}

/**
 * The tumor that "Target tumor center" means: of those the step shows the selected one, otherwise
 * the one whose middle lies nearest to the present target. Returns its middle where the step
 * shows it. `center` is the middle of each surface in its own coordinates.
 */
export function tumorTarget(tumors: { object: Pick<StageObject, 'mesh_id' | 'visible' | 'transform'>; center: Vec3 }[], selectedMesh: string | null, target: Vec3): Vec3 | null {
  const shown = tumors.filter((t) => t.object.visible).map((t) => ({ meshId: t.object.mesh_id, center: transformPoint(t.object.transform, t.center) }));
  const chosen = shown.find((t) => t.meshId === selectedMesh) ?? shown.reduce<(typeof shown)[number] | null>((nearest, t) => (!nearest || dist(t.center, target) < dist(nearest.center, target) ? t : nearest), null);
  return chosen?.center ?? null;
}

/** Far enough to leave the head or the back in every direction */
const OUTSIDE_MM = 250;
/** Closer than this the center line and a surface meet; the rest is rounding */
const MEETS_MM = 1e-6;

/**
 * What a path is compared with: the structures the step shows, and those marked as critical also
 * while they are hidden. Hidden parts of a structure that is shown as a whole would only repeat
 * its result. Whether a surface is in memory does not matter: the analysis loads what it needs.
 */
export function participants(stage: Pick<PlanStage, 'objects'>, critical: ReadonlySet<string>): StageObject[] {
  return stage.objects.filter((o) => (o.visible || critical.has(o.mesh_id)) && !isLoose(findMesh(o.mesh_id)?.structure ?? ''));
}

const analysisKey = (trajectory: Trajectory, objects: StageObject[], tracts: string[]): string =>
  JSON.stringify([trajectory.points, trajectory.corridor, trajectory.implant, objects.map((o) => [o.version_id, isIdentity(o.transform) ? 0 : o.transform]), tracts, planData().critical_mesh_ids]);

/** The surface of an object where the step shows it. It has to be in memory; the analyses use `placedMesh`, which loads it. */
export async function worldMesh(object: StageObject): Promise<MeshData> {
  const data = await session().meshes.data(object.version_id);
  return isIdentity(object.transform) ? data : transformMesh(data, object.transform);
}

/** Starts the analysis unless its result is current. `again` repeats it for what could not be loaded or compared before. */
export function analyzeTrajectory(trajectory: Trajectory, stage: PlanStage, again = false): void {
  if (trajectory.points.length < 2) return;
  const critical = new Set(planData().critical_mesh_ids);
  const objects = participants(stage, critical);
  const tracts = useCase.getState().tractograms.filter((t) => tractView(t.id).visible);
  const key = analysisKey(trajectory, objects, tracts.map((t) => t.id));
  const before = useAnalysis.getState().results[trajectory.id];
  // Something that could not be loaded has arrived since: the result is no longer all that can be said.
  const arrived = before?.unchecked.some((u) => u.missing !== null && (u.kind === 'tract' ? useTracts.getState().loaded[u.missing] : session().meshes.exact(u.missing)));
  if (before?.key === key && (before.status === 'running' || !(arrived || again))) return;
  const base: TrajectoryAnalysis = {
    key, status: 'running', error: null, lengthMm: pathLength(trajectory.points), bendDeg: bend(trajectory.points), angles: pathAngles(trajectory.points),
    before: before?.before ?? [], structures: before?.structures ?? [], unchecked: before?.unchecked ?? [], screw: before?.screw ?? null,
  };
  const put = (result: TrajectoryAnalysis) => useAnalysis.setState((s) => ({ results: { ...s.results, [trajectory.id]: result } }));
  put(base);
  const current = () => useAnalysis.getState().results[trajectory.id]?.key === key;
  void compute(trajectory, objects, tracts, critical, current).then(
    (found) => current() && put({ ...base, status: 'ready', ...found }),
    (error: unknown) => current() && put({ ...base, status: 'error', error: error instanceof Error ? error.message : 'The path could not be analyzed.' }),
  );
}

async function compute(trajectory: Trajectory, objects: StageObject[], tracts: Tractogram[], critical: Set<string>, current: () => boolean): Promise<Pick<TrajectoryAnalysis, 'before' | 'structures' | 'unchecked' | 'screw'>> {
  const { background } = session();
  const { points } = trajectory;
  const profile = corridorProfile(trajectory);
  const out: Clearance[] = [];
  const unchecked: Unchecked[] = [];
  const outwards = normalize(sub(points[0], points[1]));
  // Starts a little off the entry point, which usually lies on a surface itself.
  const ahead = [along(points[0], outwards, OUTSIDE_MM), along(points[0], outwards, 1.5)];
  const blocking: { name: string; atMm: number }[] = [];
  const bones: MeshData[] = [];
  const screw = trajectory.implant?.kind === 'screw' ? trajectory.implant : null;
  for (const object of objects) {
    // The path or the step has changed meanwhile: this result would be thrown away.
    if (!current()) break;
    const mesh = findMesh(object.mesh_id);
    if (!mesh) continue;
    const skipped = (reason: string, missing: string | null): void => void unchecked.push({ id: object.mesh_id, name: mesh.name, critical: critical.has(object.mesh_id), kind: 'mesh', reason, missing });
    let data: MeshData;
    try {
      data = await placedMesh(object);
    } catch (error) {
      skipped(reasonOf(error, 'The surface could not be loaded.'), object.version_id);
      continue;
    }
    // Nothing is left of it in this step.
    if (!data.indices.length) continue;
    try {
      const { near, closed, inside, ahead: outside } = await background.corridorAnalysis(profile, data, object.visible ? ahead : null);
      const stretch = outside.find((part) => part.toMm - part.fromMm > 0.3);
      if (screw && closed && tissueOf(mesh.structure) === 'bone' && near.marginMm < screw.diameter_mm / 2) bones.push(data);
      if (stretch) blocking.push({ name: mesh.name, atMm: stretch.fromMm });
      // Where the center line runs inside, the corridor is inside with all its width there. A radius that changes evenly is widest at an end of a stretch.
      const within = inside.length ? Math.max(...inside.flatMap((part) => [clearRadius(trajectory, part.fromMm), clearRadius(trajectory, part.toMm)])) : 0;
      out.push({
        // An open surface cannot say what lies inside it, but a center line that meets it touches or crosses it.
        id: object.mesh_id, name: mesh.name, color: object.color, critical: critical.has(object.mesh_id), kind: 'mesh', distanceMm: inside.length || near.distanceMm < MEETS_MM ? 0 : near.distanceMm,
        marginMm: inside.length ? Math.min(near.marginMm, -within) : near.marginMm,
        onPath: near.pointA, onStructure: near.pointB, inside, open: !closed,
      });
    } catch (error) {
      skipped(reasonOf(error, 'The surface could not be compared.'), null);
    }
  }
  for (const tract of tracts) {
    if (!current()) break;
    const skipped = (reason: string, missing: string | null): void => void unchecked.push({ id: tract.id, name: tract.name, critical: true, kind: 'tract', reason, missing });
    let lines: Awaited<ReturnType<typeof tractLines>>;
    try {
      lines = await tractLines(tract);
    } catch (error) {
      skipped(reasonOf(error, 'The tract could not be loaded.'), tract.id);
      continue;
    }
    try {
      const near = await background.corridorFibers(profile, lines.points, lines.offsets);
      if (!near) continue;
      out.push({
        id: tract.id, name: tract.name, color: tract.color, critical: true, kind: 'tract', distanceMm: near.distanceMm, marginMm: near.marginMm,
        onPath: near.pointA, onStructure: near.pointB, inside: [], crossing: { count: near.crossing, total: near.total, inFile: Math.max(near.total, tract.streamline_count) }, open: true,
      });
    } catch (error) {
      skipped(reasonOf(error, 'The tract could not be compared.'), null);
    }
  }
  // In the order the path meets them, then by distance.
  const first = (c: Clearance) => c.inside[0]?.fromMm ?? Infinity;
  return {
    before: blocking.sort((a, b) => a.atMm - b.atMm).map((b) => b.name),
    structures: out.sort((a, b) => first(a) - first(b) || a.marginMm - b.marginMm),
    unchecked,
    screw: screw && bones.length && current() ? await background.screwFit(bones, points[0], points[points.length - 1], screw.diameter_mm / 2) : null,
  };
}
