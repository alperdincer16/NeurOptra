import { describe, expect, it } from 'vitest';
import type { ToolSolid } from '@/lib/geometry/contract';
import { createGeometryEngine } from '@/lib/geometry/engine';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, flipped, icosphere, warped } from '@/lib/geometry/testing/shapes';
import { buildToolMesh } from '@/lib/geometry/tools';
import { along, dist, dot, lerp, normalize, sub } from '@/lib/vec';
import { solidIntervals } from './chart';
import { beside, BRIDGE_MM, burrDepth, cornersOf, depthFrom, leadingPoints, limitedBite, throughCapsule } from './depth';

/** Bone of 7 mm between z = -3.5 and z = 3.5, drilled from above. */
const plate = box([60, 60, 7], 6);
const DOWN: Vec3 = [0, 0, -1];
const fromAxis = (p: Vec3, a: Vec3, b: Vec3): number => dist(p, lerp(a, b, Math.min(1, Math.max(0, dot(sub(p, a), sub(b, a)) / Math.max(1e-12, dot(sub(b, a), sub(b, a)))))));
const ball = (center: Vec3, radius: number, from: Vec3 = center): ToolSolid => ({ kind: 'capsule', a: from, b: center, radius });
/** Two closed surfaces as one structure. */
function together(a: MeshData, b: MeshData): MeshData {
  const positions = new Float32Array(a.positions.length + b.positions.length);
  positions.set(a.positions);
  positions.set(b.positions, a.positions.length);
  const indices = new Uint32Array(a.indices.length + b.indices.length);
  indices.set(a.indices);
  indices.set(Array.from(b.indices, (i) => i + a.positions.length / 3), a.indices.length);
  return { positions, indices };
}

describe('depth of a point from the bone behind it', () => {
  it('is the way back to where the drill entered', () => {
    expect(depthFrom([[0, 4.5]])).toBe(4.5);
    expect(depthFrom([])).toBe(0);
    // In front of the bone or beyond it: the point is not in bone.
    expect(depthFrom([[0.5, 3]])).toBe(0);
  });

  it('goes on for a burr that reaches beyond the far side by no more than its own length', () => {
    expect(depthFrom([[0.5, 3.5]], BRIDGE_MM, 2)).toBe(3.5);
    expect(depthFrom([[2, 5]], BRIDGE_MM, 2)).toBe(5);
    expect(depthFrom([[2.01, 5]], BRIDGE_MM, 2)).toBe(0);
    // From there the way back is the same as from a point in the bone.
    expect(depthFrom([[0.5, 1.5], [3, 5], [14, 20]], BRIDGE_MM, 2)).toBe(5);
    expect(depthFrom([], BRIDGE_MM, 2)).toBe(0);
  });

  it('is the thickness of a wall in front of a wide space for a burr that is long enough to cut that wall', () => {
    expect(depthFrom([[0, 1], [14, 20]], BRIDGE_MM, 13)).toBe(1);
    expect(depthFrom([[0, 1], [14, 20]], BRIDGE_MM, 15)).toBe(6);
    expect(depthFrom([[14, 20]], BRIDGE_MM, 15)).toBe(6);
    // The deeper of the two counts, and the space between them never.
    expect(depthFrom([[0, 2.5], [14, 16]], BRIDGE_MM, 15)).toBe(2.5);
    expect(depthFrom([[0, 2], [14, 16], [17, 18.5]], BRIDGE_MM, 15)).toBe(4.5);
  });

  it('goes on across diploe and air cells, and not across a wide space', () => {
    expect(depthFrom([[0, 1], [3, 5]])).toBe(5);
    expect(depthFrom([[0, 1], [3, 4], [6, 9]])).toBe(9);
    expect(depthFrom([[0, 1], [9, 11]])).toBe(11);
    expect(depthFrom([[0, 1], [9.01, 11]])).toBe(1);
    expect(depthFrom([[0, 3], [150, 157]])).toBe(3);
  });
});

