/**
 * Distances for planning: how close an access corridor comes to a surface or to fibers, how fibers
 * lie to a surface, and how two objects lie to each other. Everything is the geometry of the given
 * surfaces in millimeters; nothing here says what surgery does to them.
 *
 * `analysisOps` are the functions the worker serves (`geometry.worker.ts`, `client.ts`).
 */
import { closedForm } from './audit';
import { NearestPoint, nearestOnTriangle, treeOf, type TriangleTree } from './bvh';
import { surfaceClearance } from './clearance';
import { findComponents, NONE } from './connectivity';
import { GeometryError, type ClosestPair } from './contract';
import { windingNumber } from './intersections';
import { vertexCount, type MeshData, type Vec3 } from './mesh';
import { pathInside } from './path';
import { IN_PLANE, MISSES, segmentCrossing } from './predicates';
import { planeParameter, segmentDistance } from './segments';
import { assertMesh, assertNotEmpty, assertPoint } from './validate';
import { applyMerge, mergeEqualVertices } from './weld';

// ------------------------------------------------------------------ corridors

/** A path with the room that has to stay free around it */
export interface CorridorProfile {
  /** Center line, entry first */
  path: Vec3[];
  /** Radius at each point of the path in mm, 0 for a bare line. Between two points it changes evenly. */
  radii: number[];
}

/** The place where a corridor comes closest to something. `pointA` lies on the center line, `pointB` on the other object. */
export interface CorridorClearance extends ClosestPair {
  /**
   * Smallest distance between the wall of the corridor and the other object, at a right angle to
   * the wall also where the corridor narrows or widens. Negative when the object reaches into the
   * corridor: then it is how far its deepest point lies behind the wall, on the center line the
   * radius for a tube and a little less for a cone.
   * `distanceMm` is the distance from the center line at the same place.
   */
  marginMm: number;
  /** Depth of that place along the path, from the entry */
  alongMm: number;
  /** Radius of the corridor at that depth */
  radiusMm: number;
}

/** One straight step of a corridor */
interface Leg {
  px: number;
  py: number;
  pz: number;
  /** Unit direction */
  ax: number;
  ay: number;
  az: number;
  length: number;
  /** Radius at its start, and how much it grows per millimeter */
  radius: number;
  slope: number;
  /** Depth of its start along the whole path */
  start: number;
}

function legsOf({ path, radii }: CorridorProfile): Leg[] {
  if (path.length === 0) throw new GeometryError('invalid_input', 'The path has no points.');
  if (radii.length !== path.length) throw new GeometryError('invalid_input', 'The corridor needs one radius for each point of its path.');
  for (const point of path) assertPoint(point, 'A point of the path');
  for (const radius of radii) {
    if (!(radius >= 0) || !Number.isFinite(radius)) throw new GeometryError('invalid_input', 'A radius of the corridor is not a valid length.');
  }
  const legs: Leg[] = [];
  let start = 0;
  for (let i = 1; i < path.length; i++) {
    const [p, q] = [path[i - 1], path[i]];
    const length = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
    if (!(length > 1e-9)) continue;
    legs.push({
      px: p[0], py: p[1], pz: p[2],
      ax: (q[0] - p[0]) / length, ay: (q[1] - p[1]) / length, az: (q[2] - p[2]) / length,
      length, radius: radii[i - 1], slope: (radii[i] - radii[i - 1]) / length, start,
    });
    start += length;
  }
  // A path that stays in one place is a ball around it
  if (legs.length === 0) legs.push({ px: path[0][0], py: path[0][1], pz: path[0][2], ax: 1, ay: 0, az: 0, length: 0, radius: Math.max(...radii), slope: 0, start: 0 });
  return legs;
}

/** The closest place found so far */
class Closest {
  margin = Infinity;
  distance = Infinity;
  along = 0;
  radius = 0;
  /** On the center line */
  ax = 0;
  ay = 0;
  az = 0;
  /** On the other object */
  bx = 0;
  by = 0;
  bz = 0;

  take(other: Closest): void {
    Object.assign(this, other);
  }

  result(): CorridorClearance {
    return { marginMm: this.margin, distanceMm: this.distance, alongMm: this.along, radiusMm: this.radius, pointA: [this.ax, this.ay, this.az], pointB: [this.bx, this.by, this.bz] };
  }
}

/**
 * Gap between a point and the wall of one leg: the distance to the nearest place of the wall,
 * negative within the leg. At both ends the wall closes as a half ball with the radius of that
 * end. It changes by 1 mm per millimeter at most. Kept in `best` when it is the smallest so far.
 */
