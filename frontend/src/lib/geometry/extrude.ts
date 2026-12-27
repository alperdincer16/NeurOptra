/** Pulling faces out of a surface, and giving a surface a thickness. */
import { auditEdges } from './audit';
import { NearestPoint, TriangleTree } from './bvh';
import { findComponents, NONE } from './connectivity';
import { GeometryError } from './contract';
import { removeDegenerates } from './degenerate';
import { countSelfIntersections } from './intersections';
import { triangleCount, vertexCount, type MeshData, type Vec3 } from './mesh';
import { compactMesh } from './parts';
import { Region } from './sweep';
import { assertMesh, assertNotEmpty, assertPoint, assertPositive, assertSelection, faceFlags, plural } from './validate';

export interface ExtrudeOptions {
  faces: Uint32Array;
  distanceMm: number;
  direction?: Vec3;
}

/**
 * Moves the selected faces by `distanceMm`, along `direction` or, without it, along their own
 * normals so that every face shifts by that distance, and connects them to the rest with walls.
 * Negative distances push inwards. A closed surface stays closed. When a whole open sheet is
 * selected, it becomes a solid plate. The result can run into other parts of the surface; it is
 * not cut there.
 */
export function extrudeFaces(mesh: MeshData, { faces, distanceMm, direction }: ExtrudeOptions): MeshData {
  assertMesh(mesh);
  assertSelection(faces);
  if (!Number.isFinite(distanceMm) || distanceMm === 0) {
    throw new GeometryError('invalid_input', 'The distance must not be zero.');
  }
  const region = new Region(mesh, faceFlags(mesh, faces));
  let offsets: Float64Array;
  if (direction) {
    assertPoint(direction, 'The direction');
    const length = Math.hypot(...direction);
    if (!(length > 1e-12)) throw new GeometryError('invalid_input', 'The direction has no length.');
    offsets = Float64Array.from({ length: 3 * region.pointCount }, (_, i) => (direction[i % 3] / length) * distanceMm);
  } else {
    offsets = region.unitOffsets().map((value) => value * distanceMm);
  }
  const { mesh: result } = region.sweep(offsets, wholeOpenPieces(region));
  return removeDegenerates(compactMesh(result.positions, result.indices)).mesh;
}

/** Whether the connected piece of a triangle is open and completely selected */
function wholeOpenPieces({ mesh, selected, table }: Region): (triangle: number) => boolean {
  const { count, ofTriangle } = findComponents(mesh.indices, vertexCount(mesh));
  const complete = new Uint8Array(count).fill(1);
  const open = new Uint8Array(count);
  for (let c = 0; c < mesh.indices.length; c++) {
    const triangle = (c / 3) | 0;
    if (!selected[triangle]) complete[ofTriangle[triangle]] = 0;
    if (table.edgeUse[table.cornerEdges[c]] === 1) open[ofTriangle[triangle]] = 1;
  }
  return (triangle) => complete[ofTriangle[triangle]] === 1 && open[ofTriangle[triangle]] === 1;
}

/** Part of the free depth that a sheet may fill where the surface bends or folds too tightly */
const DEPTH_MARGIN = 0.8;
const MAX_CORRECTIONS = 12;

/**
 * Turns a surface into a solid sheet: the surface itself is the outer side and stays exactly as
 * it is, the inner side runs `thicknessMm` behind it, and walls close the rims. A closed surface
 * becomes a hollow shell.
 *
 * Where a groove or a tight bend leaves less room than the thickness, the sheet is thinner there
 * instead of passing through itself.
 */
export function thickenSurface(mesh: MeshData, { thicknessMm }: { thicknessMm: number }): MeshData {
  assertMesh(mesh);
  assertNotEmpty(mesh, 'This surface');
  assertPositive(thicknessMm, 'The thickness');
  const region = new Region(mesh, new Uint8Array(triangleCount(mesh)).fill(1));
  const audit = auditEdges(region.mesh.indices, region.table);
  if (audit.nonManifold > 0 || audit.misoriented > 0) {
    const places = plural(audit.nonManifold + audit.misoriented, 'place');
    throw new GeometryError('invalid_input', `The sides of this surface are not clear in ${places}. Use Repair first.`);
  }
  const directions = region.unitOffsets();
  const depth = freeDepth(region, directions, thicknessMm);
  const offsets = new Float64Array(directions.length);
  const tolerated = countSelfIntersections(new TriangleTree(region.mesh));
  for (let round = 0; ; round++) {
    for (let i = 0; i < offsets.length; i++) offsets[i] = -directions[i] * depth[(i / 3) | 0];
    const { mesh: sheet, pointOfVertex } = region.sweep(offsets, () => true);
    // Where the sheet still meets itself, its inner side moves up a little
    const affected = new Set<number>();
    const meetings = countSelfIntersections(new TriangleTree(sheet), (s, t) => {
      for (const triangle of [s, t]) for (let c = 3 * triangle; c < 3 * triangle + 3; c++) affected.add(pointOfVertex[sheet.indices[c]]);
    });
    affected.delete(NONE);
    if (meetings <= tolerated || affected.size === 0 || round === MAX_CORRECTIONS) {
      return removeDegenerates(compactMesh(sheet.positions, sheet.indices)).mesh;
    }
    for (const point of affected) depth[point] *= 0.7;
  }
}

/** Largest depth up to `wanted` at which each point stays farther from all other parts of the surface than from its own */
function freeDepth(region: Region, directions: Float64Array, wanted: number): Float64Array {
  const { mesh: { positions }, origin, pointCount } = region;
  const tree = new TriangleTree(region.mesh);
  const nearest = new NearestPoint();
  const depth = new Float64Array(pointCount).fill(wanted);
  for (let point = 0; point < pointCount; point++) {
    const v = 3 * origin[point];
    const o = 3 * point;
    const isFree = (d: number): boolean => {
      tree.nearest(positions[v] - d * directions[o], positions[v + 1] - d * directions[o + 1], positions[v + 2] - d * directions[o + 2], nearest, DEPTH_MARGIN * d);
      return nearest.triangle < 0;
    };
    if (isFree(wanted)) continue;
    let low = 0;
    let high = wanted;
    for (let step = 0; step < 7; step++) {
      const middle = (low + high) / 2;
      if (isFree(middle)) low = middle;
      else high = middle;
    }
    depth[point] = DEPTH_MARGIN * low;
  }
  // Even out the transition: no point may be much deeper than its neighbors allow
  const { indices } = region.mesh;
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (let c = 0; c < indices.length; c++) {
      const a = region.pointOf[c];
      const b = region.pointOf[c % 3 === 2 ? c - 2 : c + 1];
      const [p, q] = [3 * origin[a], 3 * origin[b]];
      const length = Math.hypot(positions[p] - positions[q], positions[p + 1] - positions[q + 1], positions[p + 2] - positions[q + 2]);
      const [low, high] = depth[a] < depth[b] ? [a, b] : [b, a];
      if (depth[high] > depth[low] + length) {
        depth[high] = depth[low] + length;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return depth;
}
