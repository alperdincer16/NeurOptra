/** Corridors through tissue: removal along a path, or tissue pushed aside. */
import { GeometryError, type ToolSolid } from '@/lib/geometry/contract';
import { fromManifold, withManifold } from '@/lib/geometry/manifold';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { along, dist, dot, normalize, pathLength, sub } from '@/lib/vec';

export interface Corridor {
  /** Entry first, target last */
  path: Vec3[];
  entryRadiusMm: number;
  targetRadiusMm: number;
}

/** The corridor as solids. It starts well above the entry, because surfaces bulge beside it. */
export function corridorSolids({ path, entryRadiusMm, targetRadiusMm }: Corridor): ToolSolid[] {
  const total = pathLength(path);
  if (path.length < 2 || total < 1) throw new GeometryError('invalid_input', 'The path is too short.');
  const lead = Math.max(6, entryRadiusMm * 1.5);
  const slope = (targetRadiusMm - entryRadiusMm) / total;
  const solids: ToolSolid[] = [];
  let run = 0;
  for (let i = 1; i < path.length; i++) {
    const direction = normalize(sub(path[i], path[i - 1]));
    const length = dist(path[i], path[i - 1]);
    const from = i === 1 ? along(path[0], direction, -lead) : path[i - 1];
    const radiusA = i === 1 ? Math.max(0.2, entryRadiusMm - slope * lead) : entryRadiusMm + slope * run;
    run += length;
    const radiusB = entryRadiusMm + slope * run;
    solids.push({ kind: 'frustum', a: from, b: path[i], radiusA, radiusB });
    if (i < path.length - 1) solids.push({ kind: 'capsule', a: path[i], b: path[i], radius: radiusB });
  }
  return solids;
}

/**
 * What an instrument reaches straight down a corridor: the corridor as planned, with its entry
 * width at the entry and its target width at the target, continued beyond the target by
 * `beyondMm` with the width it has there.
 */
export function reachSolids(corridor: Corridor, beyondMm: number): ToolSolid[] {
  const { path, targetRadiusMm } = corridor;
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

/**
 * Pushes tissue radially away from the path until the corridor is free. The movement fades out
 * with distance and never folds the tissue over itself. Geometry only: no forces, no stiffness.
 */
export async function retractTissue(mesh: MeshData, spec: Retraction): Promise<{ mesh: MeshData; maxShiftMm: number; channelMm3: number }> {
  const { path, entryRadiusMm, targetRadiusMm, influence, cut } = spec;
  const total = pathLength(path);
  if (path.length < 2 || total < 1) throw new GeometryError('invalid_input', 'The path is too short.');
  const channel = Math.min(spec.channelMm / 2, targetRadiusMm * 0.8, entryRadiusMm * 0.8);
  const extended = [along(path[0], normalize(sub(path[1], path[0])), -Math.max(8, entryRadiusMm * 2)), ...path.slice(1)];
  const lead = pathLength(extended) - total;
  let channelMm3 = 0;
  let source = mesh;
  if (cut) {
    source = await withManifold(({ solid, tool, wasm, keep }) => {
      const target = solid(mesh);
      const parts = extended.slice(1).map((b, i) => tool({ kind: 'capsule', a: extended[i], b, radius: channel }, 0.02));
      const blade = keep((parts.length > 1 ? keep(wasm.Manifold.union(parts)) : parts[0]).refineToLength(1.5));
      const rest = keep(target.subtract(blade));
      channelMm3 = target.volume() - rest.volume();
      if (channelMm3 < 1e-3) throw new GeometryError('empty_result', 'The corridor does not pass through this structure.');
      return fromManifold(rest);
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
