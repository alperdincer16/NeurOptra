/** Corridors through tissue: removal along a path, or tissue pushed aside. */
import { GeometryError, type ToolSolid } from '@/lib/geometry/contract';
import { cutOut, insideOf } from '@/lib/geometry/cut-out';
import { volumeOf, withManifold } from '@/lib/geometry/manifold';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { along, dist, dot, normalize, pathLength, sub } from '@/lib/vec';

export interface Corridor {
  /** Entry first, target last */
  path: Vec3[];
  entryRadiusMm: number;
  targetRadiusMm: number;
}

/** The room a corridor takes: its center line with the radius at each point, which changes evenly in between */
export interface CorridorShape {
  path: Vec3[];
  radii: number[];
  /** How much of that line lies in front of the entry */
  leadMm: number;
}

/** Along a shorter path nothing can be opened, and a cone has no slope */
export const SHORTEST_MM = 1;

/** A path without points that lie on the one before, as a bend does that was set onto the entry or the target: the line has no direction there. */
export function distinctPoints(path: Vec3[]): Vec3[] {
  const points = path.filter((p, i) => i === 0 || dist(p, path[i - 1]) > 1e-6);
  return points.length > 1 ? points : path;
}

/**
 * The one shape of a corridor, for what opens it and for what measures how close it comes to a
 * structure. It starts well in front of the entry, because surfaces bulge beside it and because
 * the instruments come from there. A cone that narrows towards the target goes on widening in
 * front of the entry; one that widens is as wide there as at the entry.
 */
export function corridorShape({ path: points, entryRadiusMm, targetRadiusMm }: Corridor): CorridorShape {
  const path = distinctPoints(points);
  const total = pathLength(path);
  const leadMm = Math.max(6, entryRadiusMm * 1.5);
  const slope = total < SHORTEST_MM ? 0 : (targetRadiusMm - entryRadiusMm) / total;
  let run = 0;
  const radii = path.map((point, i) => {
    if (i) run += dist(path[i - 1], point);
    // A cone may end in a point, and rounding must not take it further.
    return Math.max(0, entryRadiusMm + slope * run);
  });
  const front = along(path[0], normalize(sub(path[1], path[0])), -leadMm);
  // The entry is a point of its own only where the wall bends there.
  if (slope > 0) return { path: [front, ...path], radii: [entryRadiusMm, ...radii], leadMm };
  return { path: [front, ...path.slice(1)], radii: [entryRadiusMm - slope * leadMm, ...radii.slice(1)], leadMm };
}

/** The corridor as solids that take away what is in its way. */
export function corridorSolids(corridor: Corridor): ToolSolid[] {
  if (corridor.path.length < 2 || pathLength(corridor.path) < SHORTEST_MM) throw new GeometryError('invalid_input', 'The path is too short.');
  const { path, radii } = corridorShape(corridor);
  const steps = path.slice(1).map((b, i): ToolSolid => ({ kind: 'frustum', a: path[i], b, radiusA: radii[i], radiusB: radii[i + 1] }));
  // A ball at each bend closes the gap on its outer side.
  const planned = distinctPoints(corridor.path);
  const after = radii.slice(1 - planned.length);
  return [...steps, ...planned.slice(1, -1).map((bend, i): ToolSolid => ({ kind: 'capsule', a: bend, b: bend, radius: after[i] }))];
}

/**
 * What an instrument reaches straight down a corridor: the corridor as planned, with its entry
 * width at the entry and its target width at the target, continued beyond the target by
 * `beyondMm` with the width it has there.
 */
export function reachSolids(corridor: Corridor, beyondMm: number): ToolSolid[] {
  const { targetRadiusMm } = corridor;
  const path = distinctPoints(corridor.path);
  const planned = corridorSolids(corridor);
  const target = path[path.length - 1];
  const direction = normalize(sub(target, path[path.length - 2]));
  return [...planned, { kind: 'frustum', a: target, b: along(target, direction, beyondMm), radiusA: targetRadiusMm, radiusB: targetRadiusMm }];
}

/** Nearest point of a polyline: distance along it, distance from it, and that point. */
export function nearestOnPath(path: Vec3[], p: Vec3): { along: number; distance: number; point: Vec3 } {
  let best = { along: 0, distance: Infinity, point: path[0] };
  let run = 0;
  for (let i = 1; i < path.length; i++) {
    const d = sub(path[i], path[i - 1]);
    const length = Math.hypot(...d);
    const t = length > 0 ? Math.min(1, Math.max(0, dot(sub(p, path[i - 1]), d) / (length * length))) : 0;
    const q = along(path[i - 1], d, t);
    const distance = dist(p, q);
    if (distance < best.distance) best = { along: run + t * length, distance, point: q };
    run += length;
  }
  return best;
}

