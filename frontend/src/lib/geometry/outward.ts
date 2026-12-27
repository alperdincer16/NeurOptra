/** Finding surfaces that are inside out. */
import { TriangleTree } from './bvh';
import { buildEdgeTable, findComponents, type Components } from './connectivity';
import { windingNumber } from './intersections';
import type { MeshData } from './mesh';
import { splitByLabel } from './separate';
import { doubleArea } from './triangles';

export interface PartSizes extends Components {
  /** 1 for parts without any rim */
  readonly closed: Uint8Array;
  /** Signed volume; open parts are closed with cones from the middle of their rims for this */
  readonly volume: Float64Array;
  readonly area: Float64Array;
}

/** Volume a surface of this area can enclose at most, as a sphere */
export const largestVolume = (area: number): number => area ** 1.5 / (6 * Math.sqrt(Math.PI));

export function measureParts({ positions: p, indices }: MeshData): PartSizes {
  const vertices = p.length / 3;
  const parts = findComponents(indices, vertices);
  const { count, ofTriangle } = parts;
  const closed = new Uint8Array(count).fill(1);
  const volume = new Float64Array(count);
  const area = new Float64Array(count);
  const { cornerEdges, edgeUse, edges } = buildEdgeTable(indices, vertices);
  const balance = new Int32Array(edgeUse.length);
  for (let c = 0; c < indices.length; c++) balance[cornerEdges[c]] += indices[c] === edges[2 * cornerEdges[c]] ? 1 : -1;
  // where the volume is measured from: any vertex of a closed part, the middle of the rims otherwise
  const origin = new Float64Array(3 * count);
  const rims = new Uint32Array(count);
  for (let c = 0; c < indices.length; c++) {
    if (balance[cornerEdges[c]] === 0) continue;
    const part = ofTriangle[Math.floor(c / 3)];
    if (rims[part]++ === 0) {
      closed[part] = 0;
      origin.fill(0, 3 * part, 3 * part + 3);
    }
    for (let k = 0; k < 3; k++) origin[3 * part + k] += p[3 * indices[c] + k];
  }
  for (let t = ofTriangle.length - 1; t >= 0; t--) {
    const part = ofTriangle[t];
    if (closed[part]) for (let k = 0; k < 3; k++) origin[3 * part + k] = p[3 * indices[3 * t] + k];
  }
  for (let part = 0; part < count; part++) if (rims[part] > 0) for (let k = 0; k < 3; k++) origin[3 * part + k] /= rims[part];
  for (let t = 0; t < ofTriangle.length; t++) {
    const part = ofTriangle[t];
    const [a, b, c] = [3 * indices[3 * t], 3 * indices[3 * t + 1], 3 * indices[3 * t + 2]];
    const [x, y, z] = [origin[3 * part], origin[3 * part + 1], origin[3 * part + 2]];
    const [ax, ay, az] = [p[a] - x, p[a + 1] - y, p[a + 2] - z];
    const [bx, by, bz] = [p[b] - x, p[b + 1] - y, p[b + 2] - z];
    const [cx, cy, cz] = [p[c] - x, p[c + 1] - y, p[c + 2] - z];
    volume[part] += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    area[part] += doubleArea(p, a, p, b, p, c) / 2;
  }
  return { ...parts, closed, volume, area };
}

/** Open parts count as inside out only if they are bulky enough for that to mean something */
const BULKY = 0.1;

/**
 * Flags the triangles of parts that are inside out: closed parts with a negative volume that no
 * other part surrounds, together with everything inside them, and open but bulky parts such as a
 * head that ends at the neck. A negative part inside another one is a cavity and right as it is.
 */
export function findInsideOut(mesh: MeshData): Uint8Array | null {
  const parts = measureParts(mesh);
  const { count, ofTriangle, closed, volume, area } = parts;
  const flips = new Uint8Array(count);
  const negative: number[] = [];
  for (let part = 0; part < count; part++) {
    if (!(volume[part] < 0)) continue;
    if (closed[part]) negative.push(part);
    else if (-volume[part] > BULKY * largestVolume(area[part])) flips[part] = 1;
  }
  if (negative.length > 0) {
    const pieces = new Pieces(mesh, parts);
    for (const part of negative) {
      if (pieces.surrounding(part)) continue;
      flips[part] = 1;
      for (const other of pieces.inside(part)) flips[other] = 1;
    }
  }
  if (!flips.includes(1)) return null;
  return Uint8Array.from(ofTriangle, (part) => flips[part]);
}

class Pieces {
  private readonly meshes: MeshData[];
  private readonly trees = new Map<number, TriangleTree>();
  private readonly bounds: Float64Array;

  constructor(mesh: MeshData, private readonly parts: PartSizes) {
    this.meshes = splitByLabel(mesh, parts);
    this.bounds = new Float64Array(6 * parts.count);
    this.meshes.forEach(({ positions }, part) => {
      for (let axis = 0; axis < 3; axis++) {
        let low = Infinity;
        let high = -Infinity;
        for (let i = axis; i < positions.length; i += 3) {
          if (positions[i] < low) low = positions[i];
          if (positions[i] > high) high = positions[i];
        }
        this.bounds[6 * part + axis] = low;
        this.bounds[6 * part + 3 + axis] = high;
      }
    });
  }

  private isInside(inner: number, outer: number): boolean {
    const { bounds, parts, meshes } = this;
    if (inner === outer || !parts.closed[outer] || Math.abs(parts.volume[outer]) <= Math.abs(parts.volume[inner])) return false;
    for (let k = 0; k < 3; k++) {
      if (bounds[6 * inner + k] < bounds[6 * outer + k] || bounds[6 * inner + 3 + k] > bounds[6 * outer + 3 + k]) return false;
    }
    let tree = this.trees.get(outer);
    if (!tree) this.trees.set(outer, (tree = new TriangleTree(meshes[outer])));
    const p = meshes[inner].positions;
    return windingNumber(tree, p[0], p[1], p[2]) !== 0;
  }

  surrounding(part: number): boolean {
    for (let other = 0; other < this.parts.count; other++) if (this.isInside(part, other)) return true;
    return false;
  }

  inside(part: number): number[] {
    const found: number[] = [];
    for (let other = 0; other < this.parts.count; other++) if (this.parts.closed[other] && this.isInside(other, part)) found.push(other);
    return found;
  }
}