describe('stretches of a line inside a surface whose parts overlap', () => {
  const down = (...parts: MeshData[]): [number, number][] => solidIntervals(mergeMeshes(parts), [0.3, 0.2, 20], DOWN).map(([from, to]) => [Math.round(1000 * (20 - from)) / 1000, Math.round(1000 * (20 - to)) / 1000]);
  const slab = (low: number, high: number): MeshData => box([40, 40, high - low], 4, [0, 0, (low + high) / 2]);

  it('begin with the first part and end with the last one', () => {
    expect(down(slab(0, 6), slab(4, 10))).toEqual([[10, 0]]);
    expect(down(slab(0, 10), slab(4, 6))).toEqual([[10, 0]]);
    expect(down(slab(0, 6), slab(4, 10), slab(-30, -20))).toEqual([[10, 0], [-20, -30]]);
    // Walls in one place, of one part or the other
    expect(down(slab(0, 10), slab(4, 10))).toEqual([[10, 0]]);
    expect(down(slab(0, 10), slab(0, 4))).toEqual([[10, 0]]);
    expect(down(slab(0, 10), slab(0, 10))).toEqual([[10, 0]]);
  });

  it('leave out cavities, also where these overlap or reach out', () => {
    expect(down(slab(0, 10), flipped(slab(4, 6)))).toEqual([[10, 6], [4, 0]]);
    expect(down(slab(0, 10), flipped(slab(4, 7)), flipped(slab(3, 5)))).toEqual([[10, 7], [3, 0]]);
    expect(down(slab(0, 10), flipped(slab(-1, 5)))).toEqual([[10, 5]]);
    // One that lies in two parts takes off only one of them
    expect(down(slab(0, 10), slab(2, 8), flipped(slab(4, 6)))).toEqual([[10, 0]]);
  });

  it('are found from a point inside of both, and across corners', () => {
    const both = mergeMeshes([slab(0, 6), slab(4, 10)]);
    expect(solidIntervals(both, [0.3, 0.2, 5], [0, 0, 1])).toEqual([[0, 5]]);
    expect(solidIntervals(both, [0, 0, 5], [0, 0, 1])).toEqual([[0, 5]]);
    expect(solidIntervals(mergeMeshes([icosphere(10, 4), icosphere(8, 4, [0, 0, 6])]), [0, 0, 30], DOWN)).toEqual([[16, 40]]);
  });

  it('count a wall for each part that has one there, and only once where the line meets an edge of it', () => {
    // Bone of 10 mm that has its outer table of 3 mm as a part of its own, seen from below that table
    const bone = mergeMeshes([slab(0, 10), slab(7, 10)]);
    for (const x of [0.3, 0]) {
      expect(solidIntervals(bone, [x, 0, 5], [0, 0, 1])).toEqual([[0, 5]]);
      expect(solidIntervals(bone, [x, 0, 5], DOWN)).toEqual([[0, 5]]);
      expect(solidIntervals(bone, [x, 0, 8], [0, 0, 1])).toEqual([[0, 2]]);
      expect(solidIntervals(bone, [x, 0, -5], [0, 0, 1])).toEqual([[5, 15]]);
    }
  });

  it('are none where a cavity reaches through the outer wall', () => {
    // From inside of the cavity: the outer wall of the bone comes first, and 0.3 mm behind it that of the cavity.
    const thin = mergeMeshes([slab(0, 10), flipped(slab(-20, 10.3))]);
    expect(solidIntervals(thin, [0.3, 0.2, 5], [0, 0, 1])).toEqual([]);
    expect(solidIntervals(thin, [0.3, 0.2, 20], DOWN)).toEqual([]);
    // The same in bone of one piece: its lower wall is raised through the upper one in the middle.
    const plate = warped(box([40, 40, 2], 8), (x, y, z) => [x, y, z < 0 && Math.hypot(x, y) < 12 ? 2 : z]);
    expect(solidIntervals(plate, [0.3, 0.2, -5], [0, 0, 1])).toEqual([]);
    expect(solidIntervals(plate, [0.3, 0.2, 5], DOWN)).toEqual([]);
    expect(solidIntervals(plate, [18, 0.2, -5], [0, 0, 1])).toEqual([[4, 6]]);
  });
});

