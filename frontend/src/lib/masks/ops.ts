/**
 * Editing of binary masks. Pure functions on 0/1 bytes with the first axis fastest; distances are
 * in millimetres, so anisotropic voxels are handled correctly. Inputs are never modified.
 */
import type { Vec3 } from '@/lib/geometry/mesh';

export type Mask = Uint8Array;
export type Axis = 0 | 1 | 2;
const FAR = 1e20;

const strides = (dims: Vec3): Vec3 => [1, dims[0], dims[0] * dims[1]];
export const countVoxels = (mask: Mask): number => {
  let n = 0;
  for (let i = 0; i < mask.length; i++) n += mask[i];
  return n;
};

/** Lower envelope of parabolas (Felzenszwalb and Huttenlocher): squared distances along one line. */
function scanLine(f: Float64Array, n: number, spacing: number, out: Float64Array, v: Int32Array, z: Float64Array): void {
  const s2 = spacing * spacing;
  let k = -1;
  for (let q = 0; q < n; q++) {
    if (f[q] >= FAR) continue;
    let s = -Infinity;
    while (k >= 0) {
      const p = v[k];
      s = (f[q] - f[p] + s2 * (q * q - p * p)) / (2 * s2 * (q - p));
      if (s > z[k]) break;
      k--;
    }
    k++;
    v[k] = q;
    z[k] = k ? s : -Infinity;
    z[k + 1] = Infinity;
  }
  if (k < 0) {
    out.fill(FAR, 0, n);
    return;
  }
  let at = 0;
  for (let q = 0; q < n; q++) {
    while (z[at + 1] < q) at++;
    const d = q - v[at];
    out[q] = s2 * d * d + f[v[at]];
  }
}

/** Squared distance in mm² from every voxel center to the nearest voxel with `mask === value`. */
export function squaredDistance(mask: Mask, dims: Vec3, spacing: Vec3, value: 0 | 1 = 1, axes: Axis[] = [0, 1, 2]): Float32Array {
  const field = new Float32Array(mask.length);
  for (let i = 0; i < mask.length; i++) field[i] = mask[i] === value ? 0 : FAR;
  const step = strides(dims);
  const longest = Math.max(...dims);
  const line = new Float64Array(longest);
  const result = new Float64Array(longest);
  const v = new Int32Array(longest);
  const z = new Float64Array(longest + 1);
  for (const axis of axes) {
    const n = dims[axis];
    const s = step[axis];
    const [a, b] = ([0, 1, 2] as Axis[]).filter((x) => x !== axis);
    for (let j = 0; j < dims[b]; j++) {
      for (let i = 0; i < dims[a]; i++) {
        const start = i * step[a] + j * step[b];
        let some = false;
        for (let q = 0, at = start; q < n; q++, at += s) {
          line[q] = field[at];
          if (line[q] < FAR) some = true;
        }
        if (!some) continue;
        scanLine(line, n, spacing[axis], result, v, z);
        for (let q = 0, at = start; q < n; q++, at += s) field[at] = result[q];
      }
    }
  }
  return field;
}

/** Grows a mask by a distance. */
export function dilate(mask: Mask, dims: Vec3, spacing: Vec3, mm: number): Mask {
  const d = squaredDistance(mask, dims, spacing, 1);
  const limit = mm * mm + 1e-6;
  return Uint8Array.from(d, (v) => (v <= limit ? 1 : 0));
}
/** Shrinks a mask by a distance. What lies outside the image counts as part of the mask, so structures cut off by the image border do not shrink there. */
export function erode(mask: Mask, dims: Vec3, spacing: Vec3, mm: number): Mask {
  const d = squaredDistance(mask, dims, spacing, 0);
  const limit = mm * mm + 1e-6;
  return Uint8Array.from(d, (v) => (v > limit ? 1 : 0));
}

function blurAxis(field: Float32Array, dims: Vec3, axis: Axis, sigma: number): void {
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float64Array(radius + 1);
  let sum = 0;
  for (let i = 0; i <= radius; i++) {
    kernel[i] = Math.exp(-(i * i) / (2 * sigma * sigma));
    sum += i ? 2 * kernel[i] : kernel[i];
  }
  for (let i = 0; i <= radius; i++) kernel[i] /= sum;
  const step = strides(dims);
  const n = dims[axis];
  const s = step[axis];
  const [a, b] = ([0, 1, 2] as Axis[]).filter((x) => x !== axis);
  const line = new Float64Array(n);
  for (let j = 0; j < dims[b]; j++) {
    for (let i = 0; i < dims[a]; i++) {
      const start = i * step[a] + j * step[b];
      let some = false;
      for (let q = 0, at = start; q < n; q++, at += s) {
        line[q] = field[at];
        if (line[q]) some = true;
      }
      if (!some) continue;
      for (let q = 0, at = start; q < n; q++, at += s) {
        let value = line[q] * kernel[0];
        // The border voxel is repeated, so a structure that leaves the image keeps its shape.
        for (let r = 1; r <= radius; r++) value += kernel[r] * (line[Math.max(0, q - r)] + line[Math.min(n - 1, q + r)]);
        field[at] = value;
      }
    }
  }
}

