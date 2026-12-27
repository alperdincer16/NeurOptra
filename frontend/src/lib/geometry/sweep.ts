/** Moving a region of a surface and closing the gap with side walls; shared by extrude and thicken. */
import { componentVolumes } from './audit';
import { GrowingIndices, GrowingPoints } from './buffers';
import { buildEdgeTable, DisjointSets, findComponents, isCollapsed, nextCorner, NONE, type EdgeTable } from './connectivity';
import { vertexCount, type MeshData } from './mesh';
import { squaredLength } from './triangles';

/** A selected part of a surface whose vertices are about to move */
export class Region {
  readonly mesh: MeshData;
  readonly selected: Uint8Array;
  readonly table: EdgeTable;
  /** Selected triangles on each edge */
  readonly use: Uint32Array;
  /**
   * Moving point of every corner of a selected triangle; NONE for the others. A vertex where the
   * region touches itself in one point becomes several moving points, one per fan of triangles.
   */
  readonly pointOf: Uint32Array;
  readonly pointCount: number;
  /** Vertex each moving point starts from */
  readonly origin: Uint32Array;

  /** `flags` has one byte per triangle. Triangles that use a vertex twice are left out. */
  constructor(mesh: MeshData, flags: Uint8Array) {
    const kept = new GrowingIndices(mesh.indices.length);
    const selected = new Uint8Array(flags.length);
    for (let c = 0; c < mesh.indices.length; c += 3) {
      if (isCollapsed(mesh.indices, c)) continue;
      selected[kept.length / 3] = flags[c / 3];
      kept.push3(mesh.indices[c], mesh.indices[c + 1], mesh.indices[c + 2]);
    }
    const indices = kept.finish();
    this.mesh = { positions: mesh.positions, indices };
    this.selected = selected.subarray(0, indices.length / 3);
    this.table = buildEdgeTable(indices, vertexCount(mesh));

    const { cornerEdges, edgeUse } = this.table;
    this.use = new Uint32Array(edgeUse.length);
    const sets = new DisjointSets(indices.length);
    const first = new Uint32Array(edgeUse.length).fill(NONE);
    for (let c = 0; c < indices.length; c++) {
      if (!this.selected[(c / 3) | 0]) continue;
      const edge = cornerEdges[c];
      this.use[edge]++;
      const other = first[edge];
      if (other === NONE) {
        first[edge] = c;
        continue;
      }
      const sameWay = indices[other] === indices[c];
      sets.union(c, sameWay ? other : nextCorner(other));
      sets.union(nextCorner(c), sameWay ? nextCorner(other) : other);
    }
    this.pointOf = new Uint32Array(indices.length).fill(NONE);
    const origin = new GrowingIndices(vertexCount(mesh));
    const pointOfRoot = new Uint32Array(indices.length).fill(NONE);
    for (let c = 0; c < indices.length; c++) {
      if (!this.selected[(c / 3) | 0]) continue;
      const root = sets.find(c);
      if (pointOfRoot[root] === NONE) pointOfRoot[root] = origin.push(indices[c]);
      this.pointOf[c] = pointOfRoot[root];
    }
    this.pointCount = origin.length;
    this.origin = origin.finish();
  }

