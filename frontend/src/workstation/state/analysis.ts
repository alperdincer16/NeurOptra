/**
 * What a trajectory passes through and how close it comes to other structures. Computed in the
 * background on the exact surfaces of the step, and again when the path or the anatomy changes.
 */
import { create } from 'zustand';
import type { PlanStage, StageObject, Tractogram, Trajectory, Vec3 } from '@/lib/api/types';
import type { CorridorClearance, CorridorProfile } from '@/lib/geometry/analysis';
import type { ClosestPair, ToolSolid } from '@/lib/geometry/contract';
import type { MeshData } from '@/lib/geometry/mesh';
import { transformMesh } from '@/lib/geometry/mesh';
import { buildToolMesh } from '@/lib/geometry/tools';
import { corridorShape, corridorSolids, distinctPoints, SHORTEST_MM, type Corridor } from '@/lib/surgery/corridor';
import type { ScrewFit } from '@/lib/surgery/screw';
import { along, angleAt, dist, dot, isIdentity, lerp, normalize, pathLength, sub, transformPoint } from '@/lib/vec';
import { corridorRadius, joinMeshes } from '../engine/shapes';
import { session } from '../session';
import { isLoose, tissueOf } from './anatomy';
import { findMesh, useCase } from './case';
import { placeInDoubt, resetDistances } from './distances';
import { planData } from './plan';
import { placedMesh, reasonOf } from './surfaces';
import { tractLines, useTracts } from './tracts';

