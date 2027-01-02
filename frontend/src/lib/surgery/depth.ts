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
import { along, cross, dist, dot, lerp, negate, norm, normalize, perpendicular, sub } from '@/lib/vec';
import { solidStretches } from './chart';

/**
 * Bone that follows other bone this closely on the line of the drill is the same wall: diploe and
 * air cells do not begin a new surface. The craniotomy bridges the same gaps when it measures bone.
 */
export const BRIDGE_MM = 8;
/** A point this near behind a surface counts as lying on it */
const ON_MM = 1e-3;

/**
 * How deep a point lies in the walls behind it, and which of the stretches ends where the drill entered the wall that
 * tells it: `back` holds the parts of the line from the point against the drill that lie inside the structure, by distance
 * from the point and nearest first. The burr takes up the first `lengthMm` of that line. So a point that has left a wall
 * on its far side counts as long as the burr is still in that wall. But a wall in front of a wide space is another one:
 * the burr has gone through it, and is as deep in it as it is thick. 0 and -1 where nothing of the structure is in the
 * burr, as for a point beside it.
 */
function entered(back: readonly (readonly [number, number])[], bridgeMm: number, lengthMm: number): { depth: number; at: number } {
  let deepest = { depth: 0, at: -1 };
  for (let i = 0; i < back.length && back[i][0] <= Math.max(lengthMm, ON_MM); i++) {
    const [near] = back[i];
    while (i + 1 < back.length && back[i + 1][0] <= back[i][1] + bridgeMm) i++;
    const depth = back[i][1] - (near > bridgeMm ? near : 0);
    if (depth > deepest.depth) deepest = { depth, at: i };
  }
  return deepest;
}
/** Depth of a point from the stretches behind it. 0 where nothing of the structure is in the burr that ends in the point. */
export const depthFrom = (back: readonly (readonly [number, number])[], bridgeMm = BRIDGE_MM, lengthMm = 0): number => entered(back, bridgeMm, lengthMm).depth;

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
  /** Out of the structure, where the line entered it; null for a point without a depth */
  outward: Vec3 | null;
  /** How many gaps in the structure the line has passed since then */
  gaps: number;
}
function probe(surface: MeshData, point: Vec3, back: Vec3, lengthMm: number): Probe {
  const stretches = solidStretches(surface, point, back);
  const { depth, at } = entered(stretches.map(({ from, to }) => [from, to] as const), BRIDGE_MM, lengthMm);
  if (at < 0) return { depth: 0, outward: null, gaps: 0 };
  const { positions: p, indices: t } = surface;
  const [a, b, c] = [0, 1, 2].map((k) => { const v = t[stretches[at].face * 3 + k] * 3; return [p[v], p[v + 1], p[v + 2]] as Vec3; });
  return { depth, outward: normalize(cross(sub(b, a), sub(c, a)), back), gaps: at };
}

