import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@/lib/geometry/mesh';
import { combine, componentAt, components, countVoxels, dilate, erode, fillHoles, gapBetweenSteps, growRegion, inspect, interpolateSlices, keepLargest, pack, packMask, partsRemoved, removeSmall, samePacked, sameVoxels, smooth, squaredDistance, threshold, unpack, type Mask } from './ops';

const DIMS: Vec3 = [40, 36, 30];
const SPACING: Vec3 = [1, 1.2, 2];
const at = (i: number, j: number, k: number, d = DIMS) => i + d[0] * (j + d[1] * k);
function draw(test: (i: number, j: number, k: number) => boolean, d = DIMS): Mask {
  const mask = new Uint8Array(d[0] * d[1] * d[2]);
  for (let k = 0; k < d[2]; k++) for (let j = 0; j < d[1]; j++) for (let i = 0; i < d[0]; i++) mask[at(i, j, k, d)] = test(i, j, k) ? 1 : 0;
  return mask;
}
const ball = (c: Vec3, mm: number) => draw((i, j, k) => Math.hypot((i - c[0]) * SPACING[0], (j - c[1]) * SPACING[1], (k - c[2]) * SPACING[2]) <= mm);

describe('distances', () => {
  it('match a brute-force search on anisotropic voxels', () => {
    const d: Vec3 = [9, 8, 7];
    let seed = 7;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const mask = Uint8Array.from({ length: 9 * 8 * 7 }, () => (random() < 0.03 ? 1 : 0));
    const field = squaredDistance(mask, d, SPACING);
    for (let k = 0; k < 7; k++)
      for (let j = 0; j < 8; j++)
        for (let i = 0; i < 9; i++) {
          let best = Infinity;
          for (let z = 0; z < 7; z++) for (let y = 0; y < 8; y++) for (let x = 0; x < 9; x++) if (mask[at(x, y, z, d)]) best = Math.min(best, ((x - i) * SPACING[0]) ** 2 + ((y - j) * SPACING[1]) ** 2 + ((z - k) * SPACING[2]) ** 2);
          expect(field[at(i, j, k, d)]).toBeCloseTo(best, 3);
        }
  });
});

describe('growing and shrinking', () => {
  it('uses millimetres in every direction', () => {
    const dot = draw((i, j, k) => i === 20 && j === 18 && k === 15);
    const grown = dilate(dot, DIMS, SPACING, 4);
    expect(grown[at(24, 18, 15)]).toBe(1);
    expect(grown[at(25, 18, 15)]).toBe(0);
    expect(grown[at(20, 21, 15)]).toBe(1); // 3.6 mm
    expect(grown[at(20, 22, 15)]).toBe(0); // 4.8 mm
    expect(grown[at(20, 18, 17)]).toBe(1); // 4 mm
    expect(grown[at(20, 18, 18)]).toBe(0);
  });
  it('gives the volume of a ball to within half a slice', () => {
    const start = ball([20, 18, 15], 8);
    const radius = (mask: Mask) => Math.cbrt((countVoxels(mask) * SPACING[0] * SPACING[1] * SPACING[2] * 3) / (4 * Math.PI));
    expect(Math.abs(radius(dilate(start, DIMS, SPACING, 3)) - 11)).toBeLessThan(SPACING[2] / 2);
    expect(Math.abs(radius(erode(start, DIMS, SPACING, 3)) - 5)).toBeLessThan(SPACING[2] / 2);
  });
  it('does not shrink a structure where the image ends', () => {
    const slab = draw((_i, _j, k) => k < 10);
    const smaller = erode(slab, DIMS, SPACING, 4);
    expect(smaller[at(0, 0, 0)]).toBe(1);
    expect(smaller[at(20, 18, 7)]).toBe(1);
    expect(smaller[at(20, 18, 8)]).toBe(0);
  });
});

