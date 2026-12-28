/**
 * How a slice plane lies in a voxel grid, and which voxels the tools take that work on the slice
 * in view. Pure functions; positions are millimetres in the case world, matrices column-major.
 */
import { along, cross, dot, norm, normalize, sub, transformPoint, type Vec3 } from '@/lib/vec';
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

/** The layer of voxels nearest to a plane: exactly one voxel in every line of voxels that crosses it. */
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
 * The layer of voxels nearest to a plane. The lines run along the voxel axis whose step leads
 * farthest across the plane. A plane that lies in a voxel layer gets that layer as a whole, also
 * when it lies exactly between two. Any other plane shows more than this layer: see `sliceVoxels`.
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

/** A plane that touches the cell of a voxel at an edge or a corner does not cut it. This share of the cell counts as touching. */
const TOUCH = 1e-6;
/** The voxels a slice shows. */
interface SliceVoxels {
  normal: Vec3;
  /** The layer the plane lies in; null when it cuts through the layers */
  layer: SliceLayer | null;
  /** The centers of the voxels it shows lie no farther from the plane than this */
  reachMm: number;
  /** The center of a voxel, in mm from the point the plane goes through. Null for a voxel the slice does not show. The same array every time. */
  center: (i: number, j: number, k: number) => Vec3 | null;
}

/** Centers of voxels in mm from a point. The same array every time. */
function centers({ worldFromVoxel: m }: VoxelGrid, from: Vec3): (i: number, j: number, k: number) => Vec3 {
  const at: Vec3 = [0, 0, 0];
  return (i, j, k) => {
    at[0] = m[0] * i + m[4] * j + m[8] * k + m[12] - from[0];
    at[1] = m[1] * i + m[5] * j + m[9] * k + m[13] - from[1];
    at[2] = m[2] * i + m[6] * j + m[10] * k + m[14] - from[2];
    return at;
  };
}

/**
 * The voxels a tool works on that acts on "this slice": those that the slice shows. A pane shows at
 * every point the voxel whose cell the point lies in, as the mask shader does. A plane that lies in
 * a layer of voxels shows that layer. Any other plane shows a part of every cell it cuts, of
 * neighboring layers too. A voxel counts where its center is, seen along the normal: at the border
 * of what is drawn this can be half a voxel away from the part that is seen, as on a straight slice.
 * Going by that part would make a structure too large that is outlined on slice after slice, because
 * each of them shows another part of a long voxel, and one of these parts is soon inside.
 */
function sliceVoxels(grid: VoxelGrid, through: Vec3, normal: Vec3): SliceVoxels {
  const layer = sliceLayer(grid, through, normal);
  const center = centers(grid, through);
  if (layer.drift < IN_LAYER) return { normal, layer, reachMm: layer.halfMm, center: (i, j, k) => ((layer.axis === 0 ? i : layer.axis === 1 ? j : k) === layer.at(i, j, k) ? center(i, j, k) : null) };
  const reachMm = AXES.reduce<number>((sum, axis) => sum + Math.abs(dot(step(grid.worldFromVoxel, axis), normal)) / 2, 0) * (1 - TOUCH);
  return {
    normal, layer: null, reachMm,
    center(i, j, k) {
      const at = center(i, j, k);
      return Math.abs(dot(at, normal)) <= reachMm ? at : null;
    },
  };
}

/** Box of the voxels a tool can take around some positions, with a reach in mm; for a slice only as deep as what it shows. */
function boxAround(grid: VoxelGrid, positions: Vec3[], reachMm: number, slice: SliceVoxels | null): VoxelBox {
  const voxels = positions.map((position) => transformPoint(grid.voxelFromWorld, position));
  const layer = slice?.layer;
  const min: Vec3 = [0, 0, 0];
  const max: Vec3 = [0, 0, 0];
  for (const a of AXES) {
    const rate = perMm(grid.voxelFromWorld, a);
    const depth = slice ? dot(rate, slice.normal) : 0;
    // A center lies within `reachMm` seen along the normal, and off the plane by no more than those of the voxels the slice shows.
    const reach = reachMm * Math.sqrt(Math.max(0, dot(rate, rate) - depth * depth)) + (slice ? slice.reachMm * Math.abs(depth) : 0);
    min[a] = Math.max(0, Math.floor(Math.min(...voxels.map((v) => v[a])) - reach - 1));
    max[a] = Math.min(grid.dims[a], Math.ceil(Math.max(...voxels.map((v) => v[a])) + reach + 2));
  }
  if (layer) {
    const index = layer.at(0, 0, 0);
    min[layer.axis] = Math.max(0, index);
    max[layer.axis] = Math.min(grid.dims[layer.axis], index + 1);
  }
  return { min, max };
}

