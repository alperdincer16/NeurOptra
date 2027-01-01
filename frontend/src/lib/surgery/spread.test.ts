import { describe, expect, it } from 'vitest';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { enclosedVolume } from '@/lib/geometry/measure';
import { mergeMeshes } from '@/lib/geometry/parts';
import { solidProblems } from '@/lib/geometry/testing/inspect';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { cross, dist, dot, norm, normalize, resample, scale, spline, sub } from '@/lib/vec';
import { solidIntervals, type Point2 } from './chart';
import { openLayer, type LayerCut } from './open';
import { incisionPreset } from './presets';

const flipped = (m: MeshData): MeshData => ({ positions: m.positions, indices: m.indices.map((_, i, a) => a[i - (i % 3) + [0, 2, 1][i % 3]]) });
/** A scalp of 6 mm around the origin. */
const scalp = mergeMeshes([icosphere(92, 28), flipped(icosphere(86, 28))]);
/** A flat shape laid on a sphere around the origin with its middle at the top, as a line of points every 2 mm. */
function onScalp(shape: Point2[], radius = 92): { points: Vec3[]; normals: Vec3[] } {
  const at = ([u, v]: Point2): Vec3 => {
    const l = Math.hypot(u, v) || 1;
    return [(u / l) * Math.sin(l / radius), (v / l) * Math.sin(l / radius), Math.cos(l / radius)];
  };
  const points = resample(spline(shape.map((p) => scale(at(p), radius)), false, 8), 2).map((p) => scale(normalize(p), radius));
  return { points, normals: points.map((p) => normalize(p)) };
}
const preset = (key: string): Point2[] => incisionPreset(key)!.points;
const cut = (shape: Point2[], more: Partial<LayerCut> = {}): LayerCut => {
  const line = onScalp(shape);
  return { ...line, slits: [{ points: line.points, closed: false, widthMm: 1.5 }], panels: [], burrHoles: [], gapMm: 2, maxDepthMm: 30, ...more };
};
/** From edge to edge of the opening, along a great circle through a place on the scalp, in a straight line. */
function openedAt(mesh: MeshData, place: Vec3, across: Vec3, radius = 92): number {
  const [up, side] = [normalize(place), normalize(sub(across, scale(normalize(place), dot(across, normalize(place)))))];
  const open = (mm: number) => !solidIntervals(mesh, [0, 0, 0], normalize([0, 1, 2].map((c) => up[c] * Math.cos(mm / radius) + side[c] * Math.sin(mm / radius)) as Vec3)).length;
  const edge = (way: number) => { let mm = 0; while (mm < 80 && open(way * mm)) mm += 0.05; return mm; };
  return open(0) ? 2 * radius * Math.sin((edge(1) + edge(-1)) / 2 / radius) : 0;
}
/** Triangles that face the other way than before, as seen from the middle of the head. Walls of the cut, which face neither way, and splinters of less than 0.05 mm are left out. */
function turnedOver(before: MeshData, after: MeshData): number {
  const facing = ({ positions: p, indices: t }: MeshData, i: number) => {
    const [a, b, c] = [0, 1, 2].map((k): Vec3 => [p[t[i + k] * 3], p[t[i + k] * 3 + 1], p[t[i + k] * 3 + 2]]);
    const normal = cross(sub(b, a), sub(c, a));
    return { outward: dot(normalize(normal), normalize(a)), widthMm: norm(normal) / Math.max(dist(a, b), dist(b, c), dist(c, a), 1e-9) };
  };
  let count = 0;
  for (let i = 0; i < before.indices.length; i += 3) {
    const [was, is] = [facing(before, i), facing(after, i)];
    if (was.widthMm > 0.05 && Math.abs(was.outward) > 0.3 && was.outward * is.outward <= 0) count++;
  }
  return count;
}