describe('smoothing', () => {
  it('removes a spike and adds its volume nowhere else', () => {
    const body = ball([20, 18, 15], 9);
    const start = body.slice();
    for (let i = 29; i < 36; i++) start[at(i, 18, 15)] = 1;
    const result = smooth(start, DIMS, SPACING, 1.5);
    expect(result[at(34, 18, 15)]).toBe(0);
    expect(result[at(20, 18, 15)]).toBe(1);
    // Away from the foot of the spike the result is that of the body alone.
    const alone = smooth(body, DIMS, SPACING, 1.5);
    for (let k = 0; k < DIMS[2]; k++) for (let j = 0; j < DIMS[1]; j++) for (let i = 0; i < 24; i++) if (result[at(i, j, k)] !== alone[at(i, j, k)]) throw new Error(`differs at ${i}, ${j}, ${k}`);
    expect(countVoxels(result)).toBeLessThan(countVoxels(start));
  });
  it('does not move volume from one part to another', () => {
    // A thin plate far from the ball: it is too thin to remain. The ball must not grow by what the plate loses.
    const body = ball([14, 14, 12], 8);
    const plate = draw((i, j, k) => i === 34 && j >= 24 && j < 34 && k >= 20 && k < 28);
    const alone = smooth(body, DIMS, SPACING, 1.5);
    const result = smooth(combine(body, plate, 'union'), DIMS, SPACING, 1.5);
    expect(countVoxels(plate)).toBe(80);
    expect(combine(result, plate, 'intersect').some(Boolean)).toBe(false);
    expect(countVoxels(result)).toBe(countVoxels(alone));
    expect(Array.from(result)).toEqual(Array.from(alone));
    expect(partsRemoved(combine(body, plate, 'union'), result, DIMS)).toBe(1);
  });
  it('leaves a flat border where it is and takes little from a ball', () => {
    const slab = draw((_i, _j, k) => k < 10);
    expect(Array.from(smooth(slab, DIMS, SPACING, 2))).toEqual(Array.from(slab));
    const start = ball([20, 18, 15], 9);
    const result = smooth(start, DIMS, SPACING, 1.5);
    const radius = (mask: Mask) => Math.cbrt((countVoxels(mask) * SPACING[0] * SPACING[1] * SPACING[2] * 3) / (4 * Math.PI));
    // A convex shape loses about width² / radius at its surface: 0.25 mm here.
    expect(radius(start) - radius(result)).toBeGreaterThan(0);
    expect(radius(start) - radius(result)).toBeLessThan(0.5);
    expect(partsRemoved(start, result, DIMS)).toBe(0);
  });
  it('leaves an empty mask empty', () => expect(countVoxels(smooth(new Uint8Array(DIMS[0] * DIMS[1] * DIMS[2]), DIMS, SPACING, 2))).toBe(0));
});

describe('parts that an operation removed', () => {
  it('are counted when nothing of them is left', () => {
    const big = ball([12, 12, 10], 7);
    const small = ball([30, 26, 22], 3);
    const speck = draw((i, j, k) => i === 36 && j === 4 && k === 3);
    const before = combine(combine(big, small, 'union'), speck, 'union');
    expect(partsRemoved(before, before, DIMS)).toBe(0);
    expect(partsRemoved(before, big, DIMS)).toBe(2);
    expect(partsRemoved(before, combine(big, speck, 'union'), DIMS)).toBe(1);
    expect(partsRemoved(before, new Uint8Array(before.length), DIMS)).toBe(3);
    // A part that only lost voxels is still there, also when it fell apart.
    const cut = small.slice();
    for (let j = 0; j < DIMS[1]; j++) for (let i = 0; i < DIMS[0]; i++) cut[at(i, j, 22)] = 0;
    expect(components(cut, DIMS).sizes).toHaveLength(2);
    expect(partsRemoved(before, combine(big, cut, 'union'), DIMS)).toBe(1);
    // Voxels touching by a corner belong to one part.
    const pair = draw((i, j, k) => (i === 5 && j === 5 && k === 5) || (i === 6 && j === 6 && k === 6));
    expect(partsRemoved(pair, draw((i, j, k) => i === 5 && j === 5 && k === 5), DIMS)).toBe(0);
    // What was added does not count.
    expect(partsRemoved(big, combine(big, small, 'union'), DIMS)).toBe(0);
  });
});

describe('components', () => {
  const two = combine(ball([10, 10, 8], 7), ball([30, 26, 22], 5), 'union');
  it('are sorted by size', () => {
    const { sizes, labels } = components(two, DIMS);
    expect(sizes).toEqual([countVoxels(ball([10, 10, 8], 7)), countVoxels(ball([30, 26, 22], 5))]);
    expect(labels[at(10, 10, 8)]).toBe(1);
    expect(labels[at(30, 26, 22)]).toBe(2);
  });
  it('join branches that meet late', () => {
    const u = draw((i, j, k) => k === 3 && ((j === 5 && i >= 5 && i <= 15) || ((i === 5 || i === 15) && j >= 5 && j <= 20)));
    expect(components(u, DIMS).sizes).toHaveLength(1);
  });
  it('count voxels touching at a corner as connected only when asked', () => {
    const corner = draw((i, j, k) => (i === 3 && j === 3 && k === 3) || (i === 4 && j === 4 && k === 4));
    expect(components(corner, DIMS).sizes).toHaveLength(1);
    expect(components(corner, DIMS, false).sizes).toHaveLength(2);
  });
  it('can be filtered', () => {
    expect(keepLargest(two, DIMS)).toEqual(ball([10, 10, 8], 7));
    expect(removeSmall(two, DIMS, 400)).toEqual(ball([10, 10, 8], 7));
    expect(componentAt(two, DIMS, at(30, 26, 22))).toEqual(ball([30, 26, 22], 5));
    expect(componentAt(two, DIMS, at(30, 26, 22), true)).toEqual(ball([10, 10, 8], 7));
    expect(componentAt(two, DIMS, at(0, 0, 0))).toBeNull();
  });
});