export interface Clearance {
  id: string;
  name: string;
  color: string;
  critical: boolean;
  kind: 'mesh' | 'tract';
  /**
   * Between the center line and the structure, at the place of the smallest margin; 0 where the line
   * meets or enters it, also in front of the entry as far as a corridor starts there. The same as
   * the margin where that was taken from the end of a corridor or screw
   */
  distanceMm: number;
  /**
   * Smallest gap between the corridor or implant and the structure. Every point of the structure is
   * compared with the wall of the corridor at its own depth, at a right angle to it, and with the
   * flat ends of the corridor beyond them; negative = the corridor cuts into the structure
   */
  marginMm: number;
  /** Where the distance was measured from */
  onPath: Vec3;
  onStructure: Vec3;
  /**
   * For a screw that cuts into a closed structure with its axis outside, where the margin is not how
   * deep it reaches: it takes up the whole thickness, only its tip reaches in, or neither can be told
   */
  cut?: 'through' | 'tip' | 'unknown';
  /** Lengths of the center line inside the structure, by the depth from the entry; empty for open surfaces and tracts */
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
  before: { id: string; name: string }[];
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
/** The name that a structure or a tract has now, or the one it had while it was there */
export const presentName = (id: string, before: string): string => findMesh(id)?.name ?? useCase.getState().tractograms.find((tract) => tract.id === id)?.name ?? before;
/** The same result with the names that its structures and tracts have now. Giving one another name changes nothing about the geometry, so nothing is computed again for it. */
export function withPresentNames(analysis: TrajectoryAnalysis): TrajectoryAnalysis {
  const named = <T extends { id: string; name: string }>(items: T[]): T[] => items.map((item) => ({ ...item, name: presentName(item.id, item.name) }));
  return { ...analysis, before: named(analysis.before), structures: named(analysis.structures), unchecked: named(analysis.unchecked) };
}

export const pathAngles = (points: Vec3[]): TrajectoryAnalysis['angles'] => {
  const d = normalize(sub(points[points.length - 1], points[0]));
  const toPlane = (axis: Vec3) => (Math.asin(Math.min(1, Math.abs(dot(d, axis)))) * 180) / Math.PI;
  return { sagittal: toPlane([1, 0, 0]), coronal: toPlane([0, 1, 0]), axial: toPlane([0, 0, 1]) };
};
/** Largest change of direction along a path in degrees */
export const sharpestBend = (points: Vec3[]): number => {
  const path = distinctPoints(points);
  return Math.max(0, ...path.slice(1, -1).map((p, i) => 180 - angleAt(path[i], p, path[i + 2])));
};

/** Radius that must stay free around the path at a given depth. */
export function clearRadius(trajectory: Trajectory, at: number): number {
  return Math.max(corridorRadius(trajectory, at), trajectory.implant ? trajectory.implant.diameter_mm / 2 : 0);
}

type Room = Pick<Trajectory, 'points' | 'corridor' | 'implant'>;
const corridorOf = ({ points, corridor }: Pick<Room, 'points' | 'corridor'>): Corridor =>
  ({ path: points, entryRadiusMm: corridor.entry_radius_mm, targetRadiusMm: corridor.shape === 'cone' ? corridor.target_radius_mm : corridor.entry_radius_mm });

/**
 * The room that must stay free along a path, with the radius at each point: its corridor in the
 * shape in which it is opened, or its implant where that is the wider of the two; a point is added
 * where it becomes so. A corridor starts in front of the entry, `leadMm` before it: what lies
 * there beside an oblique path is cut as well.
 */
export function corridorProfile({ points, corridor, implant }: Room): CorridorProfile & { leadMm: number } {
  const least = implant ? implant.diameter_mm / 2 : 0;
  if (corridor.shape === 'none') return { path: points, radii: points.map(() => least), leadMm: 0 };
  const shape = corridorShape(corridorOf({ points, corridor }));
  const path: Vec3[] = [];
  const radii: number[] = [];
  shape.path.forEach((point, i) => {
    const [from, to] = [shape.radii[i - 1] - least, shape.radii[i] - least];
    if (i && from * to < 0) {
      path.push(lerp(shape.path[i - 1], point, from / (from - to)));
      radii.push(least);
    }
    path.push(point);
    radii.push(Math.max(shape.radii[i], least));
  });
  return { path, radii, leadMm: shape.leadMm };
}

/**
 * The same room as closed surfaces, for what lies beyond its ends. Compared along its profile it
 * counts as rounded there, but a corridor is opened with flat ends, and no part of a screw lies
 * beyond its tip. At its entry a screw stays rounded, because its head stands there. Null where
 * the rounded ends hold: for a bare line, an electrode, whose tip is round, and an implant that was
 * given a corridor as well.
 */
export function flatRoom({ points, corridor, implant }: Room): MeshData | null {
  if (pathLength(points) < SHORTEST_MM) return null;
  let solids: ToolSolid[] = [];
  if (corridor.shape !== 'none' && !implant) solids = corridorSolids(corridorOf({ points, corridor }));
  if (corridor.shape === 'none' && implant?.kind === 'screw') {
    const radius = implant.diameter_mm / 2;
    solids = [{ kind: 'frustum', a: points[0], b: points[points.length - 1], radiusA: radius, radiusB: radius }, { kind: 'capsule', a: points[0], b: points[0], radius }];
  }
  return solids.length ? joinMeshes(solids.map((solid) => buildToolMesh(solid))) : null;
}

/** The end of the path beyond which the closest place lies, if it lies beyond one */
function endAt({ path }: CorridorProfile, { pointA, pointB }: ClosestPair): 'entry' | 'tip' | null {
  const beyond = (end: Vec3, next: Vec3) => dist(pointA, end) < MEETS_MM && dot(sub(pointB, end), normalize(sub(end, next))) > MEETS_MM;
  if (beyond(path[path.length - 1], path[path.length - 2])) return 'tip';
  return beyond(path[0], path[1]) ? 'entry' : null;
}

/** Whether the margin beside the shaft of a screw is how deep it reaches into a closed structure, or why it is not. */
async function cutBeside({ pointA, pointB, radiusMm, marginMm }: CorridorClearance, mesh: MeshData): Promise<Clearance['cut']> {
  // From the place of the structure nearest to the axis to the wall of the shaft behind it
  const wall = along(pointA, normalize(sub(pointB, pointA)), radiusMm);
  const [first] = (await session().background.corridorAnalysis({ path: [pointB, wall], radii: [0, 0] }, mesh, null)).inside;
  if (!first || first.fromMm > SMALL_MM) return 'unknown';
  return first.toMm < -marginMm - SMALL_MM ? 'through' : undefined;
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

/** An open surface has no inside: nobody can tell whether the path runs through what it encloses. Fibers have no inside either, but they are counted. */
export const openSurface = (c: Pick<Clearance, 'kind' | 'open'>): boolean => c.kind === 'mesh' && c.open;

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
  /** Critical structures with an open surface: the path may run inside them, whatever the margin says */
  open: string[];
  /** Critical structures and tracts that may not be in the right place, if there are any */
  misplaced?: string[];
}
/** What paths are compared by. Null while a path is being analyzed or the analysis has failed: numbers of an earlier geometry are not put beside current ones. */
export function summarize(analysis: Pick<TrajectoryAnalysis, 'status' | 'structures' | 'unchecked'> | undefined): PathSummary | null {
  if (!analysis || analysis.status !== 'ready') return null;
  const critical = analysis.structures.filter((s) => s.critical);
  const worst = critical.reduce<Clearance | null>((least, s) => (!least || s.marginMm < least.marginMm ? s : least), null);
  const misplaced = critical.filter((s) => placeInDoubt(s.id)).map((s) => s.name);
  return {
    marginMm: worst?.marginMm ?? null, nearest: worst?.name ?? null, crosses: worst ? meetsLine(worst) : false,
    conflicts: critical.filter(cutsInto).length, unchecked: analysis.unchecked.filter((u) => u.critical).length,
    open: critical.filter(openSurface).map((s) => s.name), misplaced: misplaced.length ? misplaced : undefined,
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
/** The same for the depth at which the path enters or leaves a surface: coordinates have the precision of 32-bit numbers */
const DEPTH_MM = 1e-3;
/** Reads as 0.0 */
const SMALL_MM = 0.05;

/**
 * What a path is compared with: the structures the step shows, and those marked as critical also
 * while they are hidden, as all fiber tracts are. Hidden parts of a structure that is shown as a
 * whole would only repeat its result. Whether a surface is in memory does not matter: the
 * analysis loads what it needs.
 */
export function participants(stage: Pick<PlanStage, 'objects'>, critical: ReadonlySet<string>): StageObject[] {
  return stage.objects.filter((o) => (o.visible || critical.has(o.mesh_id)) && !isLoose(findMesh(o.mesh_id)?.structure ?? ''));
}

/**
 * The structures whose distance matters for every path in this part of the body and of which a step
 * has no surface: no row of the analysis and no conflict would tell of them.
 */
export function notInModel({ objects }: Pick<PlanStage, 'objects'>): string[] {
  const { structures, tractograms, case: record } = useCase.getState();
  const region = record?.region?.startsWith('spine') ? 'spinal' : 'cranial';
  const present = new Set(objects.map((o) => findMesh(o.mesh_id)?.structure));
  if (tractograms.length) present.add('white_matter_tracts');
  return structures.filter((s) => s.critical && s.region === region && !present.has(s.key)).map((s) => s.label.toLowerCase());
}

/**
 * All that the result for a path depends on. Whether a structure that takes part is shown belongs
 * to it: only what is shown blocks the way to the entry.
 */
export function analysisKey(trajectory: Trajectory, stage: Pick<PlanStage, 'objects'>): string {
  const critical = planData().critical_mesh_ids;
  const objects = participants(stage, new Set(critical)).map((o) => [o.version_id, isIdentity(o.transform) ? 0 : o.transform, o.visible]);
  return JSON.stringify([trajectory.points, trajectory.corridor, trajectory.implant, objects, useCase.getState().tractograms.map((t) => t.id), critical]);
}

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
  const { tractograms } = useCase.getState();
  const key = analysisKey(trajectory, stage);
  const before = useAnalysis.getState().results[trajectory.id];
  // Something that could not be loaded has arrived since: the result is no longer all that can be said.
  const arrived = before?.unchecked.some((u) => u.missing !== null && (u.kind === 'tract' ? useTracts.getState().loaded[u.missing] : session().meshes.exact(u.missing)));
  if (before?.key === key && (before.status === 'running' || !(arrived || again))) return;
  const base: TrajectoryAnalysis = {
    key, status: 'running', error: null, lengthMm: pathLength(trajectory.points), bendDeg: sharpestBend(trajectory.points), angles: pathAngles(trajectory.points),
    before: before?.before ?? [], structures: before?.structures ?? [], unchecked: before?.unchecked ?? [], screw: before?.screw ?? null,
  };
  const put = (result: TrajectoryAnalysis) => useAnalysis.setState((s) => ({ results: { ...s.results, [trajectory.id]: result } }));
  put(base);
  const current = () => useAnalysis.getState().results[trajectory.id]?.key === key;
  void compute(trajectory, objects, tractograms, critical, current).then(
    (found) => current() && put({ ...base, status: 'ready', ...found }),
    (error: unknown) => current() && put({ ...base, status: 'error', error: error instanceof Error ? error.message : 'The path could not be analyzed.' }),
  );
}

async function compute(trajectory: Trajectory, objects: StageObject[], tracts: Tractogram[], critical: Set<string>, current: () => boolean): Promise<Pick<TrajectoryAnalysis, 'before' | 'structures' | 'unchecked' | 'screw'>> {
  const { background } = session();
  const points = distinctPoints(trajectory.points);
  const { leadMm, ...profile } = corridorProfile(trajectory);
  const room = flatRoom(trajectory);
  const out: Clearance[] = [];
  const unchecked: Unchecked[] = [];
  const outwards = normalize(sub(points[0], points[1]));
  // Starts a little off the entry point, which usually lies on a surface itself.
  const ahead = [along(points[0], outwards, OUTSIDE_MM), along(points[0], outwards, 1.5)];
  const blocking: { id: string; name: string; atMm: number }[] = [];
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
      const { near, closed, inside: stretches, ahead: outside } = await background.corridorAnalysis(profile, data, object.visible ? ahead : null);
      // By the depth from the entry; negative in front of it, where only the corridor reaches.
      const met = stretches.map((part) => ({ fromMm: part.fromMm - leadMm, toMm: part.toMm - leadMm }));
      const stretch = outside.find((part) => part.toMm - part.fromMm > 0.3);
      if (screw && closed && tissueOf(mesh.structure) === 'bone' && near.marginMm < screw.diameter_mm / 2) bones.push(data);
      if (stretch) blocking.push({ id: object.mesh_id, name: mesh.name, atMm: stretch.fromMm });
      // Where the center line runs inside, the corridor is inside with all its width there. A radius that changes evenly is widest at an end of a stretch.
      const within = met.length ? Math.max(...met.flatMap((part) => [clearRadius(trajectory, part.fromMm), clearRadius(trajectory, part.toMm)])) : 0;
      // An open surface cannot say what lies inside it, but a center line that meets it touches or crosses it.
      const meets = met.length > 0 || near.distanceMm < MEETS_MM;
      const end = meets ? null : endAt(profile, near);
      const flat = end && room ? await background.surfaceRelation(room, data) : null;
      // Where the flat ends do cut into it, the rounded ones say how deep at most.
      const { distanceMm, marginMm, pointA, pointB } = flat?.relation === 'apart' ? { ...flat, marginMm: flat.distanceMm } : near;
      out.push({
        id: object.mesh_id, name: mesh.name, color: object.color, critical: critical.has(object.mesh_id), kind: 'mesh', distanceMm: meets ? 0 : distanceMm,
        // Nothing is left between a line and what it meets, not even a rounding error.
        marginMm: meets ? Math.min(marginMm, 0 - within) : marginMm,
        onPath: pointA, onStructure: pointB, open: !closed,
        cut: !screw || !closed || meets || marginMm >= 0 ? undefined : end === 'tip' ? 'tip' : end ? 'unknown' : await cutBeside(near, data),
        inside: met.filter((part) => part.toMm > DEPTH_MM).map((part) => ({ fromMm: Math.max(0, part.fromMm), toMm: part.toMm })),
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
      // Of the fibers that seem to pass through, some may only pass beyond a flat end.
      const flat = room && (near.crossing > 0 || endAt(profile, near)) ? await background.fiberClearance(lines.points, lines.offsets, room, 0) : null;
      const { distanceMm, marginMm, pointA, pointB } = flat?.through === 0 ? { distanceMm: flat.distanceMm, marginMm: flat.distanceMm, pointA: flat.pointB, pointB: flat.pointA } : near;
      out.push({
        id: tract.id, name: tract.name, color: tract.color, critical: true, kind: 'tract', distanceMm, marginMm,
        onPath: pointA, onStructure: pointB, inside: [], crossing: { count: flat?.through ?? near.crossing, total: near.total, inFile: Math.max(near.total, tract.streamline_count) }, open: true,
      });
    } catch (error) {
      skipped(reasonOf(error, 'The tract could not be compared.'), null);
    }
  }
  // In the order the path meets them, then by distance.
  const first = (c: Clearance) => c.inside[0]?.fromMm ?? Infinity;
  return {
    before: blocking.sort((a, b) => a.atMm - b.atMm).map(({ id, name }) => ({ id, name })),
    structures: out.sort((a, b) => first(a) - first(b) || a.marginMm - b.marginMm),
    unchecked,
    screw: screw && bones.length && current() ? await background.screwFit(bones, points[0], points[points.length - 1], screw.diameter_mm / 2) : null,
  };
}