/** The voxel that a slice shows at a point of it: what a click there means. */
export function voxelOnSlice(grid: VoxelGrid, point: Vec3, normal: Vec3): Vec3 {
  const layer = sliceLayer(grid, point, normal);
  const voxel = transformPoint(grid.voxelFromWorld, point).map(nearest) as Vec3;
  if (layer.drift < IN_LAYER) voxel[layer.axis] = layer.at(voxel[0], voxel[1], voxel[2]);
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
 * it is a disc on that slice: of the voxels the slice shows, those whose centers lie under the disc.
 * Without one it is a ball. The voxels the pointer itself passes over are always taken, so that a
 * brush thinner than a voxel still paints where it is.
 */
export function brushVoxels(grid: VoxelGrid, from: Vec3, to: Vec3, radiusMm: number, normal: Vec3 | null): VoxelSet {
  const start = transformPoint(grid.voxelFromWorld, from);
  const move = sub(transformPoint(grid.voxelFromWorld, to), start);
  const line = sub(to, from);
  const length2 = Math.max(1e-9, dot(line, line));
  const r2 = radiusMm * radiusMm;
  const slice = normal ? sliceVoxels(grid, from, normal) : null;
  const layer = slice?.layer;
  const place = slice?.center ?? centers(grid, from);
  const part: [number, number] = [0, 1];
  const has = (i: number, j: number, k: number): boolean => {
    const at = place(i, j, k);
    if (!at) return false;
    const t = Math.min(1, Math.max(0, (at[0] * line[0] + at[1] * line[1] + at[2] * line[2]) / length2));
    const dx = at[0] - line[0] * t;
    const dy = at[1] - line[1] * t;
    const dz = at[2] - line[2] * t;
    let d2 = dx * dx + dy * dy + dz * dz;
    if (normal) {
      const h = dx * normal[0] + dy * normal[1] + dz * normal[2];
      d2 -= h * h;
    }
    if (d2 <= r2) return true;
    // Under the pointer: the voxel, or on a layer the line of voxels across it, that the stroke passes through.
    part[0] = 0;
    part[1] = 1;
    return (layer?.axis === 0 || enters(start[0], move[0], i, part)) && (layer?.axis === 1 || enters(start[1], move[1], j, part)) && (layer?.axis === 2 || enters(start[2], move[2], k, part));
  };
  return { box: boxAround(grid, [from, to], radiusMm, slice), has };
}

/**
 * Of the voxels a slice shows, those whose centers lie inside an outline. The slice is the one in
 * view, through `center`; an outline drawn on others counts as it looks from there.
 */
export function outlineVoxels(grid: VoxelGrid, points: Vec3[], plane: { right: Vec3; up: Vec3; normal: Vec3; center?: Vec3 }): VoxelSet {
  const { right, up, normal, center = points[0] } = plane;
  const polygon = points.map((q) => [dot(sub(q, center), right), dot(sub(q, center), up)]);
  const slice = sliceVoxels(grid, center, normal);
  const has = (i: number, j: number, k: number): boolean => {
    const at = slice.center(i, j, k);
    if (!at) return false;
    const u = at[0] * right[0] + at[1] * right[1] + at[2] * right[2];
    const v = at[0] * up[0] + at[1] * up[1] + at[2] * up[2];
    let inside = false;
    for (let a = 0, b = polygon.length - 1; a < polygon.length; b = a++) {
      const [ua, va] = polygon[a];
      const [ub, vb] = polygon[b];
      if (va > v !== vb > v && u < ((ub - ua) * (v - va)) / (vb - va) + ua) inside = !inside;
    }
    return inside;
  };
  return { box: boxAround(grid, points.map((q) => along(q, normal, dot(sub(center, q), normal))), 0, slice), has };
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
