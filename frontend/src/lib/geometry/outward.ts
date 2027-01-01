/** Finding surfaces that are inside out. */
import { buildEdgeTable, DisjointSets, isCollapsed, NONE } from './connectivity';
import { resolveSeams } from './junctions';
import type { MeshData, Vec3 } from './mesh';
import { splitByLabel } from './parts';
import { SolidAngle } from './solidangle';
import { doubleArea, resolutionOf } from './triangles';
import { Rows } from './winding';

export interface PartSizes {
  readonly count: number;
  /** Part of each triangle, numbered in the order of their first triangle */
  readonly ofTriangle: Uint32Array;
  /** 1 for parts without any rim */
  readonly closed: Uint8Array;
  /** Signed volume; open parts are closed with cones from the middle of their rims for this */
  readonly volume: Float64Array;
  readonly area: Float64Array;
  /** 1 for parts that share space with another one at an edge that they have in common */
  readonly sharing: Uint8Array;
}

/** Volume a surface of this area can enclose at most, as a sphere */
export const largestVolume = (area: number): number => area ** 1.5 / (6 * Math.sqrt(Math.PI));

/**
 * The pieces of a surface and their sizes. Triangles belong to one part when edges join them.
 * Solids that only touch, in a corner, along an edge or with a whole wall, are parts of their own
 * even where they share vertices, because each of them can face its own way.
 */
export function measureParts({ positions: p, indices }: MeshData, table = buildEdgeTable(indices, p.length / 3)): PartSizes {
  const { partner, sharing: shares } = resolveSeams(p, indices, table, false);
  const sets = new DisjointSets(indices.length / 3);
  for (let c = 0; c < partner.length; c++) if (partner[c] !== NONE && partner[c] > c) sets.union(Math.floor(c / 3), Math.floor(partner[c] / 3));
  const ofTriangle = new Uint32Array(indices.length / 3);
  let count = 0;
  for (let t = 0; t < ofTriangle.length; t++) {
    const first = sets.find(t);
    ofTriangle[t] = first === t ? count++ : ofTriangle[first];
  }
  const closed = new Uint8Array(count).fill(1);
  const volume = new Float64Array(count);
  const area = new Float64Array(count);
  const sharing = new Uint8Array(count);
  // where the volume is measured from: any vertex of a closed part, the middle of the rims otherwise
  const origin = new Float64Array(3 * count);
  const rims = new Uint32Array(count);
  for (let c = 0; c < indices.length; c++) {
    // where the neighbor faces the other way, the surface ends just as well
    if ((partner[c] !== NONE && indices[partner[c]] !== indices[c]) || isCollapsed(indices, c - (c % 3))) continue;
    const part = ofTriangle[Math.floor(c / 3)];
    closed[part] = 0;
    rims[part]++;
    for (let k = 0; k < 3; k++) origin[3 * part + k] += p[3 * indices[c] + k];
  }
  for (let part = 0; part < count; part++) if (rims[part] > 0) for (let k = 0; k < 3; k++) origin[3 * part + k] /= rims[part];
  for (let t = ofTriangle.length - 1; t >= 0; t--) {
    const part = ofTriangle[t];
    if (closed[part]) for (let k = 0; k < 3; k++) origin[3 * part + k] = p[3 * indices[3 * t] + k];
  }
  for (let t = 0; t < ofTriangle.length; t++) {
    const part = ofTriangle[t];
    const o = 3 * part;
    const a = 3 * indices[3 * t];
    const b = 3 * indices[3 * t + 1];
    const c = 3 * indices[3 * t + 2];
    const ax = p[a] - origin[o];
    const ay = p[a + 1] - origin[o + 1];
    const az = p[a + 2] - origin[o + 2];
    const bx = p[b] - origin[o];
    const by = p[b + 1] - origin[o + 1];
    const bz = p[b + 2] - origin[o + 2];
    const cx = p[c] - origin[o];
    const cy = p[c + 1] - origin[o + 1];
    const cz = p[c + 2] - origin[o + 2];
    volume[part] += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    area[part] += doubleArea(p, a, p, b, p, c) / 2;
    if (shares[t]) sharing[part] = 1;
  }
  return { count, ofTriangle, closed, volume, area, sharing };
}

/** Open parts have an inside only if they are bulky enough for that to mean something */
const BULKY = 0.1;

/**
 * Flags the parts that are inside out, null when there are none.
 *
 * The parts are looked at from the largest to the smallest, and each in the place where the larger
 * ones leave it once they face the right way. Outside of them and in their cavities it is a solid
 * and has to face outwards. Inside of what they enclose it is right as it is: a cavity when it
 * faces inwards, otherwise a solid that is there twice. It only turns over together with the part
 * directly around it, which keeps the cavities of a surface that is inside out as a whole.
 *
 * Open but bulky parts, such as a head that ends at the neck or the outer wall of a shell with a
 * hole in it, count like closed ones. Parts that are flat within the resolution of their
 * coordinates have no inside: the sign of their volume is rounding.
 */
export function partsInsideOut(mesh: MeshData, parts = measureParts(mesh)): Uint8Array | null {
  const { count, closed, volume, area } = parts;
  const resolution = resolutionOf(mesh.positions);
  const size = volume.map(Math.abs);
  const order: number[] = [];
  for (let part = 0; part < count; part++) if (size[part] > (closed[part] ? resolution * area[part] : BULKY * largestVolume(area[part]))) order.push(part);
  if (!order.some((part) => volume[part] < 0)) return null;
  order.sort((a, b) => size[b] - size[a] || a - b);
  const flips = new Uint8Array(count);
  const pieces = new Pieces(mesh, parts);
  order.forEach((part, i) => {
    const larger = order.slice(0, i).filter((other) => size[other] > size[part] + resolution * area[part] && pieces.canOverlap(part, other));
    // One that faces outwards stays so, unless it lies in something that turns over
    if (volume[part] > 0 && !larger.some((other) => flips[other])) return;
    const around = pieces.enclosing(part, larger, flips);
    flips[part] = around === NONE ? Number(volume[part] < 0) : flips[around];
  });
  return flips.includes(1) ? flips : null;
}

