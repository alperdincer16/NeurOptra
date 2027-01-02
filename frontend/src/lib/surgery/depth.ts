/**
 * How deep a burr reaches into a structure as it was before drilling. The depth is measured along
 * the drill: on the line through a point of the burr, parallel to the drill, from where that line
 * entered the structure to the point.
 *
 * The distance to the nearest surface would not do: below half the thickness of a bone the nearest
 * surface is the far one, and beside an opening it is the wall of the opening.
 */
import type { ToolSolid } from '@/lib/geometry/contract';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { along, cross, dot, lerp, negate, norm, normalize, perpendicular, sub } from '@/lib/vec';
import { solidStretches } from './chart';

/**
 * Bone that follows other bone this closely on the line of the drill is the same wall: diploe and
 * air cells do not begin a new surface. The craniotomy bridges the same gaps when it measures bone.
 */
export const BRIDGE_MM = 8;
/** A point this near behind a surface counts as lying on it */
const ON_MM = 1e-3;

/**
 * Which of the stretches behind a point ends where the drill entered the structure: `back` holds
 * the parts of the line from the point against the drill that lie inside the structure, by
 * distance from the point and nearest first. -1 for a point that is not inside the structure.
 */
function entered(back: readonly (readonly [number, number])[], bridgeMm: number): number {
  if (!back.length || back[0][0] > ON_MM) return -1;
  let i = 0;
  while (i + 1 < back.length && back[i + 1][0] - back[i][1] <= bridgeMm) i++;
  return i;
}
/** Depth of a point from the stretches behind it. 0 for a point that is not inside the structure: nothing is drilled there. */
export function depthFrom(back: readonly (readonly [number, number])[], bridgeMm = BRIDGE_MM): number {
  const i = entered(back, bridgeMm);
  return i < 0 ? 0 : back[i][1];
}

/**
 * The first wall on a line of sight: from where the line enters the first of the structures to
 * where it leaves the last one that follows within BRIDGE_MM. `stretches`: the parts of the line
 * inside the structures, by distance from the viewer, in any order. Null when there are none.
 */
export function firstWall(stretches: readonly (readonly [number, number])[]): [number, number] | null {
  let wall: [number, number] | null = null;
  for (const [from, to] of stretches.toSorted((a, b) => a[0] - b[0])) {
    if (wall && from - wall[1] > BRIDGE_MM) break;
    wall = wall ? [wall[0], Math.max(wall[1], to)] : [from, to];
  }
  return wall;
}

interface Capsule { a: Vec3; b: Vec3; radius: number }
/** Where a line runs inside a capsule, by distance from its origin: through the balls at the ends and the cylinder between them */
export function throughCapsule({ a, b, radius }: Capsule, origin: Vec3, direction: Vec3): [from: number, to: number] | null {
  /** Where a moving point is within the radius of the point at 0 */
  const within = (from: Vec3, way: Vec3): [number, number][] => {
    const speed = dot(way, way);
    const middle = -dot(from, way) / speed;
    const room = radius * radius - dot(from, from) + speed * middle * middle;
    return speed > 1e-12 && room > 0 ? [[middle - Math.sqrt(room / speed), middle + Math.sqrt(room / speed)]] : [];
  };
  const inside = [...within(sub(origin, a), direction), ...within(sub(origin, b), direction)];
  const axis = sub(b, a);
  const start = dot(sub(origin, a), axis);
  const climb = dot(direction, axis);
  const square = dot(axis, axis);
  // Along the axis, the balls say it all. Seen along the axis, the cylinder is a circle.
  if (square > 1e-12) {
    const across = (v: Vec3): Vec3 => along(v, axis, -dot(v, axis) / square);
    for (const [from, to] of within(across(sub(origin, a)), across(direction))) {
      const ends = climb ? [-start / climb, (square - start) / climb] : start > 0 && start < square ? [-Infinity, Infinity] : [0, 0];
      const [enters, leaves] = [Math.max(from, Math.min(...ends)), Math.min(to, Math.max(...ends))];
      if (enters < leaves) inside.push([enters, leaves]);
    }
  }
  // A capsule has no hollows, so the parts hang together.
  return inside.length ? [Math.min(...inside.map(([from]) => from)), Math.max(...inside.map(([, to]) => to))] : null;
}
/** What is left of some stretches of a line beside the holes that capsules have made */
export function beside(stretches: readonly (readonly [number, number])[], holes: readonly Capsule[], origin: Vec3, direction: Vec3): [number, number][] {
  let left = stretches.map(([from, to]): [number, number] => [from, to]);
  for (const capsule of holes) {
    const hole = throughCapsule(capsule, origin, direction);
    if (hole) left = left.flatMap(([from, to]): [number, number][] => [[from, Math.min(to, hole[0])], [Math.max(from, hole[1]), to]]).filter(([from, to]) => to - from > ON_MM);
  }
  return left;
}

interface Probe {
  depth: number;
  /** Out of the structure, where the line entered it; null for a point that is not inside */
  outward: Vec3 | null;
}
function probe(surface: MeshData, point: Vec3, back: Vec3): Probe {
  const stretches = solidStretches(surface, point, back);
  const i = entered(stretches.map(({ from, to }) => [from, to] as const), BRIDGE_MM);
  if (i < 0) return { depth: 0, outward: null };
  const { positions: p, indices: t } = surface;
  const [a, b, c] = [0, 1, 2].map((k) => { const v = t[stretches[i].face * 3 + k] * 3; return [p[v], p[v + 1], p[v + 2]] as Vec3; });
  return { depth: stretches[i].to, outward: normalize(cross(sub(b, a), sub(c, a)), back) };
}