export interface Retraction extends Corridor {
  /** Width of the channel that is opened before the tissue is pushed aside */
  channelMm: number;
  /** Tissue further from the path than this many corridor radii does not move */
  influence: number;
  /** False for structures that only follow, such as vessels */
  cut: boolean;
}

/** Radius of the slit that a retraction cuts first: narrower than the corridor everywhere */
const slitRadius = ({ channelMm, entryRadiusMm, targetRadiusMm }: Retraction): number => Math.min(channelMm / 2, targetRadiusMm * 0.8, entryRadiusMm * 0.8);
/** That slit, round at its ends */
export function slitSolids(spec: Retraction): ToolSolid[] {
  const { path } = corridorShape(spec);
  return path.slice(1).map((b, i): ToolSolid => ({ kind: 'capsule', a: path[i], b, radius: slitRadius(spec) }));
}

/**
 * Pushes tissue radially away from the path until the corridor is free. The movement fades out
 * with distance and never folds the tissue over itself. Geometry only: no forces, no stiffness.
 */
export async function retractTissue(mesh: MeshData, spec: Retraction): Promise<{ mesh: MeshData; maxShiftMm: number; channelMm3: number }> {
  const { path, entryRadiusMm, targetRadiusMm, influence, cut } = spec;
  const total = pathLength(path);
  if (path.length < 2 || total < SHORTEST_MM) throw new GeometryError('invalid_input', 'The path is too short.');
  const channel = slitRadius(spec);
  const { path: extended, leadMm: lead } = corridorShape(spec);
  let channelMm3 = 0;
  let source = mesh;
  if (cut) {
    source = await withManifold((scope) => {
      const { body, apply, meshOf, tool, wasm, keep } = scope;
      const target = body(mesh);
      const united = (tools: ToolSolid[]) => {
        const parts = tools.map((part) => tool(part, 0.02));
        return parts.length > 1 ? keep(wasm.Manifold.union(parts)) : parts[0];
      };
      const steps = extended.slice(1).map((b, i) => ({ a: extended[i], b }));
      const bends = extended.slice(1, -1).map((bend): ToolSolid => ({ kind: 'capsule', a: bend, b: bend, radius: channel }));
      // The slit ends round, the corridor flat. What only those round ends would reach lies outside of the corridor and stays whole.
      const flat = united([...steps.map((step): ToolSolid => ({ kind: 'frustum', ...step, radiusA: channel, radiusB: channel })), ...bends]);
      if (volumeOf(cutOut(scope, target.inside, flat)) < 1e-3) throw new GeometryError('empty_result', 'The corridor does not pass through this structure.');
      const blade = keep(united(slitSolids(spec)).refineToLength(1.5));
      const [gone, rest] = apply([target], (solid) => solid.split(blade));
      channelMm3 = volumeOf(insideOf(scope, gone.inside, target.inside, blade));
      return meshOf(rest);
    });
  }
  const positions = source.positions.slice();
  let maxShiftMm = 0;
  for (let i = 0; i < positions.length; i += 3) {
    const p: Vec3 = [positions[i], positions[i + 1], positions[i + 2]];
    const near = nearestOnPath(extended, p);
    const s = Math.max(0, near.along - lead) / total;
    const radius = entryRadiusMm + (targetRadiusMm - entryRadiusMm) * s;
    const reach = Math.max(radius * influence, channel + (radius - channel) * 1.6);
    if (near.distance >= reach || near.distance < 1e-6) continue;
    const t = Math.max(0, (near.distance - channel) / (reach - channel));
    const shift = (radius - channel) * (1 - t) * (1 - t) * (1 + 2 * t);
    const direction = normalize(sub(p, near.point));
    for (let c = 0; c < 3; c++) positions[i + c] = p[c] + direction[c] * shift;
    maxShiftMm = Math.max(maxShiftMm, shift);
  }
  if (!cut && maxShiftMm < 0.05) throw new GeometryError('empty_result', 'This structure is too far from the corridor to move.');
  return { mesh: { positions, indices: source.indices }, maxShiftMm, channelMm3 };
}
