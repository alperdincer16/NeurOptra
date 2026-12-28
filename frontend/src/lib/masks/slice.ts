/**
 * How a slice plane lies in a voxel grid, and which voxels the tools take that work on the slice
 * in view. Pure functions; positions are millimetres in the case world, matrices column-major.
 */
import { cross, dot, norm, normalize, sub, transformPoint, type Vec3 } from '@/lib/vec';
import type { Axis } from './ops';

/** Placement of a voxel grid in the world, as the workstation's `Grid` has it. */
export interface VoxelGrid { dims: Vec3; worldFromVoxel: number[]; voxelFromWorld: number[] }
/** Voxel box, `max` exclusive. */
export interface VoxelBox { min: Vec3; max: Vec3 }
/** Voxels to set or clear: those of the box for which `has` holds. */
export interface VoxelSet { box: VoxelBox; has: (i: number, j: number, k: number) => boolean }

const AXES: Axis[] = [0, 1, 2];
/** World step from a voxel to its neighbor along an axis. */
const step = (worldFromVoxel: readonly number[], axis: Axis): Vec3 => [worldFromVoxel[axis * 4], worldFromVoxel[axis * 4 + 1], worldFromVoxel[axis * 4 + 2]];
/** How many voxels along an axis a millimetre in each world direction is. */
const perMm = (voxelFromWorld: readonly number[], axis: Axis): Vec3 => [voxelFromWorld[axis], voxelFromWorld[4 + axis], voxelFromWorld[8 + axis]];
/** The voxel index a position falls into. A position exactly between two voxels goes to the higher one, and rounding noise in the ninth digit has no say in that. */
const nearest = (q: number): number => Math.floor(Math.round(q * 1e6) / 1e6 + 0.5);
/** Below this many voxels of drift across the whole image a plane counts as lying in a voxel layer. */
const IN_LAYER = 1e-3;

/**
 * The axis along which the voxel layers are stacked that lie most nearly parallel to a plane.
 * Directions are compared, not steps: the long side of an anisotropic voxel has no say.
 */
export function layerAxis(worldFromVoxel: readonly number[], normal: Vec3): Axis {
  const across = AXES.map((axis) => {
    const s = step(worldFromVoxel, axis);
    return Math.abs(dot(s, normal)) / (norm(s) || 1);
  });
  return across.indexOf(Math.max(...across)) as Axis;
}

/** The one layer of voxels nearest to a plane: exactly one voxel in every line of voxels that crosses it. */
export interface SliceLayer {
  /** The lines of voxels run along this axis */
  axis: Axis;
  /** Index along `axis` of the layer's voxel in the line through voxel (i, j, k) */
  at: (i: number, j: number, k: number) => number;
  /** Half the thickness of the layer across the plane in mm */
  halfMm: number;
  /** Voxels along `axis` by which the plane leaves a voxel layer from one corner of the image to the opposite one */
  drift: number;
}

/**
 * The voxels a tool works on that acts on "this slice". The lines run along the voxel axis whose
 * step leads farthest across the plane: then neighboring lines never differ by more than one voxel
 * and the layer has no gaps, however the plane is tilted. A plane that lies in a voxel layer gets
 * that layer as a whole, also when it lies exactly between two.
 */
export function sliceLayer(grid: VoxelGrid, through: Vec3, normal: Vec3): SliceLayer {
  const m = grid.worldFromVoxel;
  const across = AXES.map((axis) => dot(step(m, axis), normal));
  const axis = AXES.reduce((best, a) => (Math.abs(across[a]) > Math.abs(across[best]) ? a : best), 0 as Axis);
  const [b, c] = AXES.filter((a) => a !== axis);
  // Along the line through voxel (b, c) the plane is met at index q0 + qb·b + qc·c.
  const q0 = -dot([m[12] - through[0], m[13] - through[1], m[14] - through[2]], normal) / across[axis];
  const qb = -across[b] / across[axis];
  const qc = -across[c] / across[axis];
  const drift = Math.abs(qb) * (grid.dims[b] - 1) + Math.abs(qc) * (grid.dims[c] - 1);
  let at: SliceLayer['at'];
  if (drift < IN_LAYER) {
    const index = nearest(q0 + (qb * (grid.dims[b] - 1) + qc * (grid.dims[c] - 1)) / 2);
    at = () => index;
  } else if (axis === 0) at = (_i, j, k) => nearest(q0 + qb * j + qc * k);
  else if (axis === 1) at = (i, _j, k) => nearest(q0 + qb * i + qc * k);
  else at = (i, j) => nearest(q0 + qb * i + qc * j);
  return { axis, at, halfMm: Math.abs(across[axis]) / 2, drift };
}