/** Angles from the drill, in degrees, at which the round end of a burr is probed */
const RINGS = [30, 60, 85];
const PER_RING = 6;
interface End { center: Vec3; radius: number; round: boolean }
/** Points on the leading side of one end of a burr. */
function pointsOf({ center, radius, round }: End, drill: Vec3): Vec3[] {
  const u = perpendicular(drill);
  const v = cross(drill, u);
  const at = (forward: number, sideways: number, turn: number): Vec3 => along(along(along(center, drill, forward), u, sideways * Math.cos(turn)), v, sideways * Math.sin(turn));
  if (!round) return [center, ...[0.5, 0.98].flatMap((share, ring) => Array.from({ length: 2 * PER_RING }, (_, i) => at(0, radius * share, ((i + ring / 2) / PER_RING) * Math.PI)))];
  return [at(radius, 0, 0), ...RINGS.flatMap((degrees, ring) => {
    const angle = (degrees * Math.PI) / 180;
    return Array.from({ length: PER_RING }, (_, i) => at(radius * Math.cos(angle), radius * Math.sin(angle), ((i + ring / 2) / PER_RING) * 2 * Math.PI));
  })];
}
/**
 * Where an end reaches deepest into a slope: a round end where it faces the slope, a flat end at
 * the point of its rim that lies farthest up the slope. Null when the slope faces away from the drill.
 */
function deepestOn({ center, radius, round }: End, outward: Vec3, drill: Vec3): Vec3 | null {
  if (dot(outward, drill) > -0.05) return null;
  if (round) return along(center, outward, -radius);
  const sideways = along(outward, drill, -dot(outward, drill));
  return norm(sideways) < 1e-6 ? null : along(center, normalize(sideways), -radius * 0.98);
}

/** The ends of a burr that lead when it is held along the drill. A round burr that was moved has them along the whole movement. */
function endsOf(tool: ToolSolid): End[] {
  if (tool.kind === 'capsule') {
    const still = sub(tool.b, tool.a).every((d) => Math.abs(d) < 1e-9);
    return (still ? [tool.b] : [tool.a, lerp(tool.a, tool.b, 0.5), tool.b]).map((center) => ({ center, radius: tool.radius, round: true }));
  }
  if (tool.kind === 'matchhead') return [{ center: tool.b, radius: tool.radius, round: true }];
  if (tool.kind === 'frustum') return [{ center: tool.b, radius: tool.radiusB, round: false }];
  return [];
}
/** Points at which a burr held along `axis` is probed to begin with. Shapes that no burr has give none. */
export const leadingPoints = (tool: ToolSolid, axis: Vec3): Vec3[] => endsOf(tool).flatMap((end) => pointsOf(end, normalize(axis)));

/**
 * The deepest that the burr reaches into one of the structures as they were before drilling, in mm
 * along the drill. `before`: those surfaces, closed, in the coordinates of the tool.
 */
export function burrDepth(tool: ToolSolid, axis: Vec3, before: readonly MeshData[]): number {
  const drill = normalize(axis);
  const back = negate(drill);
  let deepest = 0;
  for (const end of endsOf(tool)) {
    for (const surface of before) {
      let best: Probe = { depth: 0, outward: null };
      for (const point of pointsOf(end, drill)) {
        const found = probe(surface, point, back);
        if (found.depth > best.depth) best = found;
      }
      // On a slope the deepest point lies between the probed ones. The slope where the deepest of them entered tells where.
      const steepest = best.outward && deepestOn(end, best.outward, drill);
      if (steepest) best = { ...best, depth: Math.max(best.depth, probe(surface, steepest, back).depth) };
      deepest = Math.max(deepest, best.depth);
    }
  }
  return deepest;
}

/**
 * How far a burr reaches along the drill below the surface that it touches at `point`, as far as
 * that is flat: on a slope more than square to it, and with a flat end more than with a round one.
 */
export function reachBelow(tool: ToolSolid, axis: Vec3, point: Vec3, normal: Vec3): number {
  const drill = normalize(axis);
  const square = endsOf(tool).map((end) => dot(sub(point, deepestOn(end, normal, drill) ?? end.center), normal));
  // Where the line of sight only grazes the bone, the burr is not drawn back any farther.
  return Math.max(0, ...square) / Math.max(0.2, -dot(normal, drill));
}

/** Depths agree to this; coordinates are kept in single precision */
const DEPTH_SLACK_MM = 0.01;
/** A bite that would go less deep than this is not made */
const LEAST_BITE_MM = 0.05;

export interface Bite {
  center: Vec3;
  /** Where the bite before was made, when the burr is drawn from there to here */
  from: Vec3 | null;
}
/**
 * The bite that a depth limit allows where a burr is held, or null when none is. `feedMm`: how far
 * a bite goes below what the burr touches. A bite that would end beyond the limit by less than its
 * feed is made shorter, so that the pit ends at the limit and not somewhere above it. The way from
 * the bite before is left out when it would go too deep.
 */
export function limitedBite(shape: (center: Vec3, from: Vec3 | null) => ToolSolid, bite: Bite, axis: Vec3, feedMm: number, limitMm: number, before: readonly MeshData[]): Bite | null {
  const beyond = ({ center, from }: Bite): number => burrDepth(shape(center, from), axis, before) - limitMm;
  if (bite.from && beyond(bite) <= DEPTH_SLACK_MM) return bite;
  const alone: Bite = { center: bite.center, from: null };
  const excess = beyond(alone);
  if (excess <= DEPTH_SLACK_MM) return alone;
  if (excess > feedMm - LEAST_BITE_MM) return null;
  return { center: along(bite.center, normalize(axis), -excess), from: null };
}