describe('depth of a burr below the surface as it was', () => {
  it('is that of the united bone where two parts overlap', async () => {
    const [lower, upper] = [box([40, 40, 6], 4, [0, 0, 3]), box([30, 30, 6], 4, [0, 0, 7])];
    const both = mergeMeshes([lower, upper]);
    const united = await createGeometryEngine().boolean(lower, upper, 'union');
    for (const tip of [9, 7, 6, 5, 4, 3, 2, 1]) {
      const burr = ball([0.3, 0.2, tip + 2], 2);
      expect(burrDepth(burr, DOWN, [both]), `${tip}`).toBeCloseTo(10 - tip, 3);
      expect(burrDepth(burr, DOWN, [united]), `${tip}`).toBeCloseTo(10 - tip, 3);
    }
    const still = (center: Vec3): ToolSolid => ball(center, 2);
    expect(limitedBite(still, { center: [0.3, 0.2, 5.5], from: null }, DOWN, 1, 5, [both])).toBeNull();
    expect(limitedBite(still, { center: [0.3, 0.2, 7.5], from: null }, DOWN, 1, 5, [both])).not.toBeNull();
  });

  it('is that of the whole bone where its tables are parts of their own', () => {
    const bone = box([40, 40, 10], 4, [0, 0, 5]);
    const [outer, inner] = [box([40, 40, 3], 4, [0, 0, 8.5]), box([40, 40, 3], 4, [0, 0, 1.5])];
    for (const parts of [[bone], [bone, outer], [bone, inner], [bone, outer, inner]]) {
      const before = [mergeMeshes(parts)];
      for (const depth of [1, 2.5, 4, 5, 6.5, 8, 9.5]) expect(burrDepth(ball([0.3, 0.2, 10 - depth + 2], 2), DOWN, before), `${parts.length} parts, ${depth} mm`).toBeCloseTo(depth, 3);
      const still = (center: Vec3): ToolSolid => ball(center, 2);
      for (const limit of [3, 5]) {
        expect(limitedBite(still, { center: [0.3, 0.2, 12.1 - limit], from: null }, DOWN, 1, limit, before)).not.toBeNull();
        expect(limitedBite(still, { center: [0.3, 0.2, 11 - limit], from: null }, DOWN, 1, limit, before)).toBeNull();
      }
    }
  });

  it('counts from the surface the drill came through, also where the far surface is nearer', () => {
    // The tip 4.5 mm deep in bone of 7 mm: the inner surface is 2.5 mm away.
    expect(burrDepth(ball([0, 0, 1.5], 2.5), DOWN, [plate])).toBeCloseTo(4.5, 3);
    expect(burrDepth(ball([0, 0, 5.5], 2.5), DOWN, [plate])).toBeCloseTo(0.5, 3);
    // Not in the bone at all
    expect(burrDepth(ball([0, 0, 6.5], 2.5), DOWN, [plate])).toBe(0);
    expect(burrDepth(ball([0, 0, 1.5], 2.5), DOWN, [])).toBe(0);
  });

  it('counts where the burr has left the bone on its far side, and not where it only passed by', () => {
    // Bone of 3.5 mm with its outer surface at z = 0. Each burr ends 4.2 mm below that, 0.7 mm beyond the bone.
    const wall = box([60, 60, 3.5], 6, [0, 0, -1.75]);
    expect(burrDepth(ball([0, 0, -2.2], 2), DOWN, [wall])).toBeCloseTo(4.2, 3);
    expect(burrDepth({ kind: 'matchhead', a: [0, 0, 7.4], b: [0, 0, -2.2], radius: 2 }, DOWN, [wall])).toBeCloseTo(4.2, 3);
    expect(burrDepth({ kind: 'frustum', a: [0, 0, 7.4], b: [0, 0, -4.2], radiusA: 2, radiusB: 2 }, DOWN, [wall])).toBeCloseTo(4.2, 3);
    // The whole ball beyond the bone, as in the brain behind it
    expect(burrDepth(ball([0, 0, -5.6], 2), DOWN, [wall])).toBe(0);
    // Beside the bone no line of the burr meets any.
    expect(burrDepth(ball([33, 0, -2.2], 2), DOWN, [wall])).toBe(0);
  });

  it('counts the corners of the shape that is cut, more where the bone slopes away', () => {
    expect(burrDepth(ball([0, 0, 1.5], 2.5), DOWN, [plate], 0.05)).toBeCloseTo(4.55, 3);
    expect(burrDepth(ball([0, 0, 6.5], 2.5), DOWN, [plate], 0.05)).toBe(0);
    expect(burrDepth(ball([0, 0, 4.5], 3), normalize([1, 0, -1]), [plate], 0.05)).toBeCloseTo((2 + 0.05) / Math.cos(Math.PI / 4), 2);
    // No tool that is cut reaches farther beyond its round shape. The tolerance is the one of the carver.
    /** How far the corners of a tool lie outside of it, by their distance from its axis */
    const outside = (tool: ToolSolid, radius: number, from: (p: Vec3) => number): number => {
      const { positions } = buildToolMesh(tool, 0.05);
      return Math.max(...Array.from({ length: positions.length / 3 }, (_, i) => from([positions[3 * i], positions[3 * i + 1], positions[3 * i + 2]]))) - radius;
    };
    const [from, to, back]: Vec3[] = [[-4, 3, 1], [0, 0, 0], [0, 0, 40]];
    for (const radius of [0.5, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 8]) {
      const found = [
        outside(ball(to, radius), radius, (p) => dist(p, to)),
        outside(ball(to, radius, from), radius, (p) => fromAxis(p, from, to)),
        outside({ kind: 'matchhead', a: back, b: to, radius }, radius, (p) => fromAxis(p, back, to)),
        outside({ kind: 'frustum', a: back, b: to, radiusA: radius, radiusB: radius }, radius, ([x, y]) => Math.hypot(x, y)),
      ];
      expect(Math.max(...found), `${radius} mm`).toBeLessThan(cornersOf(radius));
    }
  });

  it('counts from the outer surface beside an opening, not from its wall', async () => {
    // An opening of 20 mm; its wall passes 1 mm beside the burr, whose tip lies 5 mm deep.
    const opened = (await createGeometryEngine().subtractTools(plate, [{ kind: 'frustum', a: [20, 0, 10], b: [20, 0, -10], radiusA: 10, radiusB: 10 }])).mesh;
    expect(burrDepth(ball([7, 0, 0.5], 2), DOWN, [opened])).toBeCloseTo(5, 3);
  });

  it('is measured along the drill when the drill is held at a slant', () => {
    // 45 degrees off the surface: the ball reaches 2 mm below it, which is 2.83 mm along the drill.
    const slanted = normalize([1, 0, -1]);
    expect(burrDepth(ball([0, 0, 4.5], 3), slanted, [plate])).toBeCloseTo(2 / Math.cos(Math.PI / 4), 2);
    // A flat end: its rim reaches deepest, on the side where the slope rises.
    const end: Vec3 = [0, 0, 2.5];
    const flat: ToolSolid = { kind: 'frustum', a: along(end, slanted, -12), b: end, radiusA: 3, radiusB: 3 };
    const rim = (1 + 3 * Math.sin(Math.PI / 4)) / Math.cos(Math.PI / 4);
    expect(burrDepth(flat, slanted, [plate])).toBeCloseTo(rim, 2);
    // Held straight, the flat end is as deep everywhere.
    expect(burrDepth({ kind: 'frustum', a: [0, 0, 15], b: [0, 0, 0.5], radiusA: 3, radiusB: 3 }, DOWN, [plate])).toBeCloseTo(3, 3);
    expect(burrDepth({ kind: 'matchhead', a: [0, 0, 15], b: [0, 0, 2], radius: 2 }, DOWN, [plate])).toBeCloseTo(3.5, 3);
  });

  /** Bone with a bump of 0.6 mm on it, 6 mm wide */
  const bumpyAt = (x: number, y: number): MeshData =>
    warped(box([60, 40, 8], 80, [0, 0, -4]), (px, py, pz) => [px, py, pz > -1e-6 ? 0.6 * Math.cos((Math.PI / 6) * Math.min(3, Math.hypot(px - x, py - y))) ** 2 : pz]);

  it('is that below the highest bone under a wide flat end, wherever under it that lies', () => {
    // It is 16 mm wide and reaches 2 mm below the surface around the bump.
    for (const from of [0, 2, 4, 6]) for (const turn of [0, 0.4, 1, 2.2]) {
      const depth = burrDepth({ kind: 'frustum', a: [0, 0, 30], b: [0, 0, -2], radiusA: 8, radiusB: 8 }, DOWN, [bumpyAt(from * Math.cos(turn), from * Math.sin(turn))]);
      expect(depth, `${from} mm`).toBeGreaterThan(2.45);
      // On the side of the bump, what a slope adds at the rim is counted as well.
      expect(depth, `${from} mm`).toBeLessThan(2.7);
    }
  });

  it('is that below the highest bone under a wide round end and on its way, wherever that lies', () => {
    /** The deepest place of the burr below the surface with the bump, worked out on a grid of its own */
    const deepest = (x: number, y: number, far: number): number => {
      let most = 0;
      for (let px = -8 - far; px <= 8 + far; px += 0.2) for (let py = -8; py <= 8; py += 0.2) {
        const aside = Math.hypot(Math.max(0, Math.abs(px) - far), py);
        if (aside < 8) most = Math.max(most, 0.6 * Math.cos((Math.PI / 6) * Math.min(3, Math.hypot(px - x, py - y))) ** 2 - 6 + Math.sqrt(64 - aside ** 2));
      }
      return most;
    };
    // The burr of 16 mm reaches 2 mm below the surface around the bump, still or moved by 20 mm.
    for (const far of [0, 10]) for (const from of [0, 1.5, 3, 5]) for (const turn of [0, 0.4, 1, 2.2]) {
      const [x, y] = [from * Math.cos(turn), from * Math.sin(turn)];
      const depth = burrDepth(ball([far, 0, 6], 8, [-far, 0, 6]), DOWN, [bumpyAt(x, y)]);
      expect(Math.abs(depth - deepest(x, y, far)), `${from} mm aside, ${2 * far} mm of way`).toBeLessThan(0.1);
    }
  });

  it('is that just at the edge of an opening, where that is the deepest place on a slope', () => {
    // Bone of 30 mm that ends at x = 0, drilled at a slant toward the opening beside it
    const bone = box([60, 60, 30], 6, [-30, 0, -15]);
    for (const degrees of [30, 45, 60]) for (const fromEdge of [0.3, 0.8, 1.5]) for (const round of [true, false]) {
      const [sin, cos] = [Math.sin((degrees * Math.PI) / 180), Math.cos((degrees * Math.PI) / 180)];
      const drill: Vec3 = [-sin, 0, -cos];
      const radius = 3;
      const center: Vec3 = [-fromEdge, 0, 1];
      // The deepest place on a grid of lines of its own. Those that pass the edge enter through the side of the opening.
      let deepest = 0;
      for (let u = -radius; u <= radius; u += 0.02) for (let v = 0; v < radius; v += 0.1) {
        if (Math.hypot(u, v) >= radius) continue;
        const far = round ? Math.sqrt(radius ** 2 - u ** 2 - v ** 2) : 0;
        const [x, z] = [center[0] + u * cos, center[2] - u * sin];
        deepest = Math.max(deepest, far - Math.max(x / sin, z / cos));
      }
      const tool: ToolSolid = round ? ball(center, radius) : { kind: 'frustum', a: along(center, drill, -14), b: center, radiusA: radius, radiusB: radius };
      const over = burrDepth(tool, drill, [bone]) - deepest;
      expect(over, `${degrees} degrees, ${fromEdge} mm, ${round ? 'round' : 'flat'}`).toBeGreaterThan(-0.03);
      // What a slope adds at the rim of a flat end counts as well where the edge lies nearer.
      expect(over, `${degrees} degrees, ${fromEdge} mm, ${round ? 'round' : 'flat'}`).toBeLessThan(round ? 0.03 : 0.12);
    }
  });

  it('follows a round burr along its whole movement', () => {
    // A ridge 2 mm wide; the burr was moved across it from one side to the other.
    const ridge = (x: number): MeshData => box([2, 60, 20], 2, [x, 0, 0]);
    for (const x of [-4, -2.5, -1, 0, 1.5, 3]) expect(burrDepth(ball([5, 0, 8], 2, [-5, 0, 8]), DOWN, [ridge(x)]), `${x} mm`).toBeCloseTo(4, 3);
    expect(burrDepth(ball([5, 0, 8], 2), DOWN, [ridge(0)])).toBe(0);
    // Moved along the drill, it leads with its end alone.
    expect(leadingPoints(ball([5, 0, 8], 2, [5, 0, 12]), DOWN)).toHaveLength(2 * leadingPoints(ball([5, 0, 8], 2), DOWN).length);
  });

  it('takes two tables with diploe between them as one bone, and the far wall of a cavity as another', () => {
    const outer = box([60, 60, 2], 2, [0, 0, 5]);
    const tables = together(outer, box([60, 60, 2], 2, [0, 0, 1]));
    // The tip 1 mm into the inner table lies 5 mm below the outer surface.
    expect(burrDepth(ball([0, 0, 3], 2), DOWN, [tables])).toBeCloseTo(5, 3);
    const cavity = together(outer, box([60, 60, 2], 2, [0, 0, -25]));
    expect(burrDepth(ball([0, 0, -23], 2), DOWN, [cavity])).toBeCloseTo(1, 3);
  });

  it('is the deepest among several structures', () => {
    const flap = box([20, 20, 3], 2, [0, 0, 30]);
    expect(burrDepth(ball([0, 0, 1.5], 2.5), DOWN, [flap, plate])).toBeCloseTo(4.5, 3);
  });
});

