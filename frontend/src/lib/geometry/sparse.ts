/**
 * Exact solution of sparse symmetric positive definite systems on surfaces: Cholesky
 * factorization, up-looking as in Davis, "Direct Methods for Sparse Linear Systems" (2006).
 */

/** A square matrix in compressed rows with both of its halves stored */
export interface SparseMatrix {
  /** Row r occupies start[r] .. start[r + 1] */
  readonly start: Uint32Array;
  readonly column: Uint32Array;
  readonly value: Float64Array;
}

export class CholeskySolver {
  /** Unknown that is eliminated k-th */
  private readonly order: Uint32Array;
  /** The factor in compressed columns, the diagonal first */
  private readonly start: Uint32Array;
  private readonly row: Uint32Array;
  private readonly value: Float64Array;

  /** `points` holds the place of each unknown (xyz); distant unknowns are eliminated independently, which keeps the factor sparse */
  constructor(matrix: SparseMatrix, points: Float64Array) {
    const size = matrix.start.length - 1;
    const order = nestedDissection(matrix, points);
    const place = new Uint32Array(size);
    for (let k = 0; k < size; k++) place[order[k]] = k;
    const parent = eliminationTree(matrix, order, place);
    const pattern = new RowPattern(matrix, order, place, parent);

    const start = new Uint32Array(size + 1);
    for (let k = 0; k < size; k++) {
      start[k + 1]++;
      for (let p = pattern.find(k, k); p < size; p++) start[pattern.stack[p] + 1]++;
    }
    for (let k = 0; k < size; k++) start[k + 1] += start[k];

    const row = new Uint32Array(start[size]);
    const value = new Float64Array(start[size]);
    const end = start.slice(0, size);
    const work = new Float64Array(size);
    for (let k = 0; k < size; k++) {
      const top = pattern.find(k, k + size);
      const r = order[k];
      for (let p = matrix.start[r]; p < matrix.start[r + 1]; p++) {
        const i = place[matrix.column[p]];
        if (i <= k) work[i] += matrix.value[p];
      }
      let diagonal = work[k];
      work[k] = 0;
      for (let p = top; p < size; p++) {
        const i = pattern.stack[p];
        const factor = work[i] / value[start[i]];
        work[i] = 0;
        const last = end[i];
        for (let q = start[i] + 1; q < last; q++) work[row[q]] -= value[q] * factor;
        diagonal -= factor * factor;
        row[last] = k;
        value[last] = factor;
        end[i]++;
      }
      if (!(diagonal > 0)) throw new RangeError('The matrix is not positive definite');
      row[end[k]] = k;
      value[end[k]++] = Math.sqrt(diagonal);
    }
    this.order = order;
    this.start = start;
    this.row = row;
    this.value = value;
  }

  solve(right: Float64Array): Float64Array {
    const { order, start, row, value } = this;
    const size = order.length;
    const x = new Float64Array(size);
    for (let k = 0; k < size; k++) x[k] = right[order[k]];
    for (let k = 0; k < size; k++) {
      const known = (x[k] /= value[start[k]]);
      for (let p = start[k] + 1; p < start[k + 1]; p++) x[row[p]] -= value[p] * known;
    }
    for (let k = size - 1; k >= 0; k--) {
      let sum = x[k];
      for (let p = start[k] + 1; p < start[k + 1]; p++) sum -= value[p] * x[row[p]];
      x[k] = sum / value[start[k]];
    }
    const result = new Float64Array(size);
    for (let k = 0; k < size; k++) result[order[k]] = x[k];
    return result;
  }
}

/** Marks a row that has no parent in the elimination tree */
const ROOT = -1;

function eliminationTree({ start, column }: SparseMatrix, order: Uint32Array, place: Uint32Array): Int32Array {
  const parent = new Int32Array(order.length).fill(ROOT);
  const ancestor = new Int32Array(order.length).fill(ROOT);
  for (let k = 0; k < order.length; k++) {
    for (let p = start[order[k]]; p < start[order[k] + 1]; p++) {
      let i = place[column[p]];
      while (i !== ROOT && i < k) {
        const above = ancestor[i];
        ancestor[i] = k;
        if (above === ROOT) parent[i] = k;
        i = above;
      }
    }
  }
  return parent;
}