describe('holes', () => {
  const shell = combine(ball([20, 18, 15], 10), ball([20, 18, 15], 5), 'subtract');
  it('are filled when closed', () => expect(fillHoles(shell, DIMS)).toEqual(ball([20, 18, 15], 10)));
  it('stay open when a channel leads outside, unless filled slice by slice', () => {
    const open = shell.slice();
    for (let k = 15; k < 30; k++) open[at(20, 18, k)] = 0;
    expect(fillHoles(open, DIMS)[at(20, 18, 15)]).toBe(0);
    expect(fillHoles(open, DIMS, 2)[at(20, 18, 15)]).toBe(1);
  });
  it('are counted by the quality check', () => expect(inspect(shell, DIMS)).toEqual({ components: 1, largestFraction: 1, holes: 1, touchesBorder: false }));
});

describe('growing from a seed', () => {
  const image = Float32Array.from(combine(ball([10, 10, 8], 7), ball([30, 26, 22], 5), 'union'), (v) => 100 * v + 3);
  it('stays in the connected region and range', () => {
    const { mask, count } = growRegion(image, DIMS, SPACING, [10, 10, 8], { low: 50, high: 200 });
    expect(mask).toEqual(ball([10, 10, 8], 7));
    expect(count).toBe(countVoxels(mask));
  });
  it('respects the radius, the slice and the limit', () => {
    expect(growRegion(image, DIMS, SPACING, [10, 10, 8], { low: 50, high: 200, radiusMm: 3 }).mask[at(14, 10, 8)]).toBe(0);
    const flat = growRegion(image, DIMS, SPACING, [10, 10, 8], { low: 50, high: 200, axis: 2 }).mask;
    expect(flat[at(10, 10, 9)]).toBe(0);
    expect(flat[at(12, 10, 8)]).toBe(1);
    expect(growRegion(image, DIMS, SPACING, [10, 10, 8], { low: 50, high: 200, limit: 20 })).toMatchObject({ count: 20, truncated: true });
    expect(growRegion(image, DIMS, SPACING, [0, 0, 0], { low: 50, high: 200 }).count).toBe(0);
  });
});

