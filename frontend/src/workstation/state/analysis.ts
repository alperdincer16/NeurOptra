/**
 * What a trajectory passes through and how close it comes to other structures. Computed in the
 * background on the exact surfaces of the step, and again when the path or the anatomy changes.
 */
import { create } from 'zustand';
import type { PlanStage, StageObject, Trajectory, Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { transformMesh } from '@/lib/geometry/mesh';
import type { ScrewFit } from '@/lib/surgery/screw';
import { along, angleAt, dist, dot, isIdentity, normalize, pathLength, sub } from '@/lib/vec';
import { corridorRadius } from '../engine/shapes';
import { session } from '../session';
import { isLoose, tissueOf } from './anatomy';
import { findMesh, useCase } from './case';
import { planData } from './plan';
import { tractToPath, tractView, useTracts } from './tracts';

export interface Clearance {
  id: string;
  name: string;
  color: string;
  critical: boolean;
  kind: 'mesh' | 'tract';
  /** Between the path's center line and the surface */
  distanceMm: number;
  /** After subtracting the corridor or implant radius at that point; negative = it cuts into the structure */
  marginMm: number;
  onPath: Vec3;
  onStructure: Vec3;
  /** Lengths of the center line inside the structure; empty for open surfaces and tracts */
  inside: { fromMm: number; toMm: number }[];
  /** Fibers within the corridor, for tracts */
  crossing?: { count: number; total: number };
  /** The surface is not closed, so passing through cannot be determined */
  open: boolean;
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
  /** For screws: how far they stay in bone. Null without bone around them */
  screw: ScrewFit | null;
}

export const useAnalysis = create<{ results: Record<string, TrajectoryAnalysis> }>(() => ({ results: {} }));
export const resetAnalysis = (): void => useAnalysis.setState({ results: {} }, true);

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

/** Far enough to leave the head or the back in every direction */
const OUTSIDE_MM = 250;

const analysisKey = (trajectory: Trajectory, objects: StageObject[], tracts: string[]): string =>
  JSON.stringify([trajectory.points, trajectory.corridor, trajectory.implant, objects.map((o) => [o.version_id, isIdentity(o.transform) ? 0 : o.transform]), tracts, planData().critical_mesh_ids]);

export async function worldMesh(object: StageObject): Promise<MeshData> {
  const data = await session().meshes.data(object.version_id);
  return isIdentity(object.transform) ? data : transformMesh(data, object.transform);
}

/** Starts the analysis unless its result is current. */
export function analyzeTrajectory(trajectory: Trajectory, stage: PlanStage): void {
  if (trajectory.points.length < 2) return;
  // Hidden parts of a structure that is shown as a whole would only repeat its result.
  const critical = new Set(planData().critical_mesh_ids);
  const objects = stage.objects.filter((o) => (o.visible || critical.has(o.mesh_id)) && !isLoose(findMesh(o.mesh_id)?.structure ?? '') && session().meshes.exact(o.version_id));
  const tracts = useCase.getState().tractograms.filter((t) => tractView(t.id).visible && useTracts.getState().loaded[t.id]);
  const key = analysisKey(trajectory, objects, tracts.map((t) => t.id));
  const before = useAnalysis.getState().results[trajectory.id];
  if (before?.key === key) return;
  const base: TrajectoryAnalysis = {
    key, status: 'running', error: null, lengthMm: pathLength(trajectory.points), bendDeg: bend(trajectory.points), angles: pathAngles(trajectory.points),
    before: before?.before ?? [], structures: before?.structures ?? [], screw: before?.screw ?? null,
  };
  const put = (result: TrajectoryAnalysis) => useAnalysis.setState((s) => ({ results: { ...s.results, [trajectory.id]: result } }));
  put(base);
  void compute(trajectory, objects, tracts, critical).then(
    (found) => useAnalysis.getState().results[trajectory.id]?.key === key && put({ ...base, status: 'ready', ...found }),
    (error: unknown) => useAnalysis.getState().results[trajectory.id]?.key === key && put({ ...base, status: 'error', error: error instanceof Error ? error.message : 'The path could not be analyzed.' }),
  );
}

async function compute(trajectory: Trajectory, objects: StageObject[], tracts: { id: string; name: string; color: string }[], critical: Set<string>): Promise<Pick<TrajectoryAnalysis, 'before' | 'structures' | 'screw'>> {
  const { background, meshes } = session();
  const { points } = trajectory;
  const out: Clearance[] = [];
  const outwards = normalize(sub(points[0], points[1]));
  // Starts a little off the entry point, which usually lies on a surface itself.
  const ahead = [along(points[0], outwards, OUTSIDE_MM), along(points[0], outwards, 1.5)];
  const blocking: { name: string; atMm: number }[] = [];
  const bones: MeshData[] = [];
  const screw = trajectory.implant?.kind === 'screw' ? trajectory.implant : null;
  for (const object of objects) {
    const mesh = findMesh(object.mesh_id);
    if (!mesh) continue;
    const data = await worldMesh(object);
    const near = await background.pathClearance(points, data);
    const closed = meshes.peek(object.version_id)?.gpu.prepared.closed ?? false;
    const inside = closed ? await background.pathInside(points, data) : [];
    const stretch = closed && object.visible ? (await background.pathInside(ahead, data)).find((part) => part.toMm - part.fromMm > 0.3) : undefined;
    if (screw && closed && tissueOf(mesh.structure) === 'bone' && near.distanceMm < screw.diameter_mm) bones.push(data);
    if (stretch) blocking.push({ name: mesh.name, atMm: stretch.fromMm });
    out.push({
      id: object.mesh_id, name: mesh.name, color: object.color, critical: critical.has(object.mesh_id), kind: 'mesh', distanceMm: inside.length ? 0 : near.distanceMm,
      marginMm: inside.length ? -clearRadius(trajectory, near.alongMm) : near.distanceMm - clearRadius(trajectory, near.alongMm),
      onPath: near.pointA, onStructure: near.pointB, inside, open: !closed,
    });
  }
  for (const tract of tracts) {
    const radius = Math.max(0.5, clearRadius(trajectory, 0));
    const near = tractToPath(tract.id, points, radius);
    if (!near) continue;
    const depth = dist(points[0], near.pointA);
    out.push({
      id: tract.id, name: tract.name, color: tract.color, critical: true, kind: 'tract', distanceMm: near.distanceMm, marginMm: near.distanceMm - clearRadius(trajectory, depth),
      onPath: near.pointA, onStructure: near.pointB, inside: [], crossing: { count: near.crossing, total: near.total }, open: true,
    });
  }
  // In the order the path meets them, then by distance.
  const first = (c: Clearance) => c.inside[0]?.fromMm ?? Infinity;
  return {
    before: blocking.sort((a, b) => a.atMm - b.atMm).map((b) => b.name),
    structures: out.sort((a, b) => first(a) - first(b) || a.marginMm - b.marginMm),
    screw: screw && bones.length ? await background.screwFit(bones, points[0], points[points.length - 1], screw.diameter_mm / 2) : null,
  };
}