describe('a bite under a depth limit', () => {
  const thick = box([60, 60, 30], 6, [0, 0, -15]);
  const round = (radius: number) => (center: Vec3, from: Vec3 | null): ToolSolid => ball(center, radius, from ?? center);
  /** The burr held still on the bone: every bite goes `feed` below what it touches. Returns the depth of the pit. */
  function holdStill(limit: number, radius: number, feed: number, before: MeshData[], shape = round(radius)): { depth: number; bites: number } {
    let floor = 0;
    let last: Vec3 | null = null;
    for (let bites = 0; bites < 200; bites++) {
      // The burr rests on the floor of the pit, and reaches `feed` below it.
      const center: Vec3 = [0, 0, floor + radius - feed];
      const made = limitedBite(shape, { center, from: last }, DOWN, feed, limit, before);
      if (!made) return { depth: -floor, bites };
      floor = made.center[2] - radius;
      last = made.center;
    }
    throw new Error('The limit never stopped the drill.');
  }

  it('stops the drill at the limit, and the pit ends there', () => {
    const { depth, bites } = holdStill(4, 2.5, 1.25, [thick]);
    expect(depth).toBeCloseTo(4, 2);
    // Three full bites and a shorter one
    expect(bites).toBe(4);
    expect(holdStill(3, 5, 1.4, [thick]).depth).toBeCloseTo(3, 2);
    expect(holdStill(2.8, 2, 1, [thick]).depth).toBeCloseTo(2.8, 2);
  });

  it('stops in bone that is thinner than twice the limit', () => {
    // 7 mm of bone, limit 4 mm: the inner surface stays.
    expect(holdStill(4, 2.5, 1.25, [plate].map((mesh) => ({ ...mesh, positions: mesh.positions.map((v, i) => (i % 3 === 2 ? v - 3.5 : v)) }))).depth).toBeCloseTo(4, 2);
  });

  it('leaves a wall that is a little thicker than the limit closed, with any burr and at any slant', () => {
    const burrs: [string, (center: Vec3, axis: Vec3) => ToolSolid][] = [
      ['round', (center) => ball(center, 3)],
      ['match head', (center, axis) => ({ kind: 'matchhead', a: along(center, axis, -14), b: center, radius: 3 })],
      ['flat', (center, axis) => ({ kind: 'frustum', a: along(center, axis, -14), b: along(center, axis, 3), radiusA: 3, radiusB: 3 })],
    ];
    for (const thick of [3.05, 3.5, 5]) for (const degrees of [0, 30, 60]) for (const [name, burr] of burrs) {
      const what = `${name}, ${thick} mm, ${degrees} degrees`;
      const axis: Vec3 = [Math.sin((degrees * Math.PI) / 180), 0, -Math.cos((degrees * Math.PI) / 180)];
      // So thick along the line of sight
      const wall = box([60, 60, thick * -axis[2]], 6, [0, 0, (thick * axis[2]) / 2]);
      let depth = 0;
      let made = true;
      // From outside of the bone to beyond it, in steps that are as long as a bite
      for (let forward = -4; forward < 8 && made; forward += 1.4) {
        const bite = limitedBite((center) => burr(center, axis), { center: along([0, 0, 0], axis, forward), from: null }, axis, 1.4, 3, [wall]);
        made = Boolean(bite);
        if (bite) depth = burrDepth(burr(bite.center, axis), axis, [wall]);
      }
      expect(made, what).toBe(false);
      expect(depth, what).toBeGreaterThan(2.9);
      expect(depth, what).toBeLessThan(3.02);
    }
  });

  it('makes a bite shorter until nothing of it is too deep', () => {
    // On a ridge the place where the burr reaches deepest changes while it is drawn back.
    const ridge = warped(box([40, 40, 12], 20, [0, 0, -6]), (x, y, z) => [x, y, z - 0.9 * Math.abs(x)]);
    const made = limitedBite(round(3), { center: [1, 0, 0.4], from: null }, DOWN, 1.4, 3, [ridge], 0.05)!;
    expect(made.from).toBeNull();
    expect(burrDepth(ball(made.center, 3), DOWN, [ridge], 0.05)).toBeLessThan(3.02);
  });

  it('measures from the surface it is given, whatever has been drilled since', () => {
    // The pit is 3 mm deep already, by strokes that were stored: with the surface from before them the limit of 3 mm is reached,
    const resting: Vec3 = [0, 0, -3 + 2.5 - 1.25];
    expect(limitedBite(round(2.5), { center: resting, from: null }, DOWN, 1.25, 3, [thick])).toBeNull();
    // while a surface that has the pit in it would let the drill go on for another 3 mm.
    const pitted = box([60, 60, 27], 6, [0, 0, -16.5]);
    expect(limitedBite(round(2.5), { center: resting, from: null }, DOWN, 1.25, 3, [pitted])).toEqual({ center: resting, from: null });
  });

  it('does not join a bite to the one before when the way between them goes too deep', () => {
    const ridge = box([2, 60, 20], 2, [0, 0, -10]);
    const [from, center]: Vec3[] = [[-5, 0, -1], [5, 0, -1]];
    // Across the ridge the burr would cut 3 mm into it; on either side there is nothing to cut.
    expect(limitedBite(round(2), { center, from }, DOWN, 1, 2, [ridge])).toEqual({ center, from: null });
    expect(limitedBite(round(2), { center, from }, DOWN, 1, 4, [ridge])).toEqual({ center, from });
  });

  it('makes no bite where the burr is put beyond the limit', () => {
    // No feed: the burr is where the pointer is.
    expect(limitedBite(round(2), { center: [0, 0, -1], from: null }, DOWN, 0, 2, [thick])).toBeNull();
    expect(limitedBite(round(2), { center: [0, 0, 0.5], from: null }, DOWN, 0, 2, [thick])).toEqual({ center: [0, 0, 0.5], from: null });
  });
});