  /**
   * Displacement per moving point that shifts the adjoining selected faces outwards by one
   * millimeter: longer than one where faces meet at an angle, but at most two.
   */
  unitOffsets(): Float64Array {
    const { mesh: { positions, indices }, selected, pointOf } = this;
    const normals = new Float64Array(3 * this.pointCount);
    const faceNormal = new Float64Array(3);
    const forEachCorner = (visit: (point: number, angle: number) => void): void => {
      for (let c = 0; c < indices.length; c += 3) {
        if (!selected[c / 3] || !unitNormal(positions, 3 * indices[c], 3 * indices[c + 1], 3 * indices[c + 2], faceNormal)) continue;
        for (let k = 0; k < 3; k++) {
          visit(pointOf[c + k], angleAt(positions, 3 * indices[c + k], 3 * indices[c + ((k + 1) % 3)], 3 * indices[c + ((k + 2) % 3)]));
        }
      }
    };
    forEachCorner((point, angle) => {
      for (let k = 0; k < 3; k++) normals[3 * point + k] += angle * faceNormal[k];
    });
    for (let p = 0; p < normals.length; p += 3) {
      const length = Math.hypot(normals[p], normals[p + 1], normals[p + 2]);
      for (let k = p; k < p + 3; k++) normals[k] = length > 1e-12 ? normals[k] / length : 0;
    }
    const alignment = new Float64Array(this.pointCount);
    const angles = new Float64Array(this.pointCount);
    forEachCorner((point, angle) => {
      const p = 3 * point;
      alignment[point] += angle * (normals[p] * faceNormal[0] + normals[p + 1] * faceNormal[1] + normals[p + 2] * faceNormal[2]);
      angles[point] += angle;
    });
    for (let point = 0; point < this.pointCount; point++) {
      const scale = 1 / Math.max(0.5, alignment[point] / (angles[point] || 1));
      for (let k = 3 * point; k < 3 * point + 3; k++) normals[k] *= scale;
    }
    return normals;
  }

  /** Mean length of the edges in the region's outline, or of all its edges when it has no outline of any length */
  private outlineStep(): number {
    const { edges } = this.table;
    let sum = 0;
    let count = 0;
    for (const wanted of [1, 2]) {
      for (let e = 0; e < this.use.length; e++) {
        if (this.use[e] !== wanted) continue;
        sum += Math.sqrt(squaredLength(this.mesh.positions, 3 * edges[2 * e], this.mesh.positions, 3 * edges[2 * e + 1]));
        count++;
      }
      if (sum > 0) break;
    }
    return sum > 0 ? sum / count : 1;
  }