function offer(best: Closest, leg: Leg, x: number, y: number, z: number): number {
  const dx = x - leg.px;
  const dy = y - leg.py;
  const dz = z - leg.pz;
  const depth = dx * leg.ax + dy * leg.ay + dz * leg.az;
  const at = depth < 0 ? 0 : depth > leg.length ? leg.length : depth;
  const fx = leg.px + at * leg.ax;
  const fy = leg.py + at * leg.ay;
  const fz = leg.pz + at * leg.az;
  const distance = Math.sqrt((x - fx) * (x - fx) + (y - fy) * (y - fy) + (z - fz) * (z - fz));
  const radius = leg.radius + leg.slope * at;
  let margin = distance - radius;
  if (leg.slope !== 0) {
    const rx = dx - depth * leg.ax;
    const ry = dy - depth * leg.ay;
    const rz = dz - depth * leg.az;
    margin = slantedGap(leg, depth, Math.sqrt(rx * rx + ry * ry + rz * rz));
  }
  if (margin < best.margin) {
    best.margin = margin;
    best.distance = distance;
    best.along = leg.start + at;
    best.radius = radius;
    best.ax = fx;
    best.ay = fy;
    best.az = fz;
    best.bx = x;
    best.by = y;
    best.bz = z;
  }
  return margin;
}

/**
 * The gap to a leg that narrows or widens, for a point at a depth along its line and a distance
 * `across` from it. Measured across the line it would be too large: at a right angle to it, at
 * another depth, a slanting wall is closer. `open` leaves out the half ball at the narrow end;
 * without it the leg is convex, and so is the gap along any line that stays outside.
 */
function slantedGap({ length, radius, slope }: Leg, depth: number, across: number, open = false): number {
  // The nearest place of the straight wall, one of its rims included
  const foot = Math.min(length, Math.max(0, (depth + slope * (across - radius)) / (1 + slope * slope)));
  const down = depth - foot;
  const off = across - radius - slope * foot;
  const over = depth < 0 ? depth : depth > length ? depth - length : 0;
  if (open && over * slope < 0) return Math.sqrt(down * down + Math.max(0, off) * Math.max(0, off));
  const wall = Math.sqrt(down * down + off * off);
  const gap = Math.sqrt(over * over + across * across) - (radius + slope * (depth - over));
  return gap < 0 ? Math.max(gap, -wall) : Math.min(gap, wall);
}

/**
 * The places within the edge from a to b where the gap to a leg can be smallest; its two ends are
 * left to the caller. Along the edge the gap is convex in each of the three regions of a leg
 * (before it, beside it, beyond it), so these are the region borders and one place per region.
 * Where the nearest place of a slanting wall is its rim, or changes between the wall and the half
 * ball, no formula gives the place: it is searched for.
 */
function offerEdge(best: Closest, leg: Leg, ax: number, ay: number, az: number, bx: number, by: number, bz: number): void {
  const ex = bx - ax;
  const ey = by - ay;
  const ez = bz - az;
  const sx = ax - leg.px;
  const sy = ay - leg.py;
  const sz = az - leg.pz;
  const depth = sx * leg.ax + sy * leg.ay + sz * leg.az;
  const deeper = ex * leg.ax + ey * leg.ay + ez * leg.az;
  // Where the edge passes the planes through the two ends of the leg
  if (deeper !== 0) {
    const first = -depth / deeper;
    if (first > 0 && first < 1) offer(best, leg, ax + first * ex, ay + first * ey, az + first * ez);
    const last = (leg.length - depth) / deeper;
    if (last > 0 && last < 1) offer(best, leg, ax + last * ex, ay + last * ey, az + last * ez);
  }
  // Beside the leg: the distance from its line, minus a radius that changes evenly along the edge
  const rx = sx - depth * leg.ax;
  const ry = sy - depth * leg.ay;
  const rz = sz - depth * leg.az;
  const lx = ex - deeper * leg.ax;
  const ly = ey - deeper * leg.ay;
  const lz = ez - deeper * leg.az;
  const alpha = lx * lx + ly * ly + lz * lz;
  const beta = rx * lx + ry * ly + rz * lz;
  const gamma = rx * rx + ry * ry + rz * rz;
  const widening = leg.slope * deeper;
  let beside = 0;
  if (alpha > widening * widening) {
    beside = Math.min(1, Math.max(0, (widening * Math.sqrt(Math.max(0, alpha * gamma - beta * beta) / (alpha - widening * widening)) - beta) / alpha));
    if (beside > 0 && beside < 1) offer(best, leg, ax + beside * ex, ay + beside * ey, az + beside * ez);
  }
  // Before and beyond the leg: the distance from its end point
  const squared = ex * ex + ey * ey + ez * ez;
  if (squared > 0) {
    const toStart = -(sx * ex + sy * ey + sz * ez) / squared;
    if (toStart > 0 && toStart < 1) offer(best, leg, ax + toStart * ex, ay + toStart * ey, az + toStart * ez);
    const toEnd = toStart + (leg.length * deeper) / squared;
    if (toEnd > 0 && toEnd < 1) offer(best, leg, ax + toEnd * ex, ay + toEnd * ey, az + toEnd * ez);
    // A rim, or a place where the nearest wall changes, on either side of the place beside the leg
    if (leg.slope !== 0) {
      const gap = (u: number): number => slantedGap(leg, depth + u * deeper, Math.sqrt(Math.max(0, gamma + u * (2 * beta + u * alpha))), true);
      for (const [from, to] of [[0, beside], [beside, 1]]) {
        if (from === to) continue;
        const u = lowest(gap, from, to, 1e-7 / Math.sqrt(squared));
        offer(best, leg, ax + u * ex, ay + u * ey, az + u * ez);
      }
    }
  }
}

