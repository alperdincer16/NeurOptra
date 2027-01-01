/** Where the sum over the parts of a surface is not the space inside it. */
import { signedVolume } from './audit';
import { treeOf, type TriangleTree } from './bvh';
import { windingNumber } from './intersections';
import { boundsOf, type MeshData, type Vec3 } from './mesh';
import { findInsideOut, type PartSizes } from './outward';
import { splitByLabel, turnTriangles } from './parts';
import { windingOnGrid } from './winding';

/** What the sum over the parts of a surface counts wrongly. The space inside is that sum less the first and plus the others. */
export interface Miscount {
  /** Counts more than once: what solids share, or have inside them once more. What two of them share counts once, what three share twice. */
  readonly doubleMm3: number;
  /** Is subtracted without being there: what cavities share, or what one of them has outside of the solid around it */
  readonly missingMm3: number;
  /** Is subtracted instead of added, because parts are inside out. Nothing in a surface that is so as a whole: its volume is right */
  readonly insideOutMm3: number;
}

/** Points along the longest side of the grid: 1.3 mm apart on a skull, 0.2 mm on a tumor of 3 cm */
const POINTS = 160;
/** The grid is turned by 0.6 rad about two axes. A wall that lies square to it would pass whole planes of points at once. */
const [COS, SIN] = [Math.cos(0.6), Math.sin(0.6)];

/**
 * What the sum over the parts of a closed surface counts wrongly as its volume. Cavities within a
 * solid, folds and parts that only touch count rightly.
 *
 * Overlaps are found by counting points of a grid, so they are estimates: less than 1 % off where
 * the overlap is many points wide, while one of a few cubic millimeters can be missed in a structure
 * as large as a head. Crossing triangles would not tell: a solid inside another one has none, and a
 * surface can cross itself in one spot without enclosing anything twice.
 */
export function miscountedVolume(closed: MeshData): Miscount {
  const found = countPoints(closed);
  // Less than nothing is enclosed where cavities overlap, but also in parts that are inside out
  const insideOut = found.missingMm3 > 0 ? findInsideOut(closed) : null;
  if (!insideOut) return { ...found, insideOutMm3: 0 };
  const turned = { positions: closed.positions, indices: turnTriangles(closed.indices, insideOut) };
  return { ...countPoints(turned), insideOutMm3: Math.abs(signedVolume(turned)) - Math.abs(signedVolume(closed)) };
}

/**
 * Whether each part is a solid or a cavity of its own. Parts that share space and edges are told
 * apart by the order of their triangles. In a file with another order two of them can be taken for
 * one that runs into itself, or a cavity for a piece of a solid beside it. Then no volume and no edit
 * would be right.
 */
export const areToldApart = (closed: MeshData, parts: PartSizes): boolean =>
  !parts.sharing.includes(1) || splitByLabel(closed, parts).every((part, i) => {
    if (!parts.sharing[i]) return true;
    const { doubleMm3, missingMm3 } = countPoints(part);
    return doubleMm3 + missingMm3 <= Math.abs(parts.volume[i]) / 10_000;
  });

/** 1 for a surface that faces outwards as a whole, -1 for one that is inside out */
const facing = new WeakMap<MeshData, number>();
/** Surfaces with their parts that are inside out turned; null when there are none */
const upright = new WeakMap<MeshData, TriangleTree | null>();
/**
 * Whether a point lies inside of a closed surface. What a cavity has outside of the solid around it is not inside.
 * A part that is inside out has an inside all the same.
 */
export function isInside(closed: MeshData, x: number, y: number, z: number): boolean {
  if (!facing.has(closed)) facing.set(closed, signedVolume(closed) < 0 ? -1 : 1);
  const times = facing.get(closed)! * windingNumber(treeOf(closed), x, y, z);
  if (times >= 0) return times > 0;
  let tree = upright.get(closed);
  if (tree === undefined) {
    const insideOut = findInsideOut(closed);
    upright.set(closed, (tree = insideOut && treeOf({ positions: closed.positions, indices: turnTriangles(closed.indices, insideOut) })));
  }
  return tree !== null && windingNumber(tree, x, y, z) > 0;
}

function countPoints(closed: MeshData): Omit<Miscount, 'insideOutMm3'> {
  const { positions: p, indices } = closed;
  const points = new Float64Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    const y = SIN * p[i] + COS * p[i + 1];
    points[i] = COS * p[i] - SIN * p[i + 1];
    points[i + 1] = COS * y - SIN * p[i + 2];
    points[i + 2] = SIN * y + COS * p[i + 2];
  }
  const { min, max } = boundsOf({ positions: points });
  const size = max.map((value, axis) => value - min[axis]);
  if (!size.every((length) => length > 0)) return { doubleMm3: 0, missingMm3: 0 };
  const longest = Math.max(...size);
  const dims = size.map((length) => Math.ceil((POINTS * length) / longest)) as Vec3;
  // Each point stands for the cell around it
  for (let i = 0; i < points.length; i++) points[i] = ((points[i] - min[i % 3]) * dims[i % 3]) / size[i % 3] - 0.5;
  const winding = windingOnGrid(points, indices, dims);
  // In a surface that is inside out as a whole, everything is counted downwards
  const outwards = signedVolume(closed) > 0 ? 1 : -1;
  let double = 0;
  let missing = 0;
  for (let i = 0; i < winding.length; i++) {
    const times = outwards * winding[i];
    if (times > 1) double += times - 1;
    else if (times < 0) missing -= times;
  }
  const cell = (size[0] * size[1] * size[2]) / winding.length;
  return { doubleMm3: double * cell, missingMm3: missing * cell };
}