describe('a wound that is held open', () => {
  it('has the chosen width in the middle and stays as it is at both ends', async () => {
    const plain = cut(preset('linear'));
    const { rest } = await openLayer(scalp, plain);
    for (const widthMm of [12, 30, 60]) {
      const held = (await openLayer(scalp, { ...plain, heldOpenMm: widthMm })).rest;
      expect(solidProblems(held)).toEqual([]);
      expect(Math.abs(openedAt(held, [0, 0, 1], [0, 1, 0]) - widthMm), `${widthMm} mm`).toBeLessThan(1);
      // Narrower towards the ends, and closed right behind them.
      const quarter = plain.points[Math.round(plain.points.length / 4)];
      expect(openedAt(held, quarter, [0, 1, 0])).toBeGreaterThan(widthMm * 0.6);
      expect(openedAt(held, quarter, [0, 1, 0])).toBeLessThan(widthMm * 0.8);
      const ends = [plain.points[0], plain.points[plain.points.length - 1]];
      let near = 0;
      for (let i = 0; i < rest.positions.length; i += 3) {
        const [was, is] = [rest, held].map(({ positions: p }): Vec3 => [p[i], p[i + 1], p[i + 2]]);
        // The scalp slides: each point keeps its height, and so the scalp its thickness.
        expect(Math.abs(norm(is) - norm(was))).toBeLessThan(0.001);
        if (!ends.some((end) => dist(scale(normalize(was), 92), end) < 0.9)) continue;
        near++;
        expect(dist(was, is)).toBeLessThan(0.1);
      }
      expect(near).toBeGreaterThan(8);
      expect(turnedOver(rest, held)).toBe(0);
    }
  });

  it.each(['curvilinear', 's-shape', 'retrosigmoid', 'midline', 'pterional', 'c-shape', 'question-mark'])('opens every prepared incision, also one that bends both ways: %s', async (key) => {
    const plain = cut(preset(key).map(([u, v]): Point2 => [u * 0.8, v * 0.8]));
    const { rest } = await openLayer(scalp, plain);
    const held = (await openLayer(scalp, { ...plain, heldOpenMm: 24 })).rest;
    expect(solidProblems(held)).toEqual([]);
    expect(turnedOver(rest, held)).toBe(0);
    // Measured square to the line between the two ends, or from the middle of the curve.
    const [a, m, b] = [plain.points[0], plain.points[plain.points.length >> 1], plain.points[plain.points.length - 1]];
    const across = ['c-shape', 'question-mark', 'pterional'].includes(key) ? sub(m, scale([a[0] + b[0], a[1] + b[1], a[2] + b[2]], 0.5)) : cross(sub(b, a), m);
    if (key !== 'question-mark' && key !== 'pterional') expect(Math.abs(openedAt(held, m, across) - 24)).toBeLessThan(1);
    expect(enclosedVolume(held)!).toBeLessThan(enclosedVolume(rest)! - 2000);
  });

  it('is refused where the line leaves no room for it, with the width that fits', async () => {
    const horseshoe = preset('c-shape').map(([u, v]): Point2 => [u * 0.3, v * 0.3]);
    const message = async (shape: Point2[], widthMm: number, closed = false) => {
      const plain = cut(shape);
      return openLayer(scalp, { ...plain, slits: [{ ...plain.slits[0], closed }], heldOpenMm: widthMm }).then(() => null, (error: Error) => error.message);
    };
    const refused = await message(horseshoe, 40);
    expect(refused).toMatch(/^This line is too tightly curved to be held open by 40 mm\. It can be held open by \d+ mm at most\.$/);
    const most = Number(/by (\d+) mm at most/.exec(refused!)![1]);
    expect(most).toBeGreaterThan(5);
    expect(await message(horseshoe, most)).toBeNull();
    expect(await message(horseshoe, most + 2)).not.toBeNull();
    // Nor is a short line held open wider than it is long.
    for (const [key, size, mm] of [['linear', 1 / 4, 20], ['s-shape', 1 / 3, 30]] as const) {
      const shape = preset(key).map(([u, v]): Point2 => [u * size, v * size]);
      expect(await message(shape, 60)).toBe(`This line is too short to be held open by 60 mm. It can be held open by ${mm} mm at most.`);
      expect(await message(shape, mm)).toBeNull();
    }
    expect(await message([[-40, 0], [20, 0], [20, 12], [-30, 14]], 20)).toMatch(/^This line turns back on itself and cannot be held open/);
    expect(await message(preset('c-shape'), 20, true)).toMatch(/^A closed line cannot be held open/);
  });

  it('shows the bone in a head that is one filled body, also where the bone curves more than the line', async () => {
    // Flat along the line and round across it, like the back of the head.
    const shape = (m: MeshData): MeshData => ({ positions: m.positions.map((value, i) => value * [1.5, 0.85, 1][i % 3]), indices: m.indices });
    const [head, skull] = [shape(icosphere(92, 30)), shape(mergeMeshes([icosphere(84, 30), flipped(icosphere(78, 30))]))];
    const points = Array.from({ length: 45 }, (_, i): Vec3 => { const x = -44 + 2 * i; return [x, 0, 92 * Math.sqrt(1 - (x / 138) ** 2)]; });
    const normals = points.map((p) => normalize([p[0] / 138 ** 2, 0, p[2] / 92 ** 2]));
    const { rest } = await openLayer(head, { points, normals, slits: [{ points, closed: false, widthMm: 1.5 }], panels: [], burrHoles: [], gapMm: 2, maxDepthMm: 30, floor: skull, heldOpenMm: 40 });
    expect(solidProblems(rest)).toEqual([]);
    const top = (mesh: MeshData, x: number, y: number) => 200 - Math.min(...solidIntervals(mesh, [x, y, 200], [0, 0, -1]).map(([from]) => from));
    for (const y of [-17, -12, -6, 0, 6, 12, 17]) for (const x of [-8, 0, 8]) expect(top(skull, x, y) - top(rest, x, y), `${x}, ${y}`).toBeGreaterThan(0.2);
    // Beside the wound the skin lies over the bone as before.
    for (const y of [-26, 26]) expect(top(rest, 0, y) - top(skull, 0, y)).toBeGreaterThan(5);
  });
});