/**
 * Rounds off steps and spikes: every voxel becomes what the weighted majority around it is, within
 * about the given width. A change depends only on what is near it. Nothing is added to make up for
 * what is taken away elsewhere, so the volume may change: parts thinner than about 1.4 times the
 * width disappear, and a convex shape loses about width² / radius at its surface. Callers say how
 * much was added and removed, and `partsRemoved` counts the parts that are gone.
 */
export function smooth(mask: Mask, dims: Vec3, spacing: Vec3, sigmaMm: number): Mask {
  if (!mask.some(Boolean)) return mask.slice();
  const field = Float32Array.from(mask);
  for (const axis of [0, 1, 2] as Axis[]) if (sigmaMm / spacing[axis] > 0.2) blurAxis(field, dims, axis, sigmaMm / spacing[axis]);
  // A voxel whose surroundings are exactly half inside stays what it was.
  const UNDECIDED = 1e-5;
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < field.length; i++) out[i] = Math.abs(field[i] - 0.5) <= UNDECIDED ? mask[i] : field[i] > 0.5 ? 1 : 0;
  return out;
}

/**
 * Number of separate parts of `before` of which nothing is left in `after`. Voxels touching by a
 * face, edge or corner belong to one part.
 */
export function partsRemoved(before: Mask, after: Mask, dims: Vec3): number {
  const [nx, ny, nz] = dims;
  // 1: removed and not looked at yet. A part is gone when all of it was removed, and it is then a connected piece of the removed voxels that touches nothing that stayed.
  const open = new Uint8Array(before.length);
  let any = false;
  for (let i = 0; i < before.length; i++) if (before[i] && !after[i]) any = (open[i] = 1) === 1;
  if (!any) return 0;
  const stack: number[] = [];
  let gone = 0;
  for (let start = 0; start < open.length; start++) {
    if (!open[start]) continue;
    open[start] = 0;
    stack.push(start);
    let whole = true;
    while (stack.length) {
      const at = stack.pop()!;
      const i = at % nx;
      const j = Math.floor(at / nx) % ny;
      const k = Math.floor(at / (nx * ny));
      for (let dk = -1; dk <= 1; dk++) {
        if (k + dk < 0 || k + dk >= nz) continue;
        for (let dj = -1; dj <= 1; dj++) {
          if (j + dj < 0 || j + dj >= ny) continue;
          for (let di = -1; di <= 1; di++) {
            if (i + di < 0 || i + di >= nx) continue;
            const other = at + di + nx * (dj + ny * dk);
            if (open[other]) {
              open[other] = 0;
              stack.push(other);
            } else if (before[other] && after[other]) whole = false;
          }
        }
      }
    }
    if (whole) gone++;
  }
  return gone;
}

export interface Components { labels: Int32Array; sizes: number[] }
/** Connected components, numbered from 1 in descending size. Voxels touching by a face, edge or corner are connected. */
export function components(mask: Mask, dims: Vec3, full = true): Components {
  const [nx, ny, nz] = dims;
  const labels = new Int32Array(mask.length);
  const parent: number[] = [0];
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]];
    return x;
  };
  // Neighbors that come earlier in memory order.
  const before: [number, number, number][] = [];
  for (let k = -1; k <= 0; k++)
    for (let j = -1; j <= 1; j++)
      for (let i = -1; i <= 1; i++) {
        if (k * 9 + j * 3 + i >= 0) continue;
        if (full || Math.abs(i) + Math.abs(j) + Math.abs(k) === 1) before.push([i, j, k]);
      }
  for (let k = 0, at = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++, at++) {
        if (!mask[at]) continue;
        let label = 0;
        for (const [di, dj, dk] of before) {
          const x = i + di;
          const y = j + dj;
          if (x < 0 || x >= nx || y < 0 || y >= ny || k + dk < 0) continue;
          const other = labels[at + di + nx * (dj + ny * dk)];
          if (!other) continue;
          if (!label) label = other;
          else if (label !== other) {
            const a = find(label);
            const b = find(other);
            if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
          }
        }
        if (!label) {
          label = parent.length;
          parent.push(label);
        }
        labels[at] = label;
      }
  const size = new Uint32Array(parent.length);
  for (let i = 0; i < labels.length; i++) {
    if (!labels[i]) continue;
    labels[i] = find(labels[i]);
    size[labels[i]]++;
  }
  const order = Array.from(size.keys()).filter((l) => size[l]).sort((a, b) => size[b] - size[a]);
  const rank = new Int32Array(parent.length);
  order.forEach((label, i) => (rank[label] = i + 1));
  for (let i = 0; i < labels.length; i++) labels[i] = rank[labels[i]];
  return { labels, sizes: order.map((l) => size[l]) };
}
export function keepLargest(mask: Mask, dims: Vec3, count = 1): Mask {
  const { labels } = components(mask, dims);
  return Uint8Array.from(labels, (l) => (l && l <= count ? 1 : 0));
}
export function removeSmall(mask: Mask, dims: Vec3, minVoxels: number): Mask {
  const { labels, sizes } = components(mask, dims);
  return Uint8Array.from(labels, (l) => (l && sizes[l - 1] >= minVoxels ? 1 : 0));
}
/** Only the component that contains a voxel; null when the voxel is not in the mask. */
export function componentAt(mask: Mask, dims: Vec3, index: number): Mask | null {
  if (!mask[index]) return null;
  const { labels } = components(mask, dims);
  return Uint8Array.from(labels, (l) => (l === labels[index] ? 1 : 0));
}

