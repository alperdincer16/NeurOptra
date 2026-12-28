/** Smoothing of whole surfaces or selected areas. */
import { countEdgeUse } from './connectivity';
import { GeometryError, type MeshTopology } from './contract';
import { vertexCount, type MeshData } from './mesh';
import { computeNormals } from './normals';
import { findSeams } from './seams';
import { topologyOf } from './topology';
import { assertMesh, assertSelection, faceFlags } from './validate';

export interface SmoothOptions {
  method: 'taubin' | 'laplacian';
  iterations: number;
  strength: number;
  faces?: Uint32Array;
}

/** Step of `laplacian` at full strength */
const FULL_STEP = 0.63;
const MAX_ITERATIONS = 500;

/**
 * `laplacian` moves every vertex towards the average of its neighbors and shrinks the shape.
 * `taubin` removes noise and keeps the size: it applies a low-pass filter to the vertex positions
 * (see `filterCoefficients`) at the cost of two averaging steps per iteration, and takes back what
 * shrank (see `takeBackShrinkage`). Measured volume change after up to 50 iterations at full
 * strength: below 0.005 % for spheres of 2,000 and 20,000 triangles and for a vessel with ten
 * edges around it, 0.02 % with only six. A winding vessel one voxel thick loses 2 % in 10 and
 * 6 % in 50 iterations.
 *
 * Rims of open surfaces are smoothed along themselves only, so holes do not grow. With `faces`,
 * only vertices whose triangles are all selected move and everything around them stays exactly
 * as it was. Strength runs from 0 to 1.
 */
export function smoothMesh(mesh: MeshData, options: SmoothOptions): MeshData {
  assertMesh(mesh);
  const { method, strength, faces } = options;
  if (!(strength >= 0 && strength <= 1)) throw new GeometryError('invalid_input', 'The smoothing strength must lie between 0 and 1.');
  if (!(options.iterations >= 0)) throw new GeometryError('invalid_input', 'The number of smoothing steps must not be negative.');
  const iterations = Math.min(MAX_ITERATIONS, Math.round(options.iterations));
  const seams = findSeams(mesh);
  const topology = topologyOf(seams ? { positions: mesh.positions, indices: mesh.indices.map((v) => seams[v]) } : mesh);
  const movable = faces ? enclosedVertices(topology, faces) : null;
  const positions = Float64Array.from(mesh.positions);
  if (strength > 0) {
    const neighbors = smoothingNeighbors(topology, movable);
    if (method === 'laplacian') {
      const step = new Float64Array(3 * neighbors.vertices.length);
      for (let i = 0; i < iterations; i++) {
        towardsNeighbors(positions, 3, neighbors, step);
        addScaled(positions, 3, neighbors.vertices, step, FULL_STEP * strength);
      }
    } else {
      for (let left = iterations; left > 0; left -= ITERATIONS_PER_PASS) {
        const coefficients = filterCoefficients(2 * Math.min(left, ITERATIONS_PER_PASS));
        const before = positions.slice();
        lowPass(positions, 3, neighbors, strength, coefficients);
        takeBackShrinkage(before, positions, topology.mesh.indices, neighbors, coefficients);
      }
    }
  }
  // The vertices keep their numbers, so all of those that lie on a seam have to follow
  if (seams) for (let v = 0; v < seams.length; v++) for (let k = 0; k < 3; k++) positions[3 * v + k] = positions[3 * seams[v] + k];
  return { positions: Float32Array.from(positions), indices: mesh.indices.slice() };
}

// ---- low-pass filter ---------------------------------------------------------------------

/** Frequencies count from 0 (constant) to 2 (zigzag). A wave of n edges has about 1 - cos(2 pi / n). */
const PASS_BAND = 0.12; // about 13 edges; a vessel with 10 edges around it lies below, too
const STOP_BAND = 0.5; // about 6 edges
const ITERATIONS_PER_PASS = 5;

/**
 * Chebyshev coefficients of the filter F(k) that multiplies each frequency k of the surface.
 * Taubin's original filter (1 - a k)(1 + b k) enlarges the shape a little with every step. This
 * one has the form 1 - k² q(k), which leaves size and position alone to first order, with q
 * fitted by least squares to keep the pass band and to remove the stop band (filter design as
 * in Taubin, Zhang and Golub 1996).
 */
