/** What a line meets of a surface. */
import type { MeshData } from './mesh';
import { measureParts, type PartSizes } from './outward';

const known = new WeakMap<MeshData, PartSizes>();
/** `measureParts`, worked out once for each surface */
export function partsOf(mesh: MeshData): PartSizes {
  let parts = known.get(mesh);
  if (!parts) known.set(mesh, (parts = measureParts(mesh)));
  return parts;
}

/** Where a line meets a triangle */
export interface Hit {
  distance: number;
  /** Number of the triangle */
  face: number;
  /** The line comes from the inside */
  back: boolean;
}
/** Triangles that a line meets less than this apart, in mm, lie in the same place */
const SAME_PLACE_MM = 1e-5;

/**
 * Each wall once. `hits` is all that a line meets of a surface, nearest first. Through an edge or a corner it meets
 * several triangles, which are one wall. Walls that two parts have in the same place are two: a bone can have its
 * outer table as a part of its own.
 */
export function wallsAmong<T extends Hit>(mesh: MeshData, hits: T[]): T[] {
  const isSamePlace = hits.map(({ distance }, i) => i > 0 && distance - hits[i - 1].distance < SAME_PLACE_MM);
  if (!isSamePlace.includes(true)) return hits;
  const { ofTriangle } = partsOf(mesh);
  const met = new Set<number>();
  return hits.filter(({ face, back }, i) => {
    if (!isSamePlace[i]) met.clear();
    const wall = 2 * ofTriangle[face] + Number(back);
    return !met.has(wall) && met.add(wall);
  });
}