/** Fills enclosed cavities. With an axis, every slice across that axis is filled by itself. */
export function fillHoles(mask: Mask, dims: Vec3, axis: Axis | null = null): Mask {
  const step = strides(dims);
  const outside = new Uint8Array(mask.length);
  const stack = new Int32Array(mask.length);
  let top = 0;
  const visit = (at: number) => {
    if (!mask[at] && !outside[at]) {
      outside[at] = 1;
      stack[top++] = at;
    }
  };
  const axes = ([0, 1, 2] as Axis[]).filter((a) => a !== axis);
  const [nx, ny, nz] = dims;
  for (let k = 0, at = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++, at++) {
        const p = [i, j, k];
        if (axes.some((a) => p[a] === 0 || p[a] === dims[a] - 1)) visit(at);
      }
  while (top) {
    const at = stack[--top];
    for (const a of axes) {
      const c = Math.floor(at / step[a]) % dims[a];
      if (c > 0) visit(at - step[a]);
      if (c < dims[a] - 1) visit(at + step[a]);
    }
  }
  return Uint8Array.from(outside, (o) => 1 - o);
}

export type MaskBoolean = 'union' | 'subtract' | 'intersect';
export function combine(a: Mask, b: Mask, operation: MaskBoolean): Mask {
  const out = new Uint8Array(a.length);
  if (operation === 'union') for (let i = 0; i < a.length; i++) out[i] = a[i] | b[i];
  else if (operation === 'subtract') for (let i = 0; i < a.length; i++) out[i] = a[i] & (1 - b[i]);
  else for (let i = 0; i < a.length; i++) out[i] = a[i] & b[i];
  return out;
}

/** Voxels with a value from `low` to `high`, optionally only inside another mask. */
export function threshold(data: ArrayLike<number>, low: number, high: number, within?: Mask): Mask {
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] >= low && data[i] <= high && (!within || within[i]) ? 1 : 0;
  return out;
}

/**
 * Voxels connected to a seed (by faces) whose value lies within a range. `radiusMm` keeps the
 * region near the seed; `axis` keeps it on the seed's slice.
 */
export function growRegion(data: ArrayLike<number>, dims: Vec3, spacing: Vec3, seed: Vec3, options: { low: number; high: number; radiusMm?: number; axis?: Axis | null; limit?: number }): { mask: Mask; count: number; truncated: boolean } {
  const { low, high, radiusMm = Infinity, axis = null, limit = data.length } = options;
  const step = strides(dims);
  const mask = new Uint8Array(data.length);
  const start = seed[0] + seed[1] * step[1] + seed[2] * step[2];
  const stack = [start];
  const inRange = (at: number) => data[at] >= low && data[at] <= high;
  if (!inRange(start)) return { mask, count: 0, truncated: false };
  mask[start] = 1;
  let count = 1;
  const r2 = radiusMm * radiusMm;
  while (stack.length) {
    const at = stack.pop()!;
    const p: Vec3 = [at % dims[0], Math.floor(at / step[1]) % dims[1], Math.floor(at / step[2])];
    for (let a = 0; a < 3; a++) {
      if (a === axis) continue;
      for (const d of [-1, 1]) {
        const c = p[a] + d;
        if (c < 0 || c >= dims[a]) continue;
        const next = at + d * step[a];
        if (mask[next] || !inRange(next)) continue;
        if (r2 < Infinity) {
          const q = [...p];
          q[a] = c;
          let distance = 0;
          for (let x = 0; x < 3; x++) distance += ((q[x] - seed[x]) * spacing[x]) ** 2;
          if (distance > r2) continue;
        }
        if (count >= limit) return { mask, count, truncated: true };
        mask[next] = 1;
        count++;
        stack.push(next);
      }
    }
  }
  return { mask, count, truncated: false };
}