/** An end is probed this far out, as a share of its radius. The wall of an older hole that a flat end fits into is no bone below it */
const RIM = { flat: 0.98, round: 0.996 };
/** A bump of the bone must not lie between the probed points. This is how far apart they are, about, and the rings of a round end */
const SPACING_MM = 1;
const ROUND_RING_MM = 0.8;
/** From how many of the deepest points the deepest place is looked for, and how closely */
const STARTS = 6;
const EDGE_MM = 0.02;
const GOLDEN = (Math.sqrt(5) - 1) / 2;
const LEAST_RINGS = 3;
const LEAST_PER_RING = 12;
interface End {
  center: Vec3;
  radius: number;
  round: boolean;
  /** From the center back to the other end of the burr. Null for a ball, which ends round there as well */
  backMm: number | null;
  /** For a place on the way of a round burr: the direction of the way. The burr leads there with what lies across it alone */
  way: Vec3 | null;
}
/** How much of the line through a point on the leading side the burr takes up */
function lengthAt({ center, backMm }: End, point: Vec3, drill: Vec3): number {
  const forward = dot(sub(point, center), drill);
  return forward + (backMm ?? forward);
}
/** How far beside the middle an end is probed. On a round one the places lie evenly along the curve: near its side it falls away steeply. */
function ringsOf({ radius, round }: End): number[] {
  const widest = round ? Math.asin(RIM.round) : RIM.flat;
  const rings = Math.max(LEAST_RINGS, Math.ceil((radius * widest) / (round ? ROUND_RING_MM : SPACING_MM)));
  return Array.from({ length: rings }, (_, i) => (widest * (i + 1)) / rings).map((part) => radius * (round ? Math.sin(part) : part));
}
/** Points on the leading side of one end of a burr. */
function pointsOf(end: End, drill: Vec3): Vec3[] {
  const { center, radius, round, way } = end;
  const rings = ringsOf(end);
  const forward = (sideways: number): number => (round ? Math.sqrt(radius ** 2 - sideways ** 2) : 0);
  if (way) {
    const across = cross(way, drill);
    // Moved along the drill, a burr leads with its end.
    if (norm(across) < 1e-3) return [];
    const down = normalize(cross(across, way));
    return [0, ...rings, ...rings.map((sideways) => -sideways)].map((sideways) => along(along(center, down, forward(sideways)), normalize(across), sideways));
  }
  const u = perpendicular(drill);
  const v = cross(drill, u);
  return [along(center, drill, forward(0)), ...rings.flatMap((sideways, ring) => {
    const places = Math.max(LEAST_PER_RING, Math.round((2 * Math.PI * sideways) / SPACING_MM));
    return Array.from({ length: places }, (_, i) => ((i + ring / 2) / places) * 2 * Math.PI)
      .map((turn) => along(along(along(center, drill, forward(sideways)), u, sideways * Math.cos(turn)), v, sideways * Math.sin(turn)));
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
  return norm(sideways) < 1e-6 ? null : along(center, normalize(sideways), -radius * RIM.flat);
}

/** The ends of a burr that lead when it is held along the drill. A round burr that was moved has them where it began and ended, and places on the way between. */
function endsOf(tool: ToolSolid): End[] {
  if (tool.kind === 'capsule') {
    const ball = (center: Vec3, way: Vec3 | null = null): End => ({ center, radius: tool.radius, round: true, backMm: null, way });
    const moved = sub(tool.b, tool.a);
    if (moved.every((d) => Math.abs(d) < 1e-9)) return [ball(tool.b)];
    const places = Math.ceil(norm(moved) / SPACING_MM);
    return [ball(tool.a), ...Array.from({ length: places - 1 }, (_, i) => ball(lerp(tool.a, tool.b, (i + 1) / places), normalize(moved))), ball(tool.b)];
  }
  if (tool.kind === 'matchhead') return [{ center: tool.b, radius: tool.radius, round: true, backMm: dist(tool.a, tool.b), way: null }];
  if (tool.kind === 'frustum') return [{ center: tool.b, radius: tool.radiusB, round: false, backMm: dist(tool.a, tool.b), way: null }];
  return [];
}
/** Points at which a burr held along `axis` is probed to begin with. Shapes that no burr has give none. */
export const leadingPoints = (tool: ToolSolid, axis: Vec3): Vec3[] => endsOf(tool).flatMap((end) => pointsOf(end, normalize(axis)));

/**
 * How much deeper than its probed points an end reaches on a slope: a flat one with the rest of its rim, and both with the
 * corners of the shape that is cut, which lie `cornersMm` outside of the round one.
 */
function restOf({ radius, round }: End, outward: Vec3, drill: Vec3, cornersMm: number): number {
  // Where the line of sight only grazes the bone, this would grow without an end.
  const facing = Math.max(0.35, -dot(outward, drill));
  return round ? cornersMm / facing : ((1 - RIM.flat) * radius + cornersMm) * Math.sqrt(1 / facing ** 2 - 1);
}

/**
 * The deepest that the burr reaches into one of the structures as they were before drilling, in mm
 * along the drill. `before`: those surfaces, closed, in the coordinates of the tool.
 */
export function burrDepth(tool: ToolSolid, axis: Vec3, before: readonly MeshData[], cornersMm = 0): number {
  const drill = normalize(axis);
  const back = negate(drill);
  const points = endsOf(tool).flatMap((end) => pointsOf(end, drill).map((point) => ({ end, point })));
  let deepest = 0;
  for (const surface of before) {
    const probed = points.map(({ end, point }) => ({ end, point, ...probe(surface, point, back, lengthAt(end, point, drill)) })).filter(({ depth }) => depth > 0).sort((a, b) => b.depth - a.depth);
    // The deepest place lies between the probed ones.
    for (const { end, point, ...found } of [...probed.filter(({ gaps }) => !gaps).slice(0, STARTS), ...probed.filter(({ gaps }) => gaps).slice(0, 1)]) {
      const best = deepestFrom(end, point, found, drill, (to) => probe(surface, to, back, lengthAt(end, to, drill)));
      deepest = Math.max(deepest, best.depth + restOf(end, best.outward!, drill, cornersMm));
    }
  }
  return deepest;
}
/**
 * The deepest place from a probed one to where the end faces the slope that the line entered there. If an edge of the bone
 * comes between them, such as that of an opening, it gets deeper up to the edge and less deep behind it.
 */
function deepestFrom(end: End, start: Vec3, found: Probe, drill: Vec3, probeAt: (point: Vec3) => Probe): Probe {
  const facing = deepestOn(end, found.outward!, drill);
  if (!facing) return found;
  let best = probeAt(facing);
  if (best.depth < found.depth) best = found;
  // Bone in front of a wall, such as the rim of an older pit that the burr is held in, counts where a probed point meets it, and its edge is not looked for.
  if (found.gaps) return best;
  const depthAt = (part: number): number => {
    const point = lerp(start, facing, part);
    const there = probeAt(end.round ? along(end.center, normalize(sub(point, end.center)), end.radius) : point);
    if (there.gaps) return 0;
    if (there.depth > best.depth) best = there;
    return there.depth;
  };
  // Search by the golden section: each step leaves one of two places inside of the part that is left.
  let from = 0;
  let [nearer, farther] = [depthAt(1 - GOLDEN), depthAt(GOLDEN)];
  for (let size = GOLDEN; size * dist(start, facing) > EDGE_MM; size *= GOLDEN) {
    if (nearer >= farther) [nearer, farther] = [depthAt(from + size * (1 - GOLDEN)), nearer];
    else {
      from += size / GOLDEN - size;
      [nearer, farther] = [farther, depthAt(from + size * GOLDEN)];
    }
  }
  return best;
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

/** How far the corners of the polyhedron that is cut for a burr (geometry/tools.ts) lie outside of its round shape, at most */
export const cornersOf = (radius: number): number => Math.min(0.07, 0.031 * radius);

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
export function limitedBite(shape: (center: Vec3, from: Vec3 | null) => ToolSolid, bite: Bite, axis: Vec3, feedMm: number, limitMm: number, before: readonly MeshData[], cornersMm = 0): Bite | null {
  const beyond = ({ center, from }: Bite): number => burrDepth(shape(center, from), axis, before, cornersMm) - limitMm;
  if (bite.from && beyond(bite) <= DEPTH_SLACK_MM) return bite;
  for (let drawnMm = 0; ;) {
    const alone: Bite = { center: along(bite.center, normalize(axis), -drawnMm), from: null };
    const excess = beyond(alone);
    if (excess <= DEPTH_SLACK_MM) return alone;
    drawnMm += excess;
    if (drawnMm > feedMm - LEAST_BITE_MM) return null;
  }
}
