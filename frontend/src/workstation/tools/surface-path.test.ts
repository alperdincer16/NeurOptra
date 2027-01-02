import { describe, expect, it, vi } from 'vitest';
import type { Vec3 } from '@/lib/api/types';
import { createGeometryEngine } from '@/lib/geometry/engine';
import { surfaceArea } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { openLayer } from '@/lib/surgery/open';
import { lerp, norm, normalize, scale } from '@/lib/vec';
import { openBench } from '../state/edit.fixtures';
import { follow, patch } from './surface-path';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const patchOn = async (surface: MeshData, outline: Vec3[]): Promise<ReturnType<typeof patch>> => {
  await openBench({ part: surface });
  return patch('part', outline);
};
const areaOf = async (surface: MeshData, outline: Vec3[]): Promise<number | undefined> => {
  const found = await patchOn(surface, outline);
  return found ? found.areaMm2 / 100 : undefined;
};
/** A skull of 6 mm */
const shellOf = (n: number): MeshData => {
  const inside = icosphere(69, n);
  return mergeMeshes([icosphere(75, n), { positions: inside.positions, indices: inside.indices.toReversed() }]);
};
const ring = (radius: number, degrees: number, clicks: number): Vec3[] =>
  Array.from({ length: clicks }, (_, i) => { const [turn, tilt] = [(i * 2 * Math.PI) / clicks, (degrees * Math.PI) / 180]; return scale([Math.sin(turn) * Math.sin(tilt), Math.cos(turn) * Math.sin(tilt), Math.cos(tilt)], radius); });
const cap = (radius: number, degrees: number): number => (2 * Math.PI * radius ** 2 * (1 - Math.cos((degrees * Math.PI) / 180))) / 100;
const degreesOf = (radius: number, arcMm: number): number => ((arcMm / radius) * 180) / Math.PI;

describe('the area inside of an outline', () => {
  /** The corners of a square on the upper face of the box, which lies in z = 20 */
  const square = (size: number, [x, y]: number[]): Vec3[] => [[x, y, 20], [x + size, y, 20], [x + size, y + size, 20], [x, y + size, 20]];

  it('is right on a surface of large triangles, wherever the outline lies in them', async () => {
    const coarse = box([100, 60, 40], 1);
    expect(coarse.indices).toHaveLength(12 * 3);
    for (const at of [[-10, -10], [3.3, -17.2], [-38, 4.6]]) {
      expect((await areaOf(coarse, square(20, at)))! / 4, String(at)).toBeGreaterThan(0.97);
      expect((await areaOf(coarse, square(20, at)))! / 4, String(at)).toBeLessThan(1.03);
    }
    expect((await areaOf(coarse, square(5, [11, 2])))! / 0.25).toBeCloseTo(1, 1);
    // Around an edge of the box: 10 mm on each of two faces
    expect((await areaOf(coarse, [[40, -10, 20], [50, -10, 20], [50, -10, 10], [50, 10, 10], [50, 10, 20], [40, 10, 20]]))! / 4).toBeCloseTo(1, 1);
  });

  it('is found where the middle of the outline lies outside of it', async () => {
    // A horseshoe: 30 x 20 mm without a notch of 20 x 15 mm from one side
    const horseshoe: Vec3[] = [[-15, -10, 20], [15, -10, 20], [15, 10, 20], [10, 10, 20], [10, -5, 20], [-10, -5, 20], [-10, 10, 20], [-15, 10, 20]];
    expect((await areaOf(box([100, 60, 40], 1), horseshoe))! / 3).toBeCloseTo(1, 1);
    // Triangles with edges of 2 mm are not divided: right to about half an edge along the outline
    const fine = (await areaOf(box([100, 60, 40], 50), horseshoe))! / 3;
    expect(fine).toBeGreaterThan(0.85);
    expect(fine).toBeLessThan(1.15);
  });

  it('is that of the curved surface', async () => {
    // A cap of 30 degrees on a ball of 50 mm, whose triangles have edges of about 2 and of about 12 mm
    const ring = Array.from({ length: 24 }, (_, i): Vec3 => scale(normalize([Math.sin((i * Math.PI) / 12) * 0.5, Math.cos((i * Math.PI) / 12) * 0.5, Math.sqrt(0.75)]), 50));
    const cap = (2 * Math.PI * 2500 * (1 - Math.sqrt(0.75))) / 100;
    for (const n of [30, 5]) expect((await areaOf(icosphere(50, n), ring))! / cap, `${n}`).toBeCloseTo(1, 1);
  });

  it('is that of the side it was drawn on, where the other side of the wall is nearer to the middle', async () => {
    // Caps of a skull drawn from outside and from inside
    const shell = shellOf(30);
    expect(cap(75, 25)).toBeCloseTo(33.1, 1);
    for (const degrees of [12, 25, 40]) {
      expect((await areaOf(shell, ring(75, degrees, 24)))! / cap(75, degrees), `outside, ${degrees}`).toBeCloseTo(1, 1);
      expect((await areaOf(shell, ring(69, degrees, 24)))! / cap(69, degrees), `inside, ${degrees}`).toBeCloseTo(1, 1);
    }
    // Four clicks 50 mm apart: halfway between them the straight line lies nearer to the inner side.
    const corners = ring(75, 28, 4);
    expect(75 - norm(lerp(corners[0], corners[1], 0.5))).toBeGreaterThan(3.5);
    for (const p of follow('part', corners, true)) expect(norm(p)).toBeGreaterThan(74.8);
    for (const p of follow('part', ring(69, 28, 4), true)) expect(norm(p)).toBeLessThan(69.01);
  });
});