export function filterCoefficients(degree: number): Float64Array {
  const cached = filters.get(degree);
  if (cached) return cached;
  const terms = degree - 1;
  const matrix = Array.from({ length: terms }, () => new Float64Array(terms + 1));
  const basis = new Float64Array(terms);
  const SAMPLES = 2000;
  for (let i = 0; i <= SAMPLES; i++) {
    const angle = (Math.PI * i) / SAMPLES;
    const k = 1 - Math.cos(angle);
    const weight = k <= PASS_BAND ? 1e5 : k >= STOP_BAND ? 1 : 0;
    const wanted = k <= PASS_BAND ? 0 : 1; // value of k² q(k)
    if (weight === 0) continue;
    for (let j = 0; j < terms; j++) basis[j] = k * k * Math.cos(j * angle);
    for (let row = 0; row < terms; row++) {
      for (let column = 0; column < terms; column++) matrix[row][column] += weight * basis[row] * basis[column];
      matrix[row][terms] += weight * basis[row] * wanted;
    }
  }
  const q = solve(matrix);
  // 1 - (1 - t)² q(t) in Chebyshev polynomials of t = 1 - k, using t T_j = (T_j+1 + T_|j-1|) / 2
  const timesOneMinusT = (series: Float64Array): Float64Array => {
    const product = new Float64Array(series.length + 1);
    for (let j = 0; j < series.length; j++) {
      product[j] += series[j];
      product[j + 1] -= series[j] / 2;
      product[Math.abs(j - 1)] -= series[j] / 2;
    }
    return product;
  };
  const coefficients = timesOneMinusT(timesOneMinusT(q)).map((value) => -value);
  coefficients[0] += 1;
  filters.set(degree, coefficients);
  return coefficients;
}

const filters = new Map<number, Float64Array>();

/** Gaussian elimination with pivoting on an augmented matrix */
function solve(rows: Float64Array[]): Float64Array {
  const n = rows.length;
  for (let i = 0; i < n; i++) {
    let pivot = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(rows[r][i]) > Math.abs(rows[pivot][i])) pivot = r;
    [rows[i], rows[pivot]] = [rows[pivot], rows[i]];
    for (let r = i + 1; r < n; r++) {
      const factor = rows[r][i] / rows[i][i];
      for (let c = i; c <= n; c++) rows[r][c] -= factor * rows[i][c];
    }
  }
  const solution = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let value = rows[i][n];
    for (let c = i + 1; c < n; c++) value -= rows[i][c] * solution[c];
    solution[i] = value / rows[i][i];
  }
  return solution;
}

/**
 * Applies the filter to `width` numbers per vertex, with the three-term recurrence of the
 * Chebyshev polynomials. Strength scales the frequencies.
 */
function lowPass(values: Float64Array, width: number, neighbors: Neighbors, strength: number, coefficients: Float64Array): void {
  const { vertices } = neighbors;
  let previous = values.slice();
  let current = values.slice();
  const step = new Float64Array(width * vertices.length);
  towardsNeighbors(current, width, neighbors, step);
  addScaled(current, width, vertices, step, strength);
  for (let i = 0; i < vertices.length; i++) {
    for (let k = width * vertices[i]; k < width * vertices[i] + width; k++) values[k] = coefficients[0] * previous[k] + coefficients[1] * current[k];
  }
  for (let j = 2; j < coefficients.length; j++) {
    towardsNeighbors(current, width, neighbors, step);
    for (let i = 0; i < vertices.length; i++) {
      for (let k = width * vertices[i], s = width * i; s < width * i + width; k++, s++) {
        const next = 2 * (current[k] + strength * step[s]) - previous[k];
        previous[k] = next;
        values[k] += coefficients[j] * next;
      }
    }
    [previous, current] = [current, previous];
  }
}

/**
 * To a filter that sees coordinates, a vessel with few points around it looks like noise, and it
 * would shrink to a line. The shift along the surface normal tells them apart: noise changes
 * from point to point, whereas shrinking goes the same way all around. This common part, found
 * with the same filter, is taken back.
 */
function takeBackShrinkage(before: Float64Array, after: Float64Array, indices: Uint32Array, neighbors: Neighbors, coefficients: Float64Array): void {
  const normals = computeNormals(Float32Array.from(before), indices);
  const shift = new Float64Array(before.length / 3);
  for (const v of neighbors.vertices) for (let k = 3 * v; k < 3 * v + 3; k++) shift[v] += (after[k] - before[k]) * normals[k];
  lowPass(shift, 1, neighbors, 1, coefficients);
  for (const v of neighbors.vertices) for (let k = 3 * v; k < 3 * v + 3; k++) after[k] -= shift[v] * normals[k];
}

