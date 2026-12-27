/** Giving a patch of a surface the smoothest shape that fits its surroundings. */
import { NONE } from './connectivity';
import type { HalfedgeMesh } from './halfedge';
import { CholeskySolver, type SparseMatrix } from './sparse';

/**
 * Moves all vertices with free = 1. A `membrane` has the smallest area, like a soap film. A
 * `plate` bends as little as possible, at its fixed neighbors, too, so that it continues the
 * slope of the surface around it. Both are exact solutions for the angles of the present shape,
 * so two or three rounds settle.
 */
export function fairPatch(surface: HalfedgeMesh, free: Uint8Array, like: 'membrane' | 'plate'): void {
  const system = new PatchSystem(surface, free);
  if (system.unknowns.length > 0) system.solve(like === 'plate');
}

/** Cotangents beyond this belong to triangles so thin that their direction means nothing */
const LARGEST_COTANGENT = 20;
const SMALLEST_WEIGHT = 0.02;

class PatchSystem {
  readonly unknowns: number[] = [];
  /** Number of each vertex among the unknowns, -1 if fixed */
  private readonly number: Int32Array;
  /** Neighbors with their weights, in compressed rows by slot; unknowns first, then the fixed vertices next to them */
  private readonly start: number[] = [0];
  private readonly neighbor: number[] = [];
  private readonly weight: number[] = [];
  private readonly area: number[] = [];
  private readonly slot: Int32Array;

  constructor(private readonly surface: HalfedgeMesh, free: Uint8Array) {
    const vertices = surface.vertexSlots;
    this.number = new Int32Array(vertices).fill(-1);
    this.slot = new Int32Array(vertices).fill(-1);
    for (let v = 0; v < vertices; v++) {
      if (!free[v] || surface.out[v] === NONE || surface.isRim(v)) continue;
      this.number[v] = this.unknowns.length;
      this.slot[v] = this.unknowns.length;
      this.unknowns.push(v);
    }
    for (const v of this.unknowns) this.addRow(v);
    const beside: number[] = [];
    for (const w of this.neighbor) {
      if (this.slot[w] >= 0) continue;
      this.slot[w] = this.unknowns.length + beside.length;
      beside.push(w);
    }
    for (const w of beside) this.addRow(w);
  }

  /** Cotangent weights of the edges around a vertex */
  private addRow(v: number): void {
    const { surface } = this;
    const start = surface.out[v];
    let area = 0;
    if (!surface.isRim(v)) {
      let h = start;
      do {
        const weight = (this.cotangent(h) + this.cotangent(surface.twin[h])) / 2;
        this.neighbor.push(surface.to(h));
        this.weight.push(Math.max(SMALLEST_WEIGHT, weight));
        area += this.areaOf(h) / 3;
        h = surface.turn(h);
      } while (h !== start);
    }
    this.start.push(this.neighbor.length);
    this.area.push(area);
  }

  /** Of the angle opposite the half-edge */
  private cotangent(h: number): number {
    const p = this.surface.positions;
    const [a, b, c] = [3 * this.surface.from[h], 3 * this.surface.to(h), 3 * this.surface.apex(h)];
    const [ux, uy, uz] = [p[a] - p[c], p[a + 1] - p[c + 1], p[a + 2] - p[c + 2]];
    const [vx, vy, vz] = [p[b] - p[c], p[b + 1] - p[c + 1], p[b + 2] - p[c + 2]];
    const sine = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
    const cosine = ux * vx + uy * vy + uz * vz;
    if (Math.abs(cosine) >= LARGEST_COTANGENT * sine) return cosine > 0 ? LARGEST_COTANGENT : -LARGEST_COTANGENT;
    return cosine / sine;
  }

  private areaOf(h: number): number {
    const p = this.surface.positions;
    const [a, b, c] = [3 * this.surface.from[h], 3 * this.surface.to(h), 3 * this.surface.apex(h)];
    const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    return Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
  }

  solve(isPlate: boolean): void {
    const { unknowns, number, start, neighbor, weight, area, slot } = this;
    const { positions: p } = this.surface;
    const size = unknowns.length;
    const rowStart = new Uint32Array(size + 1);
    const column: number[] = [];
    const value: number[] = [];
    const right = [new Float64Array(size), new Float64Array(size), new Float64Array(size)];
    const position = new Int32Array(size).fill(-1);
    /** Adds an entry of the row of unknown i, or moves it to the right side when the other vertex is fixed */
    const add = (i: number, vertex: number, amount: number): void => {
      const j = number[vertex];
      if (j < 0) {
        for (let k = 0; k < 3; k++) right[k][i] -= amount * p[3 * vertex + k];
      } else if (position[j] < rowStart[i]) {
        position[j] = column.length;
        column.push(j);
        value.push(amount);
      } else {
        value[position[j]] += amount;
      }
    };
    /** Adds `factor` times the curvature at the vertex in slot s */
    const addCurvature = (i: number, vertex: number, s: number, factor: number): void => {
      let sum = 0;
      for (let q = start[s]; q < start[s + 1]; q++) {
        add(i, neighbor[q], factor * weight[q]);
        sum += weight[q];
      }
      add(i, vertex, -factor * sum);
    };
    let mean = 0;
    for (let i = 0; i < size; i++) mean += area[i] / size;
    for (let i = 0; i < size; i++) {
      rowStart[i] = column.length;
      if (!isPlate) {
        addCurvature(i, unknowns[i], i, -1);
        continue;
      }
      // the plate energy is the sum of squared curvatures divided by the area of the vertex
      let sum = 0;
      for (let q = start[i]; q < start[i + 1]; q++) {
        const s = slot[neighbor[q]];
        sum += weight[q];
        if (area[s] > 0) addCurvature(i, neighbor[q], s, (weight[q] * mean) / Math.max(area[s], 1e-3 * mean));
      }
      addCurvature(i, unknowns[i], i, (-sum * mean) / Math.max(area[i], 1e-3 * mean));
    }
    rowStart[size] = column.length;

    const points = new Float64Array(3 * size);
    for (let i = 0; i < size; i++) for (let k = 0; k < 3; k++) points[3 * i + k] = p[3 * unknowns[i] + k];
    const matrix: SparseMatrix = { start: rowStart, column: Uint32Array.from(column), value: Float64Array.from(value) };
    const solver = new CholeskySolver(matrix, points);
    for (let k = 0; k < 3; k++) {
      const solution = solver.solve(right[k]);
      for (let i = 0; i < size; i++) p[3 * unknowns[i] + k] = solution[i];
    }
  }
}