/** The same with a flag for every triangle */
export function findInsideOut(mesh: MeshData): Uint8Array | null {
  const parts = measureParts(mesh);
  const flips = partsInsideOut(mesh, parts);
  return flips && Uint8Array.from(parts.ofTriangle, (part) => flips[part]);
}

/** Points that are looked at in each part. The first few do where all of them lie in or outside of something solid */
const POINTS = 99;
const FEW = 9;
/** Multiples of these numbers modulo 1 fill the unit cube of four dimensions evenly, however many are taken (Roberts 2018) */
const STEPS = [0.8566748838545029, 0.733891856627126, 0.6287067210378087, 0.5385972572236101];

class Pieces {
  private readonly meshes: MeshData[];
  private readonly bounds: Float64Array;
  private readonly rows = new Map<number, Rows>();
  private readonly views = new Map<number, SolidAngle>();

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

  canOverlap(a: number, b: number): boolean {
    const { bounds } = this;
    for (let k = 0; k < 3; k++) if (bounds[6 * a + k] > bounds[6 * b + 3 + k] || bounds[6 * a + 3 + k] < bounds[6 * b + k]) return false;
    return true;
  }

  /**
   * The part directly around another one where that lies in something solid, NONE where it does not.
   * Cavities can reach out of a thin wall or into each other, and solids can lean on the wall of a
   * cavity. So it lies in the solid when that holds for two thirds of what is not in a cavity, and
   * for a tenth of all. `larger` is sorted by size, the largest first.
   */
  enclosing(part: number, larger: number[], flips: Uint8Array): number {
    const around = new Uint32Array(larger.length);
    const areas = this.sumsOfAreas(part);
    let solid = 0;
    let cavity = 0;
    let outside = 0;
    for (let s = 0; s < POINTS && larger.length > 0; s++) {
      if (solid + cavity + outside === FEW && (solid === FEW || outside === FEW)) break;
      const point = this.pointIn(part, areas, s);
      if (!point) continue;
      const [x, y, z] = point;
      let winding = 0;
      let isOutside = true;
      larger.forEach((other, i) => {
        const times = this.windingAt(other, x, y, z);
        if (times === 0) return;
        around[i]++;
        winding += flips[other] ? -times : times;
        isOutside = false;
      });
      if (winding > 0) solid++;
      else if (isOutside) outside++;
      else cavity++;
    }
    if (solid <= 2 * outside || 10 * solid <= solid + cavity + outside) return NONE;
    const most = around.reduce((a, b) => Math.max(a, b));
    return larger[around.findLastIndex((points) => 2 * points >= most)];
  }

  /** How often a part goes around a point, negative where it is inside out; an open one does where it covers more than half of the view */
  private windingAt(part: number, x: number, y: number, z: number): number {
    if (this.parts.closed[part]) return this.rowsOf(part).windingAt(x, y, z);
    let view = this.views.get(part);
    if (!view) this.views.set(part, (view = new SolidAngle(this.meshes[part])));
    const covered = view.at(x, y, z);
    return Math.abs(covered) > 0.5 ? Math.sign(covered) : 0;
  }

  private rowsOf(part: number): Rows {
    let rows = this.rows.get(part);
    if (!rows) this.rows.set(part, (rows = new Rows(this.meshes[part])));
    return rows;
  }

  /**
   * For each triangle of a part the area up to its end: of a closed part as rows along x see it. A side
   * that runs along them has none. Its points would all lie in that side, where it can be flush with another part.
   */
  private sumsOfAreas(part: number): Float64Array {
    const { positions: p, indices } = this.meshes[part];
    const closed = this.parts.closed[part];
    let sum = 0;
    return Float64Array.from({ length: indices.length / 3 }, (_, t) => {
      const [a, b, c] = [3 * indices[3 * t], 3 * indices[3 * t + 1], 3 * indices[3 * t + 2]];
      const seen = (p[b + 1] - p[a + 1]) * (p[c + 2] - p[a + 2]) - (p[b + 2] - p[a + 2]) * (p[c + 1] - p[a + 1]);
      return (sum += closed ? Math.abs(seen) : doubleArea(p, a, p, b, p, c));
    });
  }

  /** Point number s in the space that a closed part encloses, on the surface of an open one. Together they spread over all of it. Null where rounding takes the row past the part. */
  private pointIn(part: number, areas: Float64Array, s: number): Vec3 | null {
    const { positions: p, indices } = this.meshes[part];
    const [where, u, v, depth] = STEPS.map((step) => ((s + 0.5) * step) % 1);
    let [low, high] = [0, areas.length - 1];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (areas[middle] > where * areas[areas.length - 1]) high = middle;
      else low = middle + 1;
    }
    const [a, b, c] = [3 * indices[3 * low], 3 * indices[3 * low + 1], 3 * indices[3 * low + 2]];
    const [g, h] = u + v > 1 ? [1 - u, 1 - v] : [u, v];
    const [x, y, z] = [0, 1, 2].map((k) => p[a + k] + g * (p[b + k] - p[a + k]) + h * (p[c + k] - p[a + k]));
    if (!this.parts.closed[part]) return [x, y, z];
    const within = this.rowsOf(part).within(y, z, depth);
    return within === null ? null : [within, y, z];
  }
}
