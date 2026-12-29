/** Cameras derived from the plan: along a trajectory, through a microscope or an endoscope. */
import type { CameraState, Trajectory, Vec3 } from '@/lib/api/types';
import { distinctPoints } from '@/lib/surgery/corridor';
import { along, dist, dot, normalize, perpendicular, pointAlong, sub } from '@/lib/vec';
import { shownScene } from './panes';
import { view } from '../state/view';

const upFor = (direction: Vec3): Vec3 => (Math.abs(dot(direction, [0, 0, 1])) > 0.9 ? perpendicular(direction, [0, 1, 0]) : perpendicular(direction, [0, 0, 1]));

export function fly(camera: CameraState): void {
  shownScene()?.move(camera);
}

/** Straight down the path from outside, parallel: the classic probe's-eye view. */
export function lookAlong(trajectory: Trajectory): void {
  const points = distinctPoints(trajectory.points);
  if (points.length < 2) return;
  const direction = normalize(sub(points[1], points[0]));
  const height = Math.max(40, trajectory.corridor.entry_radius_mm * 5);
  const target = points[points.length - 1];
  const before = view().camera;
  fly({ position: along(points[0], direction, -200), target, up: upFor(direction), fov: before?.fov ?? 28, orthographic: true, orthoHeight: height });
}

/** Operating microscope: working distance outside the entry point, narrow field, looking at the target. */
export function microscope(trajectory: Trajectory, options: { workingDistanceMm: number; fieldMm: number }): void {
  const points = distinctPoints(trajectory.points);
  if (points.length < 2) return;
  const direction = normalize(sub(points[1], points[0]));
  const position = along(points[0], direction, -options.workingDistanceMm);
  const target = points[points.length - 1];
  const fov = (2 * Math.atan(options.fieldMm / 2 / options.workingDistanceMm) * 180) / Math.PI;
  fly({ position, target, up: upFor(direction), fov: Math.max(2, fov), orthographic: false, orthoHeight: options.fieldMm });
}

/** Endoscope with its tip at a depth along the path; `angleDeg` is the scope's viewing angle (0, 30, 45, 70). */
export function endoscope(trajectory: Trajectory, options: { depthMm: number; angleDeg: number; rotationDeg: number; fovDeg: number }): void {
  const { point, direction } = pointAlong(distinctPoints(trajectory.points), options.depthMm);
  const up = upFor(direction);
  const side = normalize([direction[1] * up[2] - direction[2] * up[1], direction[2] * up[0] - direction[0] * up[2], direction[0] * up[1] - direction[1] * up[0]]);
  const turn = (options.rotationDeg * Math.PI) / 180;
  const tilt = (options.angleDeg * Math.PI) / 180;
  const lateral: Vec3 = normalize([0, 1, 2].map((i) => up[i] * Math.cos(turn) + side[i] * Math.sin(turn)) as Vec3);
  const looking = normalize([0, 1, 2].map((i) => direction[i] * Math.cos(tilt) + lateral[i] * Math.sin(tilt)) as Vec3);
  fly({ position: point, target: along(point, looking, 25), up: perpendicular(looking, lateral), fov: options.fovDeg, orthographic: false, orthoHeight: 40 });
}

export const cameraDistance = (camera: CameraState): number => dist(camera.position, camera.target);