/** Finds the entries of single rows of the factor by walking up the elimination tree */
class RowPattern {
  readonly stack: Uint32Array;
  private readonly mark: Float64Array;
  private readonly path: Uint32Array;

  constructor(
    private readonly matrix: SparseMatrix,
    private readonly order: Uint32Array,
    private readonly place: Uint32Array,
    private readonly parent: Int32Array,
  ) {
    this.stack = new Uint32Array(order.length);
    this.path = new Uint32Array(order.length);
    this.mark = new Float64Array(order.length).fill(-1);
  }

  /** Row k occupies the returned position of `stack` to its end, in an order that suits elimination. `stamp` must be new in each call. */
  find(k: number, stamp: number): number {
    const { matrix, place, parent, stack, mark, path } = this;
    const row = this.order[k];
    let top = stack.length;
    mark[k] = stamp;
    for (let p = matrix.start[row]; p < matrix.start[row + 1]; p++) {
      let i = place[matrix.column[p]];
      if (i > k) continue;
      let length = 0;
      for (; mark[i] !== stamp; i = parent[i]) {
        path[length++] = i;
        mark[i] = stamp;
      }
      while (length > 0) stack[--top] = path[--length];
    }
    return top;
  }
}

/**
 * An elimination order that first solves one side of the points, then the other, then the seam
 * between them, and does the same within each side
 */
function nestedDissection({ start, column }: SparseMatrix, points: Float64Array): Uint32Array {
  const size = start.length - 1;
  const members = new Uint32Array(size);
  for (let i = 0; i < size; i++) members[i] = i;
  const isRight = new Uint8Array(size);
  const spare = new Uint32Array(size);
  const segments = [0, size];
  while (segments.length > 0) {
    const to = segments.pop()!;
    const from = segments.pop()!;
    if (to - from <= 24) continue;
    const middle = (from + to) >>> 1;
    selectMiddle(members, points, longestAxis(members, points, from, to), from, to - 1, middle);
    for (let i = middle; i < to; i++) isRight[members[i]] = 1;
    // the left side without its neighbors of the right side, the right side, and these neighbors
    let left = from;
    let seam = 0;
    for (let i = from; i < middle; i++) {
      const r = members[i];
      let touches = false;
      for (let p = start[r]; p < start[r + 1] && !touches; p++) touches = isRight[column[p]] === 1;
      if (touches) spare[seam++] = r;
      else members[left++] = r;
    }
    for (let i = middle; i < to; i++) isRight[members[i]] = 0;
    members.copyWithin(left, middle, to);
    const right = left + to - middle;
    members.set(spare.subarray(0, seam), right);
    segments.push(from, left, left, right);
  }
  return members;
}

function longestAxis(members: Uint32Array, points: Float64Array, from: number, to: number): number {
  let axis = 0;
  let longest = -1;
  for (let k = 0; k < 3; k++) {
    let low = Infinity;
    let high = -Infinity;
    for (let i = from; i < to; i++) {
      const value = points[3 * members[i] + k];
      if (value < low) low = value;
      if (value > high) high = value;
    }
    if (high - low > longest) {
      longest = high - low;
      axis = k;
    }
  }
  return axis;
}

/** Reorders members low..high so that no coordinate before `middle` is above one after it (quickselect) */
function selectMiddle(members: Uint32Array, points: Float64Array, axis: number, low: number, high: number, middle: number): void {
  while (low < high) {
    const pivot = points[3 * members[(low + high) >>> 1] + axis];
    let i = low;
    let j = high;
    while (i <= j) {
      while (points[3 * members[i] + axis] < pivot) i++;
      while (points[3 * members[j] + axis] > pivot) j--;
      if (i > j) break;
      const held = members[i];
      members[i++] = members[j];
      members[j--] = held;
    }
    if (middle <= j) high = j;
    else if (middle >= i) low = i;
    else return;
  }
}