describe('the area around an opening', () => {
  const engine = createGeometryEngine();
  const bored = async (mesh: MeshData, tools: Parameters<typeof engine.subtractTools>[1]): Promise<MeshData> => (await engine.subtractTools(mesh, tools)).mesh;
  /** Of what an outline encloses, in cm², and what it says about it */
  const expectPatch = async (mesh: MeshData, outline: Vec3[], cm2: number, gap: 'opening' | 'edge' | null, what: string): Promise<void> => {
    const found = (await patchOn(mesh, outline))!;
    expect(Math.abs(found.areaMm2 / 100 - cm2), `${what}: ${found.areaMm2 / 100} and not ${cm2}`).toBeLessThan(Math.max(0.12, cm2 * 0.03));
    expect(found.gap, what).toBe(gap);
  };

  it('is that of the side of the outline: neither the inner side of the wall counts nor the wall of the hole', async () => {
    const shell = shellOf(36);
    for (const radius of [3, 7, 12]) {
      const open = await bored(shell, [{ kind: 'frustum', a: [0, 0, 95], b: [0, 0, 60], radiusA: radius, radiusB: radius }]);
      const hole = (r: number) => cap(r, (Math.asin(radius / r) * 180) / Math.PI);
      for (const degrees of [14, 28]) {
        await expectPatch(open, ring(75, degrees, 24), cap(75, degrees) - hole(75), 'opening', `hole of ${radius} mm from outside, ${degrees}`);
        await expectPatch(open, ring(69, degrees, 24), cap(69, degrees) - hole(69), 'opening', `hole of ${radius} mm from inside, ${degrees}`);
      }
      // Beside it the bone is whole.
      const beside = ring(75, 8, 24).map(([x, y, z]): Vec3 => [z, x, y]);
      await expectPatch(open, beside, cap(75, 8), null, `beside the hole of ${radius} mm`);
    }
  }, 120_000);

  it('leaves out the wall also where the round burr has made it, which is flat towards its bottom', async () => {
    for (const thickMm of [6, 2.5]) {
      const inside = icosphere(75 - thickMm, 36);
      const bone = mergeMeshes([icosphere(75, 36), { positions: inside.positions, indices: inside.indices.toReversed() }]);
      for (const radius of [4, 8]) {
        // Held still until it is through, half a millimeter below the bone
        const center = 75 - thickMm - 0.5 + radius;
        const open = await bored(bone, [{ kind: 'capsule', a: [0, 0, 100], b: [0, 0, center], radius }]);
        const edge = center > 75 ? Math.sqrt(radius ** 2 - (center - 75) ** 2) : radius;
        // In the middle of a wide outline the bone looks elsewhere than at the outline.
        for (const degrees of thickMm === 6 && radius === 8 ? [12, 20, 85] : [12, 20]) await expectPatch(open, ring(75, degrees, 24), cap(75, degrees) - cap(75, (Math.asin(edge / 75) * 180) / Math.PI), 'opening', `burr of ${radius} mm in bone of ${thickMm} mm, ${degrees}`);
      }
    }
  }, 120_000);

  it('leaves it out on the slope of a bump as well, where the wall lies level', async () => {
    // A plate with a ridge: two slopes of 30 degrees, 17.5 mm wide and 2.5 mm thick. A burr is pressed into one of them, square to it, until it is through.
    const rise = Math.tan(Math.PI / 6);
    const thick = 2.5 / Math.cos(Math.PI / 6);
    const plate = box([100, 80, thick], 40);
    for (let i = 0; i < plate.positions.length; i += 3) plate.positions[i + 2] += Math.max(0, 17.5 - Math.abs(plate.positions[i])) * rise;
    const top = (x: number, y: number): Vec3 => [x, y, thick / 2 + Math.max(0, 17.5 - Math.abs(x)) * rise];
    const over = (mm: number) => top(8.75, 0).map((v, i) => v + [0.5, 0, Math.sqrt(0.75)][i] * mm) as Vec3;
    const open = await bored(plate, [{ kind: 'capsule', a: over(35), b: over(6.8), radius: 10 }]);
    const around = Array.from({ length: 24 }, (_, i) => top(30 * Math.sin((i * Math.PI) / 12), 30 * Math.cos((i * Math.PI) / 12)));
    const [whole, rest] = [(await patchOn(plate, around))!, (await patchOn(open, around))!];
    expect([whole.gap, rest.gap]).toEqual([null, 'opening']);
    // What is missing is the mouth of the hole.
    expect((whole.areaMm2 - rest.areaMm2) / (Math.PI * (100 - 6.8 ** 2))).toBeCloseTo(1, 1);
  });

  it('is said as well where the surface has no thickness', async () => {
    const ball = icosphere(75, 30);
    const isLeft = (f: number) => [0, 1, 2].some((k) => { const i = ball.indices[f * 3 + k] * 3; return ball.positions[i + 2] < 0 || Math.hypot(ball.positions[i], ball.positions[i + 1]) > 7; });
    const sheet = { positions: ball.positions, indices: ball.indices.filter((_, i) => isLeft(Math.floor(i / 3))) };
    const gone = (surfaceArea(ball) - surfaceArea(sheet)) / 100;
    expect(gone).toBeGreaterThan(0.8);
    for (const degrees of [14, 28]) await expectPatch(sheet, ring(75, degrees, 24), cap(75, degrees) - gone, 'opening', `${degrees}`);
    await expectPatch(sheet, ring(75, 8, 24).map(([x, y, z]): Vec3 => [z, x, y]), cap(75, 8), null, 'beside the hole');
  }, 60_000);

  it('goes down to the floor of a deep furrow and of a corridor, and takes neither for an opening', async () => {
    const ball = icosphere(65, 36);
    const added = (mesh: MeshData) => (surfaceArea(mesh) - surfaceArea(ball)) / 100;
    for (const depth of [30, 55]) {
      const furrow = await bored(ball, [{ kind: 'box', matrix: [3, 0, 0, 0, 0, 20, 0, 0, 0, 0, 100, 0, 0, 0, 115 - depth, 1] }]);
      const corridor = await bored(ball, [{ kind: 'frustum', a: [0, 0, 80], b: [0, 0, 65 - depth], radiusA: 6, radiusB: 6 }]);
      for (const [what, mesh] of Object.entries({ furrow, corridor })) await expectPatch(mesh, ring(65, degreesOf(65, 15), 24), cap(65, degreesOf(65, 15)) + added(mesh), null, `${what} of ${depth} mm`);
      // Between the halves of a brain, along its whole length and beyond the outline: its top, the two walls and the floor
      const halves = await bored(ball, [{ kind: 'box', matrix: [3, 0, 0, 0, 0, 200, 0, 0, 0, 0, 100, 0, 0, 0, 115 - depth, 1] }]);
      const found = (await patchOn(halves, ring(65, degreesOf(65, 15), 24).map(([x, y, z]): Vec3 => (Math.abs(x) < 1.6 ? [1.6, y, z] : [x, y, z]))))!;
      expect(found.gap, `${depth}`).toBeNull();
      expect(found.areaMm2 / 100 / (cap(65, degreesOf(65, 15)) + (2 * 30 * (depth - 1)) / 100), `${depth}`).toBeCloseTo(1, 1);
    }
  }, 120_000);

  it('does not follow a narrow way into a hollow deep below', async () => {
    const hollow = icosphere(14, 14, [8, 0, -20]);
    const brain = mergeMeshes([icosphere(65, 36), { positions: hollow.positions, indices: hollow.indices.toReversed() }]);
    const open = await bored(brain, [{ kind: 'frustum', a: [18, 0, 80], b: [18, 0, -14], radiusA: 2, radiusB: 2 }]);
    const found = (await patchOn(open, ring(65, degreesOf(65, 25), 30)))!;
    expect(found.gap).toBeNull();
    // The hollow alone has 24 cm², the whole way down to it 9 cm².
    expect(found.areaMm2 / 100 - cap(65, degreesOf(65, 25))).toBeGreaterThan(0);
    expect(found.areaMm2 / 100 - cap(65, degreesOf(65, 25))).toBeLessThan(4);
  }, 60_000);

  it('is half of a ball or of a tube where the outline runs around its widest place', async () => {
    for (const degrees of [80, 88, 90]) await expectPatch(icosphere(10, 14), ring(10, degrees, 24), cap(10, degrees), null, `ball, ${degrees}`);
    // A tube of 2 mm along z, 30 mm of it
    const [sides, rows] = [48, 120];
    const at = (turn: number, z: number): Vec3 => [2 * Math.sin(turn), 2 * Math.cos(turn), z];
    const positions = Float32Array.from(Array.from({ length: (rows + 1) * sides }, (_, i) => at(((i % sides) * 2 * Math.PI) / sides, Math.floor(i / sides) - 60)).flat());
    const indices = Uint32Array.from(Array.from({ length: rows * sides }, (_, i) => { const next = i - (i % sides) + ((i + 1) % sides); return [i, i + sides, next, next, i + sides, next + sides]; }).flat());
    for (const degrees of [45, 88, 90]) {
      const half = (degrees * Math.PI) / 180;
      const arc = (z: number) => [-1, -0.5, 0, 0.5, 1].map((t) => at(t * half, z));
      const around = [...arc(-15), at(half, -7.5), at(half, 0), at(half, 7.5), ...arc(15).toReversed(), at(-half, 7.5), at(-half, 0), at(-half, -7.5)];
      await expectPatch({ positions, indices }, around, (2 * half * 2 * 30) / 100, null, `tube, ${degrees}`);
    }
  }, 60_000);

  it('is right close to a bone opening, whose walls run towards the middle of the head', async () => {
    const line = ring(75, degreesOf(75, 20), 60);
    const { rest } = await openLayer(shellOf(36), { points: line, normals: line.map((p) => normalize(p)), slits: [{ points: line, closed: true, widthMm: 1.5 }], panels: [{ line, hinged: false }], burrHoles: [], gapMm: 8, maxDepthMm: 15 });
    const edge = degreesOf(75, 20.75);
    for (const beside of [2, 4, 10]) {
      const degrees = edge + degreesOf(75, beside);
      await expectPatch(rest, ring(75, degrees, 36), cap(75, degrees) - cap(75, edge), 'opening', `${beside} mm beside the edge`);
    }
  }, 120_000);

  it('goes on into furrows, under overhanging walls as well, also where there is an opening beside them', async () => {
    // A plate of 12 mm with a furrow of 24 mm that is 3 mm wide at the top and 9 mm wide beneath
    const plate = box([100, 60, 12], 50);
    const block = ([w, d, h]: Vec3, [x, y, z]: Vec3) => ({ kind: 'box' as const, matrix: [w, 0, 0, 0, 0, d, 0, 0, 0, 0, h, 0, x, y, z, 1] });
    const around: Vec3[] = [[-24, -20, 6], [0, -20, 6], [24, -20, 6], [24, 0, 6], [24, 20, 6], [0, 20, 6], [-24, 20, 6], [-24, 0, 6]];
    const folded = await bored(plate, [block([3, 24, 6], [-8, 0, 4]), block([9, 24, 4], [-8, 0, 0])]);
    const inFurrow = (surfaceArea(folded) - surfaceArea(plate)) / 100;
    expect(inFurrow).toBeGreaterThan(7);
    await expectPatch(folded, around, 48 * 40 / 100 + inFurrow, null, 'furrow');
    const open = await bored(folded, [{ kind: 'frustum', a: [12, 0, 20], b: [12, 0, -20], radiusA: 7, radiusB: 7 }]);
    await expectPatch(open, around, 48 * 40 / 100 + inFurrow - (Math.PI * 49) / 100, 'opening', 'furrow and hole');
  }, 60_000);

  it('ends at an edge that the outline goes over', async () => {
    // Around the corner of a plate of 6 mm: 20 x 15 mm of its upper side, and not as much of the lower side and of the edges
    const plate = box([100, 60, 6], 50);
    const over: Vec3[] = [[30, 15, 3], [40, 15, 3], [49, 15, 3], [50, 15, -3], [50, 29, -3], [49, 30, -3], [30, 30, -3], [30, 29, 3], [30, 22, 3]];
    const found = (await patchOn(plate, over))!;
    expect(found.gap).toBe('edge');
    expect(found.areaMm2 / 300).toBeGreaterThan(0.95);
    expect(found.areaMm2 / 300).toBeLessThan(1.25);
  });
});