/** Box of voxels around positions given in voxel coordinates, with a reach in mm; for a layer only as deep as the layer. */
function boxAround(grid: VoxelGrid, voxels: Vec3[], reachMm: number, layer: SliceLayer | null, normal: Vec3 | null): VoxelBox {
  const min: Vec3 = [0, 0, 0];
  const max: Vec3 = [0, 0, 0];
  for (const a of AXES) {
    const scale = perMm(grid.voxelFromWorld, a);
    // A voxel of the layer may lie half its thickness off the plane; seen along the normal it is elsewhere by this much.
    const reach = reachMm * norm(scale) + (layer && normal ? layer.halfMm * Math.abs(dot(scale, normal)) : 0);
    min[a] = Math.max(0, Math.floor(Math.min(...voxels.map((v) => v[a])) - reach - 1));
    max[a] = Math.min(grid.dims[a], Math.ceil(Math.max(...voxels.map((v) => v[a])) + reach + 2));
  }
  if (layer && max[0] > min[0] && max[1] > min[1] && max[2] > min[2]) {
    // The index of the layer changes evenly from line to line, so it is lowest and highest at the corners.
    let low = Infinity;
    let high = -Infinity;
    for (const i of [min[0], max[0] - 1]) for (const j of [min[1], max[1] - 1]) for (const k of [min[2], max[2] - 1]) {
      const index = layer.at(i, j, k);
      low = Math.min(low, index);
      high = Math.max(high, index);
    }
    min[layer.axis] = Math.max(0, low);
    max[layer.axis] = Math.min(grid.dims[layer.axis], high + 1);
  }
  return { min, max };
}

/** The voxel of the layer nearest to a plane that a point of the plane lies over: what a click on the slice means. */
export function voxelOnSlice(grid: VoxelGrid, point: Vec3, normal: Vec3): Vec3 {
  const layer = sliceLayer(grid, point, normal);
  const voxel = transformPoint(grid.voxelFromWorld, point).map(nearest) as Vec3;
  voxel[layer.axis] = layer.at(voxel[0], voxel[1], voxel[2]);
  return voxel;
}

/**
 * Whether the stretch p + t·d of a line, with t in `part`, enters the cell of one voxel along one
 * axis; `part` is narrowed to where it does. A position belongs to one cell only.
 */
function enters(p: number, d: number, cell: number, part: [number, number]): boolean {
  const low = cell - 0.5 - p;
  const high = cell + 0.5 - p;
  if (Math.abs(d) < 1e-12) return low <= 0 && high > 0;
  part[0] = Math.max(part[0], Math.min(low / d, high / d));
  part[1] = Math.min(part[1], Math.max(low / d, high / d));
  // A cell the stretch only touches at one of its ends is not entered.
  return part[0] < part[1];
}

/**
 * Voxels a round brush takes while the pointer moves from one position to the next. With a `normal`
 * it is a disc on that slice: of the layer nearest to the plane, the voxels whose center, seen along
 * the normal, lies under the disc. Without one it is a ball. The voxels the pointer itself passes
 * over are always taken, so that a brush thinner than a voxel still paints where it is.
 */
export function brushVoxels(grid: VoxelGrid, from: Vec3, to: Vec3, radiusMm: number, normal: Vec3 | null): VoxelSet {
  const m = grid.worldFromVoxel;
  const start = transformPoint(grid.voxelFromWorld, from);
  const end = transformPoint(grid.voxelFromWorld, to);
  const move = sub(end, start);
  const line = sub(to, from);
  const length2 = Math.max(1e-9, dot(line, line));
  const r2 = radiusMm * radiusMm;
  const layer = normal ? sliceLayer(grid, from, normal) : null;
  const part: [number, number] = [0, 1];
  const has = (i: number, j: number, k: number): boolean => {
    if (layer && (layer.axis === 0 ? i : layer.axis === 1 ? j : k) !== layer.at(i, j, k)) return false;
    const x = m[0] * i + m[4] * j + m[8] * k + m[12] - from[0];
    const y = m[1] * i + m[5] * j + m[9] * k + m[13] - from[1];
    const z = m[2] * i + m[6] * j + m[10] * k + m[14] - from[2];
    const t = Math.min(1, Math.max(0, (x * line[0] + y * line[1] + z * line[2]) / length2));
    const dx = x - line[0] * t;
    const dy = y - line[1] * t;
    const dz = z - line[2] * t;
    let d2 = dx * dx + dy * dy + dz * dz;
    if (normal) {
      const h = dx * normal[0] + dy * normal[1] + dz * normal[2];
      d2 -= h * h;
    }
    if (d2 <= r2) return true;
    // Under the pointer: the line of voxels (for the ball: the voxel) that the stroke passes through.
    part[0] = 0;
    part[1] = 1;
    return (layer?.axis === 0 || enters(start[0], move[0], i, part)) && (layer?.axis === 1 || enters(start[1], move[1], j, part)) && (layer?.axis === 2 || enters(start[2], move[2], k, part));
  };
  return { box: boxAround(grid, [start, end], radiusMm, layer, normal), has };
}