describe('interpolation between slices', () => {
  it('rebuilds a cone and a moving outline', () => {
    const cone = (i: number, j: number, k: number) => Math.hypot(i - 12 - k * 0.6, (j - 18) * 1.2) <= 4 + k * 0.4;
    const complete = draw((i, j, k) => k >= 2 && k <= 26 && cone(i, j, k));
    const sparse = draw((i, j, k) => [2, 10, 18, 26].includes(k) && cone(i, j, k));
    const result = interpolateSlices(sparse, DIMS, SPACING, 2)!;
    expect(result.filled).toBe(21);
    const wrong = countVoxels(combine(combine(result.mask, complete, 'union'), combine(result.mask, complete, 'intersect'), 'subtract'));
    expect(wrong / countVoxels(complete)).toBeLessThan(0.06);
  });
  it('has nothing to do without gaps', () => expect(interpolateSlices(ball([20, 18, 15], 8), DIMS, SPACING, 2)).toBeNull());

  it('knows an outline that was drawn across the layers from a structure that wanders', () => {
    // Round outlines on slices that run across the layers: every voxel such a slice cuts belongs to them.
    const across = (slope: number, z: number, radius: number) => (i: number, j: number, k: number) => {
      const [x, y] = [(i - 20) * SPACING[0], (j - 18) * SPACING[1]];
      return Math.hypot(x, y) <= radius && Math.abs((k - z) * SPACING[2] - slope * y) <= (SPACING[2] + slope * SPACING[1]) / 2;
    };
    for (const degrees of [2, 3, 5, 8, 10, 15]) for (const radius of [5, 10]) for (const at of [6, 6.3, 6.5]) {
      const slope = Math.tan((degrees * Math.PI) / 180);
      const [low, high] = [across(slope, at, radius), across(slope, at + 14, radius)];
      const between = (mask: Uint8Array) => gapBetweenSteps(mask, DIMS, SPACING, 2);
      const layers = new Set<number>();
      const drawn = draw((i, j, k) => (low(i, j, k) || high(i, j, k)) && !!layers.add(k));
      // Where an outline is a single layer after all, there is nothing against filling.
      if (layers.size > 2) expect([degrees, radius, at, between(drawn)]).toEqual([degrees, radius, at, true]);
      // The outlines drawn again on the layers themselves do not help while the first ones are there.
      const flat = (z: number) => (i: number, j: number, k: number) => k === z && Math.hypot((i - 20) * SPACING[0], (j - 18) * SPACING[1]) <= radius;
      const again = draw((i, j, k) => [low, high, flat(6), flat(20)].some((has) => has(i, j, k)));
      if (layers.size > 4) expect([degrees, radius, at, between(again)]).toEqual([degrees, radius, at, true]);
      expect(between(draw((i, j, k) => flat(6)(i, j, k) || flat(20)(i, j, k)))).toBe(false);
    }
    // Outlines that lie close to each other on such slices run into one staircase, whose last step can be a
    // sliver within the one before. A further outline, drawn on a layer beyond them, does not belong to that step.
    const [sin, cos] = [Math.sin(Math.PI / 9), Math.cos(Math.PI / 9)];
    for (const at of [6.5, 6.6, 6.7, 6.8]) {
      const outline = (n: number, layer?: number) => (i: number, j: number, k: number) => {
        const y = j - 18 + 6 * n * sin;
        return Math.hypot(i - 20, y) <= 7 && (layer === undefined ? Math.abs((k - at - 6 * n * cos) * cos - y * sin) <= (cos + sin) / 2 : k === layer);
      };
      let top = 0;
      draw((i, j, k) => outline(1)(i, j, k) && (top = Math.max(top, k)) > 0);
      const all = draw((i, j, k) => outline(0)(i, j, k) || outline(1)(i, j, k) || outline(1, top + 2)(i, j, k));
      expect([at, gapBetweenSteps(all, DIMS, [1, 1, 1], 2)]).toEqual([at, true]);
    }
    // Outlined on two or three slices in a row with gaps between them: a vessel at 60 degrees, one that
    // bends, a cone, and a tumor with a lobe that lies at its side. None of them lies over itself.
    const drawnOn = (k: number) => [1, 2, 9, 10, 11, 17, 18, 24].includes(k);
    const near = (i: number, j: number, x: number, y: number, mm: number) => Math.hypot((i - x) * SPACING[0], (j - y) * SPACING[1]) <= mm;
    const structures: ((i: number, j: number, k: number) => boolean)[] = [
      (i, j, k) => near(i, j, 3 + 1.4 * k, 18, 1.6),
      (i, j, k) => near(i, j, 20 + 8 * Math.sin(k / 7), 18 + 6 * Math.cos(k / 8), 2),
      (i, j, k) => near(i, j, 12 + 0.6 * k, 18, 4 + 0.4 * k),
      (i, j, k) => (k < 10 ? near(i, j, 18, 18, 9) : near(i, j, 25, 18, 4)),
    ];
    for (const [n, has] of structures.entries()) expect([n, gapBetweenSteps(draw((i, j, k) => drawnOn(k) && has(i, j, k)), DIMS, SPACING, 2)]).toEqual([n, false]);
    // The other axes, and nothing at all.
    const [p, q] = [across(0.12, 6, 10), across(0.12, 20, 10)];
    const turned = new Uint8Array(DIMS[0] * DIMS[1] * DIMS[2]);
    const dims: Vec3 = [DIMS[2], DIMS[0], DIMS[1]];
    for (let k = 0; k < DIMS[2]; k++) for (let j = 0; j < DIMS[1]; j++) for (let i = 0; i < DIMS[0]; i++) if (p(i, j, k) || q(i, j, k)) turned[k + dims[0] * (i + dims[1] * j)] = 1;
    expect(gapBetweenSteps(turned, dims, [SPACING[2], SPACING[0], SPACING[1]], 0)).toBe(true);
    expect(gapBetweenSteps(new Uint8Array(turned.length), dims, SPACING, 1)).toBe(false);
  });
});

it('packs and unpacks', () => {
  const mask = ball([20, 18, 15], 8);
  expect(unpack(pack(mask), mask.length)).toEqual(mask);
  expect(threshold([1, 5, 9], 4, 9)).toEqual(Uint8Array.from([0, 1, 1]));
});

it('knows whether two masks hold the same voxels, also when they are packed', () => {
  const mask = ball([20, 18, 15], 8);
  const moved = ball([21, 18, 15], 8);
  const cut = mask.slice();
  cut[mask.lastIndexOf(1)] = 0;
  const none = new Uint8Array(mask.length);
  const masks = [mask, moved, cut, none];
  for (const a of masks) for (const b of masks) {
    expect(sameVoxels(a, b.slice())).toBe(a === b);
    expect(samePacked(packMask(a), packMask(b))).toBe(a === b);
  }
  expect(sameVoxels(mask, mask.subarray(0, -1))).toBe(false);
  // Only the part with voxels in it is kept.
  expect(packMask(mask).bits.length).toBeLessThan(mask.length / 8);
  expect(packMask(none).bits.length).toBe(0);
});
