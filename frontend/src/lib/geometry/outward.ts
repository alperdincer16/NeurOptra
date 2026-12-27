/** Finding surfaces that are inside out. */
import { TriangleTree } from './bvh';
import { buildEdgeTable, findComponents, type Components } from './connectivity';
import { windingNumber } from './intersections';
import type { MeshData } from './mesh';
import { splitByLabel } from './separate';
import { SolidAngle } from './solidangle';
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

/** Open parts have an inside only if they are bulky enough for that to mean something */
const BULKY = 0.1;

/**
 * Flags the triangles of parts that are inside out: parts with a negative volume that no other
 * part surrounds, together with everything inside them. A negative part inside another one is a
 * cavity and right as it is. Open but bulky parts, such as a head that ends at the neck or the
 * outer wall of a shell with a hole in it, count like closed ones.
 */
export function findInsideOut(mesh: MeshData): Uint8Array | null {
  const parts = measureParts(mesh);
  const { count, ofTriangle, closed, volume, area } = parts;
  const hasInside = Uint8Array.from(closed, (isClosed, part) => (isClosed || Math.abs(volume[part]) > BULKY * largestVolume(area[part]) ? 1 : 0));
  const negative: number[] = [];
  for (let part = 0; part < count; part++) if (hasInside[part] && volume[part] < 0) negative.push(part);
  if (negative.length === 0) return null;
  const flips = new Uint8Array(count);
  const pieces = new Pieces(mesh, parts, hasInside);
  for (const part of negative) {
    if (pieces.isSurrounded(part)) continue;
    flips[part] = 1;
    for (const other of pieces.within(part)) flips[other] = 1;
  }
  if (!flips.includes(1)) return null;
  return Uint8Array.from(ofTriangle, (part) => flips[part]);
}

/** Points of a part that are tested for lying inside another one; most of them decide */
const SAMPLES = 9;

class Pieces {
  private readonly meshes: MeshData[];
  private readonly tests = new Map<number, (x: number, y: number, z: number) => boolean>();
  private readonly bounds: Float64Array;

  constructor(mesh: MeshData, private readonly parts: PartSizes, private readonly hasInside: Uint8Array) {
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
    if (inner === outer || !this.hasInside[outer] || Math.abs(parts.volume[outer]) <= Math.abs(parts.volume[inner])) return false;
    for (let k = 0; k < 3; k++) {
      const [low, high] = [bounds[6 * outer + k], bounds[6 * outer + 3 + k]];
      // through a hole of an open part, others can stick out
      if (parts.closed[outer] ? bounds[6 * inner + k] < low || bounds[6 * inner + 3 + k] > high : bounds[6 * inner + 3 + k] < low || bounds[6 * inner + k] > high) return false;
    }
    const surrounds = this.testFor(outer);
    const { positions } = meshes[inner];
    let votes = 0;
    for (let s = 0; s < SAMPLES; s++) {
      const v = 3 * Math.floor(((s + 0.5) / SAMPLES) * (positions.length / 3));
      if (surrounds(positions[v], positions[v + 1], positions[v + 2])) votes++;
    }
    return 2 * votes > SAMPLES;
  }

  /** Whether a part surrounds a point; an open one does where it covers more than half of the view */
  private testFor(part: number): (x: number, y: number, z: number) => boolean {
    let test = this.tests.get(part);
    if (!test) {
      if (this.parts.closed[part]) {
        const tree = new TriangleTree(this.meshes[part]);
        test = (x, y, z) => windingNumber(tree, x, y, z) !== 0;
      } else {
        const view = new SolidAngle(this.meshes[part]);
        test = (x, y, z) => Math.abs(view.at(x, y, z)) > 0.5;
      }
      this.tests.set(part, test);
    }
    return test;
  }

  isSurrounded(part: number): boolean {
    for (let other = 0; other < this.parts.count; other++) if (this.isInside(part, other)) return true;
    return false;
  }

  /** The parts with an inside of their own that lie in this one */
  within(part: number): number[] {
    const found: number[] = [];
    for (let other = 0; other < this.parts.count; other++) if (this.hasInside[other] && this.isInside(other, part)) found.push(other);
    return found;
  }
}