/** Voxels of the layer nearest to a plane whose centers, seen along the normal, lie inside an outline drawn on that plane. */
export function outlineVoxels(grid: VoxelGrid, points: Vec3[], plane: { right: Vec3; up: Vec3; normal: Vec3 }): VoxelSet {
  const m = grid.worldFromVoxel;
  const { right, up, normal } = plane;
  const base = points[0];
  const polygon = points.map((q) => [dot(sub(q, base), right), dot(sub(q, base), up)]);
  const layer = sliceLayer(grid, base, normal);
  const has = (i: number, j: number, k: number): boolean => {
    if ((layer.axis === 0 ? i : layer.axis === 1 ? j : k) !== layer.at(i, j, k)) return false;
    const x = m[0] * i + m[4] * j + m[8] * k + m[12] - base[0];
    const y = m[1] * i + m[5] * j + m[9] * k + m[13] - base[1];
    const z = m[2] * i + m[6] * j + m[10] * k + m[14] - base[2];
    const u = x * right[0] + y * right[1] + z * right[2];
    const v = x * up[0] + y * up[1] + z * up[2];
    let inside = false;
    for (let a = 0, b = polygon.length - 1; a < polygon.length; b = a++) {
      const [ua, va] = polygon[a];
      const [ub, vb] = polygon[b];
      if (va > v !== vb > v && u < ((ub - ua) * (v - va)) / (vb - va) + ua) inside = !inside;
    }
    return inside;
  };
  return { box: boxAround(grid, points.map((q) => transformPoint(grid.voxelFromWorld, q)), 0, layer, normal), has };
}

/**
 * How planes with this normal lie to the layers of voxels: the axis the layers are stacked along,
 * by how many voxels along it such a plane leaves a layer from one corner of the image to the
 * opposite one, and whether the planes lie in the layers. Only then is what a tool sets on "this
 * slice" one layer for certain: on a plane that leaves its layer, even by a little, the nearest
 * voxels belong to the next layer from where the plane comes closer to that one.
 */
export function layerDrift(grid: VoxelGrid, normal: Vec3): { axis: Axis; voxels: number; inLayers: boolean } {
  const { axis, drift } = sliceLayer(grid, [0, 0, 0], normal);
  return { axis, voxels: drift, inLayers: drift < IN_LAYER };
}

/**
 * Directions of right, anterior and superior that follow the voxel grid: slices with these axes show
 * whole voxel layers. On a sheared grid three planes at right angles cannot all do that; the slices
 * across the world axis `exact` (0 sagittal, 1 coronal, 2 axial) do, the others come as close as possible.
 */
export function gridAxes(worldFromVoxel: readonly number[], exact: Axis = 2): [Vec3, Vec3, Vec3] {
  const unit = AXES.map((axis) => normalize(step(worldFromVoxel, axis)));
  // Every world direction gets the voxel axis that runs along it most nearly, each axis once.
  const orders: [Axis, Axis, Axis][] = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const fit = (order: [Axis, Axis, Axis]) => order.reduce<number>((sum, axis, world) => sum + Math.abs(unit[axis][world]), 0);
  const order = orders.reduce((best, candidate) => (fit(candidate) > fit(best) ? candidate : best));
  const along = order.map((axis, world): Vec3 => (unit[axis][world] < 0 ? [-unit[axis][0], -unit[axis][1], -unit[axis][2]] : unit[axis]));
  const u = ((exact + 1) % 3) as Axis;
  const v = ((exact + 2) % 3) as Axis;
  const axes: [Vec3, Vec3, Vec3] = [along[0], along[1], along[2]];
  axes[exact] = normalize(cross(along[u], along[v]));
  axes[v] = cross(axes[exact], along[u]);
  // Adding zero turns a negative zero into a plain one.
  return axes.map((axis) => axis.map((value) => value + 0)) as [Vec3, Vec3, Vec3];
}

/** Center of the voxel a position falls into, or of the nearest one inside the image. Slices through it that follow the grid lie in the middle of their layers. */
export function voxelCenterNear(grid: VoxelGrid, position: Vec3): Vec3 {
  const voxel = transformPoint(grid.voxelFromWorld, position).map((q, axis) => Math.min(grid.dims[axis] - 1, Math.max(0, nearest(q)))) as Vec3;
  return transformPoint(grid.worldFromVoxel, voxel);
}