  /**
   * The surface after moving the region by `offsets` (xyz per moving point), with walls between
   * its old and new outline. The walls get as many rows of triangles as keeps these well shaped.
   * `keepsBase` tells for a triangle whether its connected piece also keeps the region at its old
   * place, so that the space passed over becomes a solid. `pointOfVertex` names the moving point
   * that each vertex of the result follows, or NONE. Unused vertices are left in.
   */
  sweep(offsets: Float64Array, keepsBase: (triangle: number) => boolean): { mesh: MeshData; pointOfVertex: Uint32Array } {
    const { mesh: { positions, indices }, selected, pointOf, origin, table, use } = this;
    const points = new GrowingPoints(positions.length / 3 + this.pointCount);
    const pointOfVertex = new GrowingIndices(positions.length / 3 + this.pointCount);
    for (let v = 0; v < positions.length; v += 3) {
      points.push(positions[v], positions[v + 1], positions[v + 2]);
      pointOfVertex.push(NONE);
    }
    let longest = 0;
    for (let p = 0; p < offsets.length; p += 3) longest = Math.max(longest, Math.hypot(offsets[p], offsets[p + 1], offsets[p + 2]));
    const rows = Math.min(64, Math.max(1, Math.round(longest / this.outlineStep())));

    // Vertex of a moving point after `row` rows; the base of further fans at one vertex is separate
    const baseOf = new Uint32Array(this.pointCount);
    const ladder = new Uint32Array(this.pointCount).fill(NONE); // first of rows 1 .. rows - 1
    const top = new Uint32Array(this.pointCount);
    const baseTaken = new Uint8Array(positions.length / 3);
    const at = (point: number, row: number): number => {
      const [v, o] = [3 * origin[point], 3 * point];
      const s = row / rows;
      pointOfVertex.push(row === 0 ? NONE : point);
      return points.push(positions[v] + s * offsets[o], positions[v + 1] + s * offsets[o + 1], positions[v + 2] + s * offsets[o + 2]);
    };
    const splitBase = new Uint8Array(this.pointCount);
    for (let c = 0; c < indices.length; c++) if (pointOf[c] !== NONE && keepsBase((c / 3) | 0)) splitBase[pointOf[c]] = 1;
    for (let point = 0; point < this.pointCount; point++) {
      top[point] = at(point, rows);
      const v = origin[point];
      baseOf[point] = splitBase[point] && baseTaken[v] ? at(point, 0) : v;
      baseTaken[v] = 1;
    }
    const vertexAt = (point: number, row: number): number => {
      if (row === 0) return baseOf[point];
      if (row === rows) return top[point];
      if (ladder[point] === NONE) {
        ladder[point] = at(point, 1);
        for (let r = 2; r < rows; r++) at(point, r);
      }
      return ladder[point] + row - 1;
    };

    const out = new GrowingIndices(2 * indices.length);
    // Triangles of pieces with a base, and the original piece of each
    const solid = new GrowingIndices(1024);
    const pieceOf = new GrowingIndices(1024);
    const { count: pieces, ofTriangle } = findComponents(indices, positions.length / 3);
    for (let c = 0; c < indices.length; c += 3) {
      if (!selected[c / 3]) {
        out.push3(indices[c], indices[c + 1], indices[c + 2]);
        continue;
      }
      const base = keepsBase(c / 3);
      const target = base ? solid : out;
      const corners = [pointOf[c], pointOf[c + 1], pointOf[c + 2]];
      target.push3(top[corners[0]], top[corners[1]], top[corners[2]]);
      if (base) solid.push3(baseOf[corners[0]], baseOf[corners[2]], baseOf[corners[1]]);
      for (let k = 0; k < 3; k++) {
        if (use[table.cornerEdges[c + k]] !== 1) continue;
        const [a, b] = [corners[k], corners[(k + 1) % 3]];
        for (let row = 0; row < rows; row++) {
          const [a0, b0, a1, b1] = [vertexAt(a, row), vertexAt(b, row), vertexAt(a, row + 1), vertexAt(b, row + 1)];
          if (squaredLength(points.data, 3 * a0, points.data, 3 * b1) <= squaredLength(points.data, 3 * b0, points.data, 3 * a1)) {
            target.push3(a0, b0, b1);
            target.push3(a0, b1, a1);
          } else {
            target.push3(a0, b0, a1);
            target.push3(b0, b1, a1);
          }
        }
      }
      while (3 * pieceOf.length < solid.length) pieceOf.push(ofTriangle[c / 3]);
    }
    const finished = points.finish();
    const solids = solid.finish();
    // The new solids are inside out when the region moved behind its old place
    const volumes = componentVolumes({ positions: finished, indices: solids }, pieceOf.finish(), pieces);
    for (let c = 0; c < solids.length; c += 3) {
      const inverted = volumes[pieceOf.data[c / 3]] < 0;
      out.push3(solids[c], solids[c + (inverted ? 2 : 1)], solids[c + (inverted ? 1 : 2)]);
    }
    return { mesh: { positions: finished, indices: out.finish() }, pointOfVertex: pointOfVertex.finish() };
  }
}

function unitNormal(p: Float32Array, a: number, b: number, c: number, out: Float64Array): boolean {
  const ux = p[b] - p[a];
  const uy = p[b + 1] - p[a + 1];
  const uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a];
  const vy = p[c + 1] - p[a + 1];
  const vz = p[c + 2] - p[a + 2];
  const x = uy * vz - uz * vy;
  const y = uz * vx - ux * vz;
  const z = ux * vy - uy * vx;
  const length = Math.sqrt(x * x + y * y + z * z);
  if (!(length > 0)) return false;
  out[0] = x / length;
  out[1] = y / length;
  out[2] = z / length;
  return true;
}

function angleAt(p: Float32Array, a: number, b: number, c: number): number {
  const ux = p[b] - p[a];
  const uy = p[b + 1] - p[a + 1];
  const uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a];
  const vy = p[c + 1] - p[a + 1];
  const vz = p[c + 2] - p[a + 2];
  const x = uy * vz - uz * vy;
  const y = uz * vx - ux * vz;
  const z = ux * vy - uy * vx;
  return Math.atan2(Math.sqrt(x * x + y * y + z * z), ux * vx + uy * vy + uz * vz);
}