/** Vertices that touch only selected triangles */
export function enclosedVertices(topology: MeshTopology, faces: Uint32Array): Uint8Array {
  assertSelection(faces);
  const { mesh } = topology;
  const selected = faceFlags(mesh, faces);
  const enclosed = new Uint8Array(vertexCount(mesh));
  for (let i = 0; i < faces.length; i++) for (let c = 3 * faces[i]; c < 3 * faces[i] + 3; c++) enclosed[mesh.indices[c]] = 1;
  for (let c = 0; c < mesh.indices.length; c++) if (!selected[(c / 3) | 0]) enclosed[mesh.indices[c]] = 0;
  if (!enclosed.includes(1)) {
    throw new GeometryError('no_selection', 'The selected area is too small: it has no point inside. Select a larger area.');
  }
  return enclosed;
}

interface Neighbors {
  /** Vertices that move */
  readonly vertices: Uint32Array;
  /** Neighbors of vertices[i] are values[offsets[i] .. offsets[i + 1]] */
  readonly offsets: Uint32Array;
  readonly values: Uint32Array;
}

/**
 * Closed lines with fewer edges stay in place, and so do lines between two fixed points with
 * half as many: nothing tells their shape from noise, and they would shrink to a point or
 * become straight, which closes small holes.
 */
const SHORTEST_LOOP = 12;

/**
 * The neighbors each vertex is averaged with. On rims and where more than two triangles meet at
 * an edge, these are only the two neighbors along that line; its ends and crossings stay fixed.
 */
function smoothingNeighbors(topology: MeshTopology, movable: Uint8Array | null): Neighbors {
  const { edges, triangleEdges, vertexNeighborOffsets, vertexNeighbors, mesh } = topology;
  const vertices = vertexCount(mesh);
  const edgeUse = countEdgeUse(mesh.indices, triangleEdges, edges.length / 2);
  const lines = new Uint32Array(vertices);
  const alongLine = new Uint32Array(2 * vertices);
  for (let e = 0; e < edgeUse.length; e++) {
    if (edgeUse[e] === 2 || edgeUse[e] === 0) continue;
    const a = edges[2 * e];
    const b = edges[2 * e + 1];
    if (lines[a] < 2) alongLine[2 * a + lines[a]] = b;
    if (lines[b] < 2) alongLine[2 * b + lines[b]] = a;
    lines[a]++;
    lines[b]++;
  }
  /** Edges from v along its line to a fixed point, or back to v, at most SHORTEST_LOOP */
  const wayAlongLine = (v: number, side: number): { edges: number; isClosed: boolean } => {
    let previous = v;
    let current = alongLine[2 * v + side];
    let edges = 1;
    for (; edges < SHORTEST_LOOP && current !== v && lines[current] === 2; edges++) {
      const next = alongLine[2 * current + (alongLine[2 * current] === previous ? 1 : 0)];
      previous = current;
      current = next;
    }
    return { edges, isClosed: current === v };
  };
  const isOnShortLine = (v: number): boolean => {
    const way = wayAlongLine(v, 0);
    return way.isClosed ? way.edges < SHORTEST_LOOP : way.edges + wayAlongLine(v, 1).edges < SHORTEST_LOOP / 2;
  };
  const moving = new Uint32Array(vertices);
  const offsets = new Uint32Array(vertices + 1);
  const values = new Uint32Array(vertexNeighbors.length);
  let count = 0;
  let filled = 0;
  for (let v = 0; v < vertices; v++) {
    const [from, to] = [vertexNeighborOffsets[v], vertexNeighborOffsets[v + 1]];
    if (from === to || (movable && !movable[v]) || (lines[v] !== 0 && (lines[v] !== 2 || isOnShortLine(v)))) continue;
    if (lines[v] === 2) {
      values[filled++] = alongLine[2 * v];
      values[filled++] = alongLine[2 * v + 1];
    } else {
      for (let i = from; i < to; i++) values[filled++] = vertexNeighbors[i];
    }
    moving[count++] = v;
    offsets[count] = filled;
  }
  return { vertices: moving.subarray(0, count), offsets, values };
}

/** Writes the difference between the average of its neighbors and each moving vertex to `step` */
function towardsNeighbors(values: Float64Array, width: number, { vertices, offsets, values: list }: Neighbors, step: Float64Array): void {
  for (let i = 0; i < vertices.length; i++) {
    const from = offsets[i];
    const to = offsets[i + 1];
    for (let k = 0; k < width; k++) {
      let sum = 0;
      for (let n = from; n < to; n++) sum += values[width * list[n] + k];
      step[width * i + k] = sum / (to - from) - values[width * vertices[i] + k];
    }
  }
}

function addScaled(values: Float64Array, width: number, vertices: Uint32Array, step: Float64Array, amount: number): void {
  for (let i = 0; i < vertices.length; i++) {
    for (let k = 0; k < width; k++) values[width * vertices[i] + k] += amount * step[width * i + k];
  }
}