const GOLDEN = (Math.sqrt(5) - 1) / 2;

/** Where between two numbers a function that falls and then rises is lowest (golden section) */
function lowest(of: (at: number) => number, from: number, to: number, within: number): number {
  let low = from;
  let high = to;
  let u = high - GOLDEN * (high - low);
  let v = low + GOLDEN * (high - low);
  let first = of(u);
  let second = of(v);
  // After eighty steps nothing but rounding is left
  for (let step = 0; step < 80 && high - low > within; step++) {
    if (first < second) {
      high = v;
      v = u;
      second = first;
      u = high - GOLDEN * (high - low);
      first = of(u);
    } else {
      low = u;
      u = v;
      first = second;
      v = low + GOLDEN * (high - low);
      second = of(v);
    }
  }
  return first < second ? u : v;
}

const cut = new Float64Array(6);

/**
 * The points of a triangle that lie nearest to the line of a leg at their depth form a straight
 * line: the cut of the plane through the leg that stands at a right angle on the triangle.
 */
function offerMiddle(best: Closest, leg: Leg, corners: Float32Array, o: number): void {
  const ux = corners[o + 3] - corners[o];
  const uy = corners[o + 4] - corners[o + 1];
  const uz = corners[o + 5] - corners[o + 2];
  const vx = corners[o + 6] - corners[o];
  const vy = corners[o + 7] - corners[o + 1];
  const vz = corners[o + 8] - corners[o + 2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  // Normal of that plane. For a triangle square to the leg it is nothing but rounding: all of it lies at one depth.
  const mx = leg.ay * nz - leg.az * ny;
  const my = leg.az * nx - leg.ax * nz;
  const mz = leg.ax * ny - leg.ay * nx;
  let found = 0;
  for (let k = 0; k < 9 && found < 2; k += 3) {
    const n = (k + 3) % 9;
    const from = mx * (corners[o + k] - leg.px) + my * (corners[o + k + 1] - leg.py) + mz * (corners[o + k + 2] - leg.pz);
    const to = mx * (corners[o + n] - leg.px) + my * (corners[o + n + 1] - leg.py) + mz * (corners[o + n + 2] - leg.pz);
    if (from < 0 === to < 0) continue;
    const u = from / (from - to);
    for (let axis = 0; axis < 3; axis++) cut[3 * found + axis] = corners[o + k + axis] + u * (corners[o + n + axis] - corners[o + k + axis]);
    found++;
  }
  // A triangle that only touches the plane does so in a corner or along an edge
  if (found === 2) offerEdge(best, leg, cut[0], cut[1], cut[2], cut[3], cut[4], cut[5]);
}

/**
 * The smallest gap between one triangle and one leg. At one depth the gap is smallest where the
 * triangle comes closest to the line of the leg. That leaves the corners, the edges and the line
 * of those places, and for a triangle square to the leg, which lies at one depth, the crossing
 * and the points nearest to the two ends.
 */
function offerTriangle(best: Closest, leg: Leg, corners: Float32Array, o: number, nearest: NearestPoint): void {
  // The gap changes by 1 mm per millimeter at most, so the middle tells whether anything here can be closer
  const cx = (corners[o] + corners[o + 3] + corners[o + 6]) / 3;
  const cy = (corners[o + 1] + corners[o + 4] + corners[o + 7]) / 3;
  const cz = (corners[o + 2] + corners[o + 5] + corners[o + 8]) / 3;
  let reach = 0;
  for (let k = 0; k < 9; k += 3) {
    const [x, y, z] = [corners[o + k] - cx, corners[o + k + 1] - cy, corners[o + k + 2] - cz];
    reach = Math.max(reach, x * x + y * y + z * z);
  }
  if (offer(best, leg, cx, cy, cz) - Math.sqrt(reach) >= best.margin) return;
  for (let k = 0; k < 9; k += 3) {
    const n = (k + 3) % 9;
    offer(best, leg, corners[o + k], corners[o + k + 1], corners[o + k + 2]);
    offerEdge(best, leg, corners[o + k], corners[o + k + 1], corners[o + k + 2], corners[o + n], corners[o + n + 1], corners[o + n + 2]);
  }
  offerMiddle(best, leg, corners, o);
  const qx = leg.px + leg.length * leg.ax;
  const qy = leg.py + leg.length * leg.ay;
  const qz = leg.pz + leg.length * leg.az;
  const kind = segmentCrossing(corners, o, Math.fround(leg.px), Math.fround(leg.py), Math.fround(leg.pz), Math.fround(qx), Math.fround(qy), Math.fround(qz));
  if (kind !== MISSES && kind !== IN_PLANE) {
    const at = planeParameter(corners, o, leg.px, leg.py, leg.pz, qx, qy, qz);
    offer(best, leg, leg.px + at * (qx - leg.px), leg.py + at * (qy - leg.py), leg.pz + at * (qz - leg.pz));
  }
  offerNearest(best, leg, corners, o, nearest, leg.px, leg.py, leg.pz);
  offerNearest(best, leg, corners, o, nearest, qx, qy, qz);
}

/** The point of a triangle nearest to an end of a leg */
function offerNearest(best: Closest, leg: Leg, corners: Float32Array, o: number, nearest: NearestPoint, x: number, y: number, z: number): void {
  nearest.triangle = -1;
  nearest.squaredDistance = Infinity;
  nearestOnTriangle(
    x, y, z,
    corners[o], corners[o + 1], corners[o + 2],
    corners[o + 3], corners[o + 4], corners[o + 5],
    corners[o + 6], corners[o + 7], corners[o + 8],
    0, nearest,
  );
  offer(best, leg, nearest.x, nearest.y, nearest.z);
}

/** Long legs are searched in pieces, whose boxes fit more tightly */
const PIECE_MM = 8;

/**
 * Calls `visit` with the position in leaf order of every triangle that may lie closer to a box
 * than `reach()`, nearer parts of the tree first. `reach` may shrink while the search runs.
 */
function visitNear(tree: TriangleTree, box: Float64Array, reach: () => number, visit: (position: number) => void): void {
  const { bounds, firstLeaf } = tree;
  if (tree.triangleCount === 0) return;
  const gap = (node: number): number => {
    let squared = 0;
    for (let axis = 0; axis < 3; axis++) {
      const d = Math.max(0, bounds[6 * node + axis] - box[3 + axis], box[axis] - bounds[6 * node + 3 + axis]);
      squared += d * d;
    }
    return squared;
  };
  const pending = [0];
  while (pending.length > 0) {
    const node = pending.pop()!;
    const within = reach();
    if (!(within > 0)) return;
    if (gap(node) >= within * within) continue;
    if (node >= firstLeaf) {
      const end = tree.leafStart(node - firstLeaf + 1);
      for (let i = tree.leafStart(node - firstLeaf); i < end; i++) visit(i);
      continue;
    }
    const left = 2 * node + 1;
    if (gap(left) <= gap(left + 1)) pending.push(left + 1, left);
    else pending.push(left, left + 1);
  }
}

/**
 * How close a corridor comes to a surface. The corridor is the solid around the path whose
 * radius changes evenly from point to point, rounded at bends and at both ends. Every point of
 * the surface is compared with the wall beside it, so a wide entry is not judged by a narrow
 * target or the other way round. For a bare line this is the distance of the path. Inside the
 * corridor each straight step of the path counts on its own: at the inner side of a bend a point
 * can lie a little deeper than the margin says.
 */
export function corridorClearance(profile: CorridorProfile, mesh: MeshData): CorridorClearance {
  const legs = legsOf(profile);
  assertMesh(mesh);
  assertNotEmpty(mesh, 'This surface');
  const tree = treeOf(mesh);
  const { corners } = tree;
  const nearest = new NearestPoint();
  const best = new Closest();
  // The surface points nearest to the points of the path give a first bound
  for (const [x, y, z] of profile.path) {
    tree.nearest(x, y, z, nearest);
    for (const leg of legs) offer(best, leg, nearest.x, nearest.y, nearest.z);
  }
  const seen = new Uint32Array(tree.triangleCount);
  const box = new Float64Array(6);
  legs.forEach((leg, index) => {
    const pieces = Math.min(10_000, Math.max(1, Math.ceil(leg.length / PIECE_MM)));
    for (let k = 0; k < pieces; k++) {
      const from = (k / pieces) * leg.length;
      const to = k + 1 === pieces ? leg.length : ((k + 1) / pieces) * leg.length;
      box[0] = leg.px + (leg.ax > 0 ? from : to) * leg.ax;
      box[1] = leg.py + (leg.ay > 0 ? from : to) * leg.ay;
      box[2] = leg.pz + (leg.az > 0 ? from : to) * leg.az;
      box[3] = leg.px + (leg.ax > 0 ? to : from) * leg.ax;
      box[4] = leg.py + (leg.ay > 0 ? to : from) * leg.ay;
      box[5] = leg.pz + (leg.az > 0 ? to : from) * leg.az;
      // What is closer to the wall of this piece than the best place so far lies within that gap and the radius of its line
      const widest = Math.max(leg.radius + leg.slope * from, leg.radius + leg.slope * to);
      visitNear(tree, box, () => best.margin + widest, (i) => {
        if (seen[i] === index + 1) return;
        seen[i] = index + 1;
        offerTriangle(best, leg, corners, 9 * i, nearest);
      });
    }
  });
  return best.result();
}

export interface Stretch { fromMm: number; toMm: number }

/** A path against one surface, with everything the analysis of the path needs from it */
export interface CorridorAnalysis {
  near: CorridorClearance;
  /** Whether the surface encloses a volume. What lies inside an open surface cannot be told. */
  closed: boolean;
  /** Stretches of the center line inside the surface */
  inside: Stretch[];
  /** Stretches of the line `ahead` inside the surface */
  ahead: Stretch[];
}

/** One call for one surface, so that it crosses into the worker once. */
export function corridorAnalysis(profile: CorridorProfile, mesh: MeshData, ahead: Vec3[] | null): CorridorAnalysis {
  const near = corridorClearance(profile, mesh);
  const solid = closedForm(mesh);
  return {
    near,
    closed: solid !== null,
    inside: solid ? pathInside(profile.path, solid) : [],
    ahead: solid && ahead ? pathInside(ahead, solid) : [],
  };
}

// --------------------------------------------------------------------- fibers

function assertFibers(points: Float32Array, offsets: Uint32Array): void {
  let last = 0;
  for (let s = 0; s < offsets.length; s++) {
    if (offsets[s] < last) throw new GeometryError('invalid_input', 'The tract data is damaged. Load it again.');
    last = offsets[s];
  }
  if (points.length % 3 !== 0 || 3 * last > points.length) throw new GeometryError('invalid_input', 'The tract data is damaged. Load it again.');
}

export interface FiberCrossing extends CorridorClearance {
  /** Fibers that come within the corridor at the depth where they pass it */
  crossing: number;
  /** Fibers that were looked at */
  total: number;
}

/**
 * How close a corridor comes to the fibers of a tract, and how many of them pass through it.
 * The fibers are lines from each stored point to the next, and each place of a fiber is compared
 * with the wall beside it, as for a surface. Around a path thinner than `reachMm` a fiber counts
 * when it comes that close to the center line. Null for a tract without points.
 */
export function corridorFibers(profile: CorridorProfile, points: Float32Array, offsets: Uint32Array, reachMm = 0.5): FiberCrossing | null {
  const legs = legsOf(profile);
  assertFibers(points, offsets);
  const best = new Closest();
  let crossing: number;
  if (profile.radii.some((radius) => radius < reachMm)) {
    crossing = scanFibers(legsOf({ path: profile.path, radii: profile.radii.map((radius) => Math.max(radius, reachMm)) }), points, offsets, null, true);
    scanFibers(legs, points, offsets, best, false);
  } else {
    crossing = scanFibers(legs, points, offsets, best, true);
  }
  return best.margin === Infinity ? null : { ...best.result(), crossing, total: Math.max(0, offsets.length - 1) };
}

/**
 * Finds the smallest gap between the fibers and the corridor, in `best`, and counts the fibers
 * whose gap is not positive. A stretch between two stored points is only worked out where it can
 * matter: the gap changes by 1 mm per millimeter at most.
 */
function scanFibers(legs: Leg[], points: Float32Array, offsets: Uint32Array, best: Closest | null, count: boolean): number {
  const boxes = legs.map((leg) => {
    const end = [leg.px + leg.length * leg.ax, leg.py + leg.length * leg.ay, leg.pz + leg.length * leg.az];
    const start = [leg.px, leg.py, leg.pz];
    return { min: start.map((value, axis) => Math.min(value, end[axis])), max: start.map((value, axis) => Math.max(value, end[axis])), widest: Math.max(leg.radius, leg.radius + leg.slope * leg.length) };
  });
  const own = new Closest();
  const low = [0, 0, 0];
  const high = [0, 0, 0];
  let crossing = 0;
  for (let s = 0; s + 1 < offsets.length; s++) {
    const from = 3 * offsets[s];
    const to = 3 * offsets[s + 1];
    if (to <= from) continue;
    low.fill(Infinity);
    high.fill(-Infinity);
    for (let i = from; i < to; i++) {
      const axis = (i - from) % 3;
      if (points[i] < low[axis]) low[axis] = points[i];
      if (points[i] > high[axis]) high[axis] = points[i];
    }
    // No point of the fiber can be closer to the corridor than its box is
    let least = Infinity;
    for (const box of boxes) {
      let squared = 0;
      for (let axis = 0; axis < 3; axis++) {
        const d = Math.max(0, box.min[axis] - high[axis], low[axis] - box.max[axis]);
        squared += d * d;
      }
      least = Math.min(least, Math.sqrt(squared) - box.widest);
    }
    if (!(count && least <= 0) && !(best && least < best.margin)) continue;

    own.margin = Infinity;
    let before = Infinity;
    let px = 0;
    let py = 0;
    let pz = 0;
    for (let i = from; i < to; i += 3) {
      const x = points[i];
      const y = points[i + 1];
      const z = points[i + 2];
      let here = Infinity;
      for (const leg of legs) here = Math.min(here, offer(own, leg, x, y, z));
      if (i > from) {
        const length = Math.sqrt((x - px) * (x - px) + (y - py) * (y - py) + (z - pz) * (z - pz));
        const between = (before + here - length) / 2;
        const counts = count && own.margin > 0 && between <= 0;
        const closer = best !== null && between < Math.min(own.margin, best.margin);
        if (counts || closer) for (const leg of legs) offerEdge(own, leg, px, py, pz, x, y, z);
      }
      before = here;
      px = x;
      py = y;
      pz = z;
    }
    if (count && own.margin <= 0) crossing++;
    if (best && own.margin < best.margin) best.take(own);
  }
  return crossing;
}

export interface FiberClearance extends ClosestPair {
  /** Fibers that come within the asked distance of the surface, those that touch or pass it included */
  within: number;
  /** Fibers that touch the surface, pass through it or, where it is closed, lie inside it */
  through: number;
  /** Fibers that were looked at */
  total: number;
}

/**
 * How close the fibers of a tract come to a surface: the smallest distance, 0 when a fiber
 * touches the surface, passes through it or lies inside it, and how many fibers do so or come
 * within `withinMm`. The fibers are lines from each stored point to the next. `pointA` lies on a
 * fiber, `pointB` on the surface. Null for a tract without points.
 */
export function fiberClearance(points: Float32Array, offsets: Uint32Array, mesh: MeshData, withinMm: number): FiberClearance | null {
  assertFibers(points, offsets);
  assertMesh(mesh);
  assertNotEmpty(mesh, 'This surface');
  if (!(withinMm >= 0) || !Number.isFinite(withinMm)) throw new GeometryError('invalid_input', 'The distance to count fibers within is not a valid length.');
  const tree = treeOf(mesh);
  const solid = closedForm(mesh);
  const inner = solid ? treeOf(solid) : null;
  const { bounds } = tree;
  const nearest = new NearestPoint();
  const best = { squared: Infinity, a: [0, 0, 0] as Vec3, b: [0, 0, 0] as Vec3 };
  const own = { squared: Infinity, a: [0, 0, 0] as Vec3, b: [0, 0, 0] as Vec3 };
  const piece = new Float64Array(6);
  // A few points spread over the tract give a first bound
  const first = offsets.length ? 3 * offsets[0] : 0;
  const end = offsets.length ? 3 * offsets[offsets.length - 1] : 0;
  const stride = 3 * Math.max(1, Math.floor((end - first) / 3 / 256));
  for (let i = first; i < end; i += stride) {
    tree.nearest(points[i], points[i + 1], points[i + 2], nearest, Math.sqrt(best.squared));
    if (nearest.triangle < 0 || !(nearest.squaredDistance < best.squared)) continue;
    best.squared = nearest.squaredDistance;
    best.a = [points[i], points[i + 1], points[i + 2]];
    best.b = [nearest.x, nearest.y, nearest.z];
  }
  const low = [0, 0, 0];
  const high = [0, 0, 0];
  let within = 0;
  let through = 0;
  let any = false;
  for (let s = 0; s + 1 < offsets.length; s++) {
    const from = 3 * offsets[s];
    const to = 3 * offsets[s + 1];
    if (to <= from) continue;
    any = true;
    low.fill(Infinity);
    high.fill(-Infinity);
    let longest = 0;
    for (let i = from; i < to; i += 3) {
      for (let axis = 0; axis < 3; axis++) {
        if (points[i + axis] < low[axis]) low[axis] = points[i + axis];
        if (points[i + axis] > high[axis]) high[axis] = points[i + axis];
      }
      if (i > from) longest = Math.max(longest, Math.hypot(points[i] - points[i - 3], points[i + 1] - points[i - 2], points[i + 2] - points[i - 1]));
    }
    // What matters about this fiber: whether it is closer than the closest so far, or within the asked distance
    const reach = Math.max(Math.sqrt(best.squared), withinMm);
    let apart = 0;
    let enclosed = inner !== null;
    for (let axis = 0; axis < 3; axis++) {
      const d = Math.max(0, bounds[axis] - high[axis], low[axis] - bounds[3 + axis]);
      apart += d * d;
      if (low[axis] < bounds[axis] || high[axis] > bounds[3 + axis]) enclosed = false;
    }
    if (apart > reach * reach) continue;

    // Points further away than this cannot matter, also not for the stretch to the next point
    const search = reach + longest;
    own.squared = Infinity;
    let before = search;
    let hint = -1;
    for (let i = from; i < to && own.squared > 0; i += 3) {
      const x = points[i];
      const y = points[i + 1];
      const z = points[i + 2];
      tree.nearest(x, y, z, nearest, search, hint);
      let here = search;
      if (nearest.triangle >= 0) {
        hint = nearest.triangle;
        here = Math.sqrt(nearest.squaredDistance);
        if (nearest.squaredDistance < own.squared) {
          own.squared = nearest.squaredDistance;
          own.a = [x, y, z];
          own.b = [nearest.x, nearest.y, nearest.z];
        }
      }
      if (i > from && own.squared > 0) {
        const length = Math.hypot(x - points[i - 3], y - points[i - 2], z - points[i - 1]);
        // Between two points a fiber is no closer than this: the distance changes by 1 per millimeter at most
        const between = (before + here - length) / 2;
        const limit = Math.min(Math.sqrt(own.squared), reach);
        if (between <= limit) {
          piece.set([points[i - 3], points[i - 2], points[i - 1], x, y, z]);
          const bound = Math.min(own.squared, limit * limit * (1 + 1e-9) + 1e-12);
          const found = { squared: bound, a: own.a, b: own.b };
          segmentToSurface(tree, piece, found);
          if (found.squared < bound) {
            own.squared = found.squared;
            own.a = found.a;
            own.b = found.b;
          }
        }
      }
      before = here;
    }
    // A fiber that never meets a closed surface lies wholly inside or outside of it
    if (own.squared > 0 && enclosed && windingNumber(inner!, points[from], points[from + 1], points[from + 2]) !== 0) {
      own.squared = 0;
      own.a = [points[from], points[from + 1], points[from + 2]];
      own.b = own.a;
    }
    if (own.squared === 0) through++;
    if (own.squared <= withinMm * withinMm) within++;
    if (own.squared < best.squared) {
      best.squared = own.squared;
      best.a = own.a;
      best.b = own.b;
    }
  }
  if (!any) return null;
  return { distanceMm: Math.sqrt(best.squared), pointA: best.a, pointB: best.b, within, through, total: Math.max(0, offsets.length - 1) };
}

const pair = new Float64Array(6);

/**
 * Closest approach of the inside of a segment to a surface where it is closer than
 * `found.squared`; 0 where the segment passes through. The two ends of the segment are left to
 * the caller. `found.a` lies on the segment.
 */
function segmentToSurface(tree: TriangleTree, piece: Float64Array, found: { squared: number; a: Vec3; b: Vec3 }): void {
  const { corners } = tree;
  const box = new Float64Array(6);
  for (let axis = 0; axis < 3; axis++) {
    box[axis] = Math.min(piece[axis], piece[3 + axis]);
    box[3 + axis] = Math.max(piece[axis], piece[3 + axis]);
  }
  const [px, py, pz, qx, qy, qz] = piece;
  visitNear(tree, box, () => Math.sqrt(found.squared), (i) => {
    const t = 9 * i;
    const kind = segmentCrossing(corners, t, Math.fround(px), Math.fround(py), Math.fround(pz), Math.fround(qx), Math.fround(qy), Math.fround(qz));
    if (kind !== MISSES && kind !== IN_PLANE) {
      const at = planeParameter(corners, t, px, py, pz, qx, qy, qz);
      found.squared = 0;
      found.a = [px + at * (qx - px), py + at * (qy - py), pz + at * (qz - pz)];
      found.b = found.a;
      return;
    }
    for (let e = 0; e < 9; e += 3) {
      const squared = segmentDistance(piece, 0, 3, corners, t + e, t + ((e + 3) % 9), pair);
      if (squared < found.squared) {
        found.squared = squared;
        found.a = [pair[0], pair[1], pair[2]];
        found.b = [pair[3], pair[4], pair[5]];
      }
    }
  });
}

// -------------------------------------------------------------------- objects

/**
 * How two objects lie to each other. `touching`: their surfaces touch or cross. Otherwise the
 * surfaces do not meet, and either the objects lie apart or one lies within the other: `b-in-a`
 * when b, or one of its separate parts, lies inside the closed surface a, and `a-in-b` likewise.
 */
export type Relation = 'apart' | 'touching' | 'a-in-b' | 'b-in-a';

export interface SurfaceRelation extends ClosestPair {
  relation: Relation;
}

/**
 * Smallest distance between two surfaces together with how the objects lie to each other. The
 * distance alone would read as a clearance for a structure that lies wholly inside a tumor.
 * A surface with openings has no inside: nothing is said to lie within it.
 */
export function surfaceRelation(a: MeshData, b: MeshData): SurfaceRelation {
  const closest = surfaceClearance(a, b);
  if (closest.distanceMm === 0) return { ...closest, relation: 'touching' };
  if (partInside(b, a)) return { ...closest, relation: 'b-in-a' };
  if (partInside(a, b)) return { ...closest, relation: 'a-in-b' };
  return { ...closest, relation: 'apart' };
}

/** Whether a connected part of `inner` lies inside `outer`. The two must not meet: then each part lies wholly inside or outside. */
function partInside(inner: MeshData, outer: MeshData): boolean {
  const solid = closedForm(outer);
  if (!solid) return false;
  const tree = treeOf(solid);
  const merge = mergeEqualVertices(inner.positions);
  const joined = merge.count === vertexCount(inner) ? inner : applyMerge(inner, merge);
  const { count, ofVertex } = findComponents(joined.indices, vertexCount(joined));
  const asked = new Uint8Array(count);
  for (let v = 0; v < ofVertex.length; v++) {
    const part = ofVertex[v];
    if (part === NONE || asked[part]) continue;
    asked[part] = 1;
    if (windingNumber(tree, joined.positions[3 * v], joined.positions[3 * v + 1], joined.positions[3 * v + 2]) !== 0) return true;
  }
  return false;
}

// --------------------------------------------------------------------- worker

/** Served by the worker beside the geometry engine. */
export const analysisOps = {
  async corridorAnalysis(...args: Parameters<typeof corridorAnalysis>): Promise<CorridorAnalysis> {
    return corridorAnalysis(...args);
  },
  async corridorFibers(...args: Parameters<typeof corridorFibers>): Promise<FiberCrossing | null> {
    return corridorFibers(...args);
  },
  async fiberClearance(...args: Parameters<typeof fiberClearance>): Promise<FiberClearance | null> {
    return fiberClearance(...args);
  },
  async surfaceRelation(...args: Parameters<typeof surfaceRelation>): Promise<SurfaceRelation> {
    return surfaceRelation(...args);
  },
};
export type AnalysisApi = typeof analysisOps;
