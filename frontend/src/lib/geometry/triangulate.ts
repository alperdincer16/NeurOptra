/** Filling a closed loop of points in space with triangles, without adding points. */

export interface LoopSetting {
  /** xyz per loop point */
  points: Float64Array;
  /** Unit normal of the surface beyond the loop edge from point k to k + 1, facing the same way as the filling (xyz, zero where unknown) */
  normals: Float64Array;
  /** Whether points i and j may be connected by a new edge */
  allowed: (i: number, j: number) => boolean;
}

/** Loops with more points are first filled between some of them, since the effort grows with the third power */
const DIRECT = 140;

/**
 * Triangles (point numbers, running along the loop) that avoid folds and then keep the area
 * small, by dynamic programming after Barequet/Sharir and Liepa. Null when the edges that are
 * not allowed leave no solution.
 */
export function triangulateLoop(setting: LoopSetting): number[] | null {
  const size = setting.points.length / 3;
  if (size < 3) return null;
  if (size <= DIRECT) return fillPolygon(setting, sequence(0, size));
  const chosen = chooseCorners(setting, size);
  const triangles = fillPolygon(setting, chosen);
  if (!triangles) return null;
  for (let k = 0; k < chosen.length; k++) {
    const from = chosen[k];
    const to = k + 1 < chosen.length ? chosen[k + 1] : size;
    if (to - from < 2) continue;
    const members = sequence(from, to + 1);
    members[members.length - 1] %= size;
    const strip = fillPolygon(setting, members);
    if (!strip) return null;
    for (const p of strip) triangles.push(p);
  }
  return triangles;
}

const sequence = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, i) => from + i);

/** About 120 evenly spread points of the loop, more where a shortcut between two of them is not allowed */
function chooseCorners({ allowed }: LoopSetting, size: number): number[] {
  const chosen: number[] = [];
  const add = (from: number, to: number): void => {
    // the points strictly between from and to, as far as they are needed
    if (to - from < 2 || allowed(from, to % size)) return;
    const middle = (from + to) >>> 1;
    add(from, middle);
    chosen.push(middle);
    add(middle, to);
  };
  const steps = 120;
  for (let k = 0; k < steps; k++) {
    const from = Math.floor((k * size) / steps);
    chosen.push(from);
    add(from, Math.floor(((k + 1) * size) / steps));
  }
  return chosen;
}

/** Share of the edge lengths in the price of a triangle, which prefers compact triangles among equally small ones */
const COMPACTNESS = 0.015;
/** Fold class of degenerate triangles, worse than any fold */
const FLAT = 9;

function fillPolygon({ points, normals, allowed }: LoopSetting, members: number[]): number[] | null {
  const m = members.length;
  const loop = points.length / 3;
  if (m < 3) return [];
  // For the part from i to j: price of the best filling, its sharpest fold, its triangle at the edge i-j
  const price = new Float64Array(m * m);
  const fold = new Uint8Array(m * m);
  const split = new Int16Array(m * m).fill(-1);
  const normal = new Float64Array(3 * m * m);
  /** Sum of the normals along the loop from one member to the next */
  const setNormal = (cell: number, from: number, to: number): void => {
    let x = 0;
    let y = 0;
    let z = 0;
    for (let k = from; k !== to; k = (k + 1) % loop) {
      x += normals[3 * k];
      y += normals[3 * k + 1];
      z += normals[3 * k + 2];
    }
    const length = Math.sqrt(x * x + y * y + z * z);
    if (!(length > 0)) return;
    normal[3 * cell] = x / length;
    normal[3 * cell + 1] = y / length;
    normal[3 * cell + 2] = z / length;
  };
  for (let i = 0; i + 1 < m; i++) setNormal(i * m + i + 1, members[i], members[i + 1]);
  // beyond the closing edge lies the surface, or the filling between the chosen corners, which is not known here
  const isWhole = (members[m - 1] + 1) % loop === members[0] || m * 2 > loop;
  const closing = 3 * (m - 1) * m;
  if (isWhole) setNormal((m - 1) * m, members[m - 1], members[0]);

  for (let gap = 2; gap < m; gap++) {
    for (let i = 0; i + gap < m; i++) {
      const j = i + gap;
      const cell = i * m + j;
      price[cell] = Infinity;
      const isClosing = gap === m - 1;
      if (!isClosing && !allowed(members[i], members[j])) continue;
      const a = 3 * members[i];
      const b = 3 * members[j];
      const ux = points[b] - points[a];
      const uy = points[b + 1] - points[a + 1];
      const uz = points[b + 2] - points[a + 2];
      const base = ux * ux + uy * uy + uz * uz;
      let bestPrice = Infinity;
      let bestFold = FLAT + 1;
      for (let k = i + 1; k < j; k++) {
        const left = i * m + k;
        const right = k * m + j;
        const parts = price[left] + price[right];
        if (parts === Infinity) continue;
        let worst = fold[left] > fold[right] ? fold[left] : fold[right];
        if (worst > bestFold || (worst === bestFold && parts >= bestPrice)) continue;
        const c = 3 * members[k];
        const vx = points[c] - points[a];
        const vy = points[c + 1] - points[a + 1];
        const vz = points[c + 2] - points[a + 2];
        // normal of i, k, j
        let nx = vy * uz - vz * uy;
        let ny = vz * ux - vx * uz;
        let nz = vx * uy - vy * ux;
        const doubled = Math.sqrt(nx * nx + ny * ny + nz * nz);
        const sides = base + vx * vx + vy * vy + vz * vz + (vx - ux) ** 2 + (vy - uy) ** 2 + (vz - uz) ** 2;
        const total = parts + doubled / 2 + COMPACTNESS * sides;
        if (doubled <= 1e-7 * sides) {
          worst = FLAT;
        } else {
          nx /= doubled;
          ny /= doubled;
          nz /= doubled;
          worst = Math.max(worst, foldClass(normal, 3 * left, nx, ny, nz), foldClass(normal, 3 * right, nx, ny, nz));
          if (isClosing) worst = Math.max(worst, foldClass(normal, closing, nx, ny, nz));
        }
        if (worst > bestFold || (worst === bestFold && total >= bestPrice)) continue;
        bestPrice = total;
        bestFold = worst;
        split[cell] = k;
        if (worst === FLAT) nx = ny = nz = 0;
        normal[3 * cell] = nx;
        normal[3 * cell + 1] = ny;
        normal[3 * cell + 2] = nz;
      }
      price[cell] = bestPrice;
      fold[cell] = bestFold;
    }
  }
  if (split[m - 1] < 0) return null;
  const triangles: number[] = [];
  const pending = [0, m - 1];
  while (pending.length > 0) {
    const j = pending.pop()!;
    const i = pending.pop()!;
    if (j - i < 2) continue;
    const k = split[i * m + j];
    triangles.push(members[i], members[k], members[j]);
    pending.push(i, k, k, j);
  }
  return triangles;
}

/** 0 for folds below 41 degrees up to 8 for triangles lying on each other; unknown normals count as flat */
function foldClass(normal: Float64Array, at: number, x: number, y: number, z: number): number {
  if (normal[at] === 0 && normal[at + 1] === 0 && normal[at + 2] === 0) return 0;
  return Math.floor(4 * (1 - (normal[at] * x + normal[at + 1] * y + normal[at + 2] * z)) + 1e-9);
}