/**
 * Fills the empty slices between outlined ones along an axis: signed distances of both
 * neighbors are blended, after moving their centers onto each other, so that a structure that
 * wanders from slice to slice is followed. Returns null when there is no gap to fill.
 */
export function interpolateSlices(mask: Mask, dims: Vec3, spacing: Vec3, axis: Axis): { mask: Mask; filled: number } | null {
  const step = strides(dims);
  const [a, b] = ([0, 1, 2] as Axis[]).filter((x) => x !== axis);
  const [na, nb, n] = [dims[a], dims[b], dims[axis]];
  const slice = (index: number): Mask => {
    const out = new Uint8Array(na * nb);
    for (let j = 0, o = 0; j < nb; j++) for (let i = 0; i < na; i++, o++) out[o] = mask[i * step[a] + j * step[b] + index * step[axis]];
    return out;
  };
  const drawn: { index: number; field: Float32Array; center: [number, number] }[] = [];
  for (let index = 0; index < n; index++) {
    const s = slice(index);
    let count = 0;
    let ca = 0;
    let cb = 0;
    for (let j = 0, o = 0; j < nb; j++)
      for (let i = 0; i < na; i++, o++)
        if (s[o]) {
          count++;
          ca += i;
          cb += j;
        }
    if (!count) continue;
    const flat: Vec3 = [na, nb, 1];
    const mm: Vec3 = [spacing[a], spacing[b], 1];
    const toMask = squaredDistance(s, flat, mm, 1, [0, 1]);
    const toBackground = squaredDistance(s, flat, mm, 0, [0, 1]);
    drawn.push({ index, field: Float32Array.from(s, (v, i) => (v ? Math.sqrt(toBackground[i]) : -Math.sqrt(toMask[i]))), center: [ca / count, cb / count] });
  }
  const out = mask.slice();
  let filled = 0;
  const sample = (field: Float32Array, x: number, y: number): number => {
    const i = Math.min(na - 1, Math.max(0, x));
    const j = Math.min(nb - 1, Math.max(0, y));
    const i0 = Math.floor(i);
    const j0 = Math.floor(j);
    const i1 = Math.min(na - 1, i0 + 1);
    const j1 = Math.min(nb - 1, j0 + 1);
    const u = i - i0;
    const v = j - j0;
    return (field[i0 + na * j0] * (1 - u) + field[i1 + na * j0] * u) * (1 - v) + (field[i0 + na * j1] * (1 - u) + field[i1 + na * j1] * u) * v;
  };
  for (let s = 1; s < drawn.length; s++) {
    const from = drawn[s - 1];
    const to = drawn[s];
    for (let index = from.index + 1; index < to.index; index++) {
      const t = (index - from.index) / (to.index - from.index);
      const center = [from.center[0] * (1 - t) + to.center[0] * t, from.center[1] * (1 - t) + to.center[1] * t];
      for (let j = 0; j < nb; j++)
        for (let i = 0; i < na; i++) {
          const x = i - center[0];
          const y = j - center[1];
          if (sample(from.field, x + from.center[0], y + from.center[1]) * (1 - t) + sample(to.field, x + to.center[0], y + to.center[1]) * t >= 0) out[i * step[a] + j * step[b] + index * step[axis]] = 1;
        }
      filled++;
    }
  }
  return filled ? { mask: out, filled } : null;
}

/** One bit per voxel, for the undo history. */
export function pack(mask: Mask): Uint8Array {
  const out = new Uint8Array(Math.ceil(mask.length / 8));
  for (let i = 0; i < mask.length; i++) out[i >> 3] |= mask[i] << (i & 7);
  return out;
}
export function unpack(bits: Uint8Array, length: number): Mask {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (bits[i >> 3] >> (i & 7)) & 1;
  return out;
}

/** What the quality check of a mask reports. */
export function inspect(mask: Mask, dims: Vec3): { components: number; largestFraction: number; holes: number; touchesBorder: boolean } {
  const { labels, sizes } = components(mask, dims);
  const total = sizes.reduce((sum, s) => sum + s, 0);
  let touchesBorder = false;
  const [nx, ny, nz] = dims;
  for (let k = 0, at = 0; k < nz && !touchesBorder; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++, at++) if (labels[at] && (i === 0 || j === 0 || k === 0 || i === nx - 1 || j === ny - 1 || k === nz - 1)) touchesBorder = true;
  const filled = fillHoles(mask, dims);
  const cavities = Uint8Array.from(filled, (v, i) => v & (1 - mask[i]));
  return { components: sizes.length, largestFraction: total ? sizes[0] / total : 0, holes: components(cavities, dims, false).sizes.length, touchesBorder };
}