describe('a line through what a round tool has removed', () => {
  let seed = 7;
  const random = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const point = (size: number): Vec3 => [0, 1, 2].map(() => (random() - 0.5) * size) as Vec3;

  it('is inside exactly where it is nearer to the axis than the radius, from any side', () => {
    const wrong: unknown[] = [];
    const met = [0, 0];
    for (let i = 0; i < 2000; i++) {
      const a = point(20);
      // A ball, a line along the axis, one across it, and any other; from near and from far away, as in a parallel view
      const kind = i % 4;
      const b = kind ? point(20) : a;
      const way = normalize(kind === 1 ? sub(b, a) : kind === 2 ? [b[1] - a[1], a[0] - b[0], 0] : point(2));
      const radius = 1 + 4 * random();
      const away = i % 8 < 4 ? 0 : 2000;
      const origin = along(point(20), way, -away);
      const found = throughCapsule({ a, b, radius }, origin, way);
      met[found ? 1 : 0]++;
      for (let t = away - 40; t < away + 40; t += 0.7) {
        const d = fromAxis(along(origin, way, t), a, b) - radius;
        if (Math.abs(d) > 1e-6 && Boolean(found && t > found[0] && t < found[1]) !== d < 0) wrong.push([i, t, d]);
      }
      for (const end of found ?? []) if (Math.abs(fromAxis(along(origin, way, end), a, b) - radius) > 1e-6) wrong.push([i, end]);
    }
    expect(wrong).toEqual([]);
    expect(Math.min(...met)).toBeGreaterThan(200);
  });

  it('leaves the stretches beside the holes', () => {
    const hole = (at: number, radius: number) => ({ a: [at, 0, 0] as Vec3, b: [at, 0, 5] as Vec3, radius });
    const left = (...holes: ReturnType<typeof hole>[]) => beside([[2, 10], [12, 20]], holes, [0, 0, 0], [1, 0, 0]);
    expect(left()).toEqual([[2, 10], [12, 20]]);
    expect(left(hole(6, 1))).toEqual([[2, 5], [7, 10], [12, 20]]);
    expect(left(hole(11, 3), hole(1, 1.5))).toEqual([[2.5, 8], [14, 20]]);
    expect(left(hole(6, 5), hole(16, 4))).toEqual([]);
  });
});
