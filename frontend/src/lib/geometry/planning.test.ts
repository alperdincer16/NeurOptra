import { describe, expect, it } from 'vitest';
import { corridorAnalysis, corridorClearance, corridorFibers, fiberClearance, surfaceRelation, type CorridorProfile } from './analysis';
import { surfaceClearance } from './clearance';
import type { MeshData, Vec3 } from './mesh';
import { mergeMeshes } from './parts';
import { pathClearance, pathInside } from './path';
import { bruteDistance } from './testing/inspect';
import { box, flipped, icosphere, randomizer, sheet, translated, tube, warped } from './testing/shapes';

/**
 * Distance of a point from the wall of the corridor, negative inside, written down from the
 * definition: seen in the plane through a step of the path and the point, the outline of the solid
 * is a straight wall with a quarter circle around each end of the step.
 */
function gapAt({ path, radii }: CorridorProfile, x: Vec3): number {
  let smallest = Infinity;
  for (let i = 1; i < path.length; i++) {
    const [p, q] = [path[i - 1], path[i]];
    const length = Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
    const axis = [0, 1, 2].map((k) => (q[k] - p[k]) / length);
    const depth = [0, 1, 2].reduce((sum, k) => sum + (x[k] - p[k]) * axis[k], 0);
    const across = Math.hypot(...[0, 1, 2].map((k) => x[k] - p[k] - depth * axis[k]));
    const [from, to] = [radii[i - 1], radii[i]];
    const u = Math.min(1, Math.max(0, (depth * length + (across - from) * (to - from)) / (length ** 2 + (to - from) ** 2)));
    let wall = Math.hypot(depth - u * length, across - from - u * (to - from));
    let inside = across <= from + ((to - from) * depth) / length;
    if (depth < 0 || depth > length) {
      const [reach, radius] = depth < 0 ? [Math.hypot(depth, across), from] : [Math.hypot(depth - length, across), to];
      wall = Math.min(wall, Math.abs(reach - radius));
      inside = reach <= radius;
    }
    smallest = Math.min(smallest, inside ? -wall : wall);
  }
  return smallest;
}

/** A straight corridor along z as a surface: its outline turned around the line in steps of 2 degrees. It lies within the solid by 0.002 mm at most. */
function turned({ path, radii: [from, to] }: CorridorProfile): MeshData {
  const outline: [number, number][] = [];
  for (let a = 0; a <= 90; a += 2) outline.push([-from * Math.cos((a * Math.PI) / 180), from * Math.sin((a * Math.PI) / 180)]);
  for (let a = 0; a <= 90; a += 2) outline.push([path[1][2] + to * Math.sin((a * Math.PI) / 180), to * Math.cos((a * Math.PI) / 180)]);
  const wall = tube(1, outline.length - 1, 180, outline.length - 1);
  return warped(wall, (x, y, row) => [x * outline[Math.round(row)][1], y * outline[Math.round(row)][1], outline[Math.round(row)][0]]);
}

/** Smallest gap over a fine grid of points on every triangle. Never below the true value, and close to it. */
function sampledMargin(profile: CorridorProfile, { positions, indices }: MeshData, n = 40): number {
  let smallest = Infinity;
  for (let c = 0; c < indices.length; c += 3) {
    const [a, b, d] = [0, 1, 2].map((k) => [0, 1, 2].map((axis) => positions[3 * indices[c + k] + axis]));
    for (let i = 0; i <= n; i++) {
      for (let j = 0; i + j <= n; j++) {
        const [u, v] = [i / n, j / n];
        smallest = Math.min(smallest, gapAt(profile, [0, 1, 2].map((axis) => (1 - u - v) * a[axis] + u * b[axis] + v * d[axis]) as Vec3));
      }
    }
  }
  return smallest;
}

/** 30 mm wide at the entry, 4 mm at the target, 70 mm deep */
const CONE: CorridorProfile = { path: [[0, 0, 0], [0, 0, 70]], radii: [15, 2] };
const radiusAt = (depth: number): number => 15 - (13 * depth) / 70;
/** What is left of a gap across the line when it is measured at a right angle to the wall of that cone */
const SLANT = 1 / Math.hypot(1, 13 / 70);

const single = (...corners: Vec3[]): MeshData => ({ positions: Float32Array.from(corners.flat()), indices: Uint32Array.of(0, 1, 2) });
/** An obstacle as small as a point */
const speck = ([x, y, z]: Vec3): MeshData => single([x, y, z], [x + 1e-3, y + 1e-3, z], [x + 1e-3, y - 1e-3, z]);

function streamlines(fibers: Vec3[][]): { points: Float32Array; offsets: Uint32Array } {
  const offsets = new Uint32Array(fibers.length + 1);
  const points = new Float32Array(3 * fibers.reduce((sum, fiber) => sum + fiber.length, 0));
  let at = 0;
  fibers.forEach((fiber, s) => {
    offsets[s] = at;
    for (const point of fiber) points.set(point, 3 * at++);
  });
  offsets[fibers.length] = at;
  return { points, offsets };
}
/** Straight fiber parallel to the x axis with a point every `step` mm */
const along = (y: number, z: number, step = 1, half = 30): Vec3[] => Array.from({ length: Math.round((2 * half) / step) + 1 }, (_, i): Vec3 => [-half + i * step, y, z]);

describe('margin of a corridor', () => {
  it('compares each obstacle with the radius at its own depth', () => {
    // One obstacle 6 mm from the line at 65 mm depth, one 10 mm from it at 5 mm depth
    const deep = icosphere(1, 3, [7, 0, 65]);
    const shallow = icosphere(1, 3, [11, 0, 5]);
    const both = mergeMeshes([deep, shallow]);
    const found = corridorClearance(CONE, both);
    expect(found.marginMm).toBeCloseTo((11 - radiusAt(5)) * SLANT - 1, 1);
    expect(found.alongMm).toBeCloseTo(5, 0);
    expect(found.radiusMm).toBeCloseTo(radiusAt(found.alongMm), 9);
    expect((found.distanceMm - found.radiusMm) * SLANT).toBeCloseTo(found.marginMm, 9);
    // The center line comes closest to the deep one, where the corridor is narrow: that place alone says +3.0 mm
    const line = pathClearance(CONE.path, both);
    expect(line.alongMm).toBeGreaterThan(60);
    expect((line.distanceMm - radiusAt(line.alongMm)) * SLANT).toBeCloseTo(3.02, 1);
    // Each obstacle on its own
    expect(corridorClearance(CONE, deep).marginMm).toBeCloseTo((7 - radiusAt(65)) * SLANT - 1, 1);
    expect(corridorClearance(CONE, shallow).marginMm).toBeCloseTo(found.marginMm, 9);
  });

  it('is taken at a right angle to the wall where the corridor narrows or widens', () => {
    // A flat triangle 3 mm off the wall and parallel to it, halfway down a corridor that widens by 1 mm for every 2 mm of depth
    const profile: CorridorProfile = { path: [[0, 0, 0], [0, 0, 40]], radii: [5, 25] };
    const slant = Math.hypot(1, 0.5);
    const at = (up: number, y: number): Vec3 => [15 + (3 + 0.5 * up) / slant, y, 20 + (up - 1.5) / slant];
    const triangle = single(at(-6, -4), at(6, -4), at(0, 5));
    const found = corridorClearance(profile, triangle);
    expect(found.marginMm).toBeCloseTo(3, 5);
    // Measured across the line the gap is wider at that place
    expect(found.distanceMm - found.radiusMm).toBeCloseTo(3 * slant, 5);
    // The same corridor from its other end
    expect(corridorClearance({ path: profile.path.toReversed(), radii: [25, 5] }, triangle).marginMm).toBeCloseTo(3, 5);
    // Within the corridor, 5 mm from its wall when measured across the line
    expect(corridorClearance(profile, speck([10, 0, 20])).marginMm).toBeCloseTo(-5 / slant, 5);
    // The wall of a tube stands at a right angle to that gap everywhere
    expect(corridorClearance({ path: profile.path, radii: [15, 15] }, single([18, -4, 10], [18, 4, 10], [18, 0, 30])).marginMm).toBeCloseTo(3, 9);
  });

  it('is the distance between a surface and the corridor as a solid', () => {
    const random = randomizer(17);
    let apart = 0;
    for (let n = 0; n < 24; n++) {
      const profile: CorridorProfile = { path: [[0, 0, 0], [0, 0, 10 + random() * 40]], radii: [random() * 16, random() * 16] };
      const point = (): Vec3 => [(random() - 0.3) * 50, (random() - 0.5) * 50, (random() - 0.2) * 90];
      const triangle = single(point(), point(), point());
      const found = corridorClearance(profile, triangle);
      const solid = turned(profile);
      const { distanceMm } = surfaceClearance(solid, triangle);
      if (found.marginMm > 0) {
        apart++;
        expect(found.marginMm).toBeLessThanOrEqual(distanceMm + 1e-5);
        expect(found.marginMm).toBeGreaterThan(distanceMm - 0.003);
      } else {
        // The place that lies deepest, as far from the wall as the margin says
        expect(bruteDistance(solid, found.pointB)).toBeCloseTo(-found.marginMm, 2);
      }
    }
    expect(apart).toBeGreaterThan(8);
    expect(apart).toBeLessThan(20);
  });

  it('changes by no more than the obstacle moves, also past the ends of the corridor', () => {
    // 60 mm wide at the entry, 4 mm at the target, 50 mm deep. An obstacle passes along it, 20 mm from its line.
    const profile: CorridorProfile = { path: [[0, 0, 0], [0, 0, 50]], radii: [30, 2] };
    const margin = (z: number): number => corridorClearance(profile, speck([20, 0, z])).marginMm;
    let before = margin(-40);
    for (let z = -39.75; z <= 80; z += 0.25) {
      const now = margin(z);
      expect(Math.abs(now - before)).toBeLessThanOrEqual(0.25 + 1e-6);
      expect(now).toBeCloseTo(gapAt(profile, [20, 0, z]), 5);
      before = now;
    }
    // Just beyond the target the nearest wall lies up the corridor and not at its tip: 16.7 mm away, not 18.1 mm
    expect(margin(52)).toBeCloseTo((20 - 2 + (2 * 28) / 50) / Math.hypot(1, 28 / 50), 5);
  });

  it('finds the rim of a wide end from beside the corridor and from beyond its narrow end', () => {
    const profile: CorridorProfile = { path: [[0, 0, 0], [0, 0, 3]], radii: [2, 30] };
    expect(corridorClearance(profile, speck([36, 0, 1])).marginMm).toBeCloseTo(Math.hypot(6, 2), 5);
    // Seen from the side this strip runs from (60, 2) to (40, -20), and the rim is the point (30, 3)
    const found = corridorClearance(profile, single([60, 0, 2], [40, 0, -20], [60, 0.01, 2]));
    expect(found.marginMm).toBeCloseTo((30 * 22 + 1 * 20) / Math.hypot(20, 22), 5);
    expect(found.pointB[2]).toBeCloseTo(-12.4, 1);
  });

  it('is the distance of the path minus the radius for a tube, and the distance itself for a line', () => {
    const random = randomizer(11);
    const surface = warped(icosphere(30, 6), (x, y, z) => [x * 1.2 + 4 * Math.sin(y / 7), y, z * 0.8]);
    for (let n = 0; n < 12; n++) {
      const path: Vec3[] = [0, 1, 2].map(() => [(random() - 0.5) * 120, (random() - 0.5) * 120, (random() - 0.5) * 120] as Vec3);
      const line = pathClearance(path, surface);
      const bare = corridorClearance({ path, radii: [0, 0, 0] }, surface);
      expect(bare.marginMm).toBeCloseTo(line.distanceMm, 4);
      const tubed = corridorClearance({ path, radii: [3, 3, 3] }, surface);
      expect(tubed.marginMm).toBeCloseTo(line.distanceMm - 3, 4);
      if (line.distanceMm > 0) expect(tubed.alongMm).toBeCloseTo(line.alongMm, 2);
    }
  });

  it('agrees with a fine sampling of the surface for cones, bends and single triangles', () => {
    const random = randomizer(5);
    const point = (reach: number): Vec3 => [(random() - 0.5) * reach, (random() - 0.5) * reach, (random() - 0.5) * reach];
    for (let n = 0; n < 60; n++) {
      const path = n % 3 === 0 ? [point(60), point(60), point(60)] : [point(60), point(60)];
      const profile: CorridorProfile = { path, radii: path.map(() => random() * 12) };
      const triangle = single(point(80), point(80), point(80));
      const found = corridorClearance(profile, triangle);
      const sampled = sampledMargin(profile, triangle, 120);
      // The grid can miss the smallest place by its spacing, but never lies below it
      expect(found.marginMm).toBeLessThanOrEqual(sampled + 1e-6);
      expect(found.marginMm).toBeGreaterThan(sampled - 0.9);
      // The place that is reported lies on the triangle and has that gap
      expect(bruteDistance(triangle, found.pointB)).toBeLessThan(1e-4);
      expect(gapAt(profile, found.pointB)).toBeCloseTo(found.marginMm, 4);
      expect(Math.hypot(...found.pointB.map((value, axis) => value - found.pointA[axis]))).toBeCloseTo(found.distanceMm, 6);
    }
    // A whole surface, with the path beside it, through it and ending inside it
    const surface = warped(icosphere(20, 5), (x, y, z) => [x + 3 * Math.sin(z / 5), y * 1.3, z]);
    for (const path of [[[40, 0, -30], [28, 5, 30]], [[-40, 3, 2], [45, -4, 8]], [[0, 50, 0], [0, 10, 0], [5, 2, 3]]] as Vec3[][]) {
      const profile: CorridorProfile = { path, radii: path.map((_, i) => 9 - 3 * i) };
      const found = corridorClearance(profile, surface);
      const sampled = sampledMargin(profile, surface, 12);
      expect(found.marginMm).toBeLessThanOrEqual(sampled + 1e-6);
      expect(found.marginMm).toBeGreaterThan(sampled - 0.4);
      expect(bruteDistance(surface, found.pointB)).toBeLessThan(1e-4);
      expect(gapAt(profile, found.pointB)).toBeCloseTo(found.marginMm, 4);
    }
  });

  it('reads minus the distance to the wall of the corridor where the center line passes through a surface', () => {
    // A wall across the path at 35 mm depth, where the corridor has 8.5 mm of radius
    const wall = translated(sheet(200, 200, 4, 4), [0, 0, 35]);
    const found = corridorClearance(CONE, wall);
    expect(found.marginMm).toBeCloseTo(-8.5 * SLANT, 6);
    expect(corridorClearance({ path: CONE.path, radii: [8.5, 8.5] }, wall).marginMm).toBeCloseTo(-8.5, 6);
    expect(found.distanceMm).toBeCloseTo(0, 6);
    expect(found.alongMm).toBeCloseTo(35, 6);
    expect(corridorClearance({ path: CONE.path, radii: [0, 0] }, wall).marginMm).toBeCloseTo(0, 9);
  });

  it('is rounded beyond the target and at the entry', () => {
    // A wall 1.5 mm beyond the target of a corridor that is 2 mm wide in radius there
    const beyond = translated(sheet(200, 200, 2, 2), [0, 0, 71.5]);
    expect(corridorClearance(CONE, beyond).marginMm).toBeCloseTo(-0.5, 6);
    const before = translated(sheet(200, 200, 2, 2), [0, 0, -20]);
    expect(corridorClearance(CONE, before).marginMm).toBeCloseTo(5, 6);
  });

  it('reports the inside of closed surfaces and what lies in front of the entry in the same call', () => {
    const ball = icosphere(10, 4, [0, 0, 30]);
    const found = corridorAnalysis(CONE, ball, [[0, 0, -250], [0, 0, -1.5]]);
    expect(found.closed).toBe(true);
    expect(found.inside).toHaveLength(1);
    expect(found.inside[0].fromMm).toBeCloseTo(20, 0);
    expect(found.inside[0].toMm).toBeCloseTo(40, 0);
    expect(found.ahead).toEqual([]);
    expect(found.near.marginMm).toBeCloseTo(-radiusAt(20) * SLANT, 1);
    const cup = tube(10, 20, 24, 4);
    expect(corridorAnalysis(CONE, translated(cup, [0, 0, 20]), null)).toMatchObject({ closed: false, inside: [], ahead: [] });
  });

  it('refuses a corridor it cannot understand', () => {
    const ball = icosphere(10, 2);
    expect(() => corridorClearance({ path: [], radii: [] }, ball)).toThrow('The path has no points.');
    expect(() => corridorClearance({ path: [[0, 0, 0], [0, 0, 5]], radii: [1] }, ball)).toThrow(/one radius for each point/);
    expect(() => corridorClearance({ path: [[0, 0, 0], [0, 0, 5]], radii: [1, -1] }, ball)).toThrow(/not a valid length/);
    expect(() => corridorClearance(CONE, { positions: new Float32Array(0), indices: new Uint32Array(0) })).toThrow('This surface is empty.');
    // A path that stays in one place is a ball
    expect(corridorClearance({ path: [[30, 0, 0], [30, 0, 0]], radii: [2, 4] }, ball).marginMm).toBeCloseTo(20 - 4, 1);
  });
});

describe('fibers and a corridor', () => {
  it('counts a fiber by the radius where it passes', () => {
    // Ten fibers 6 mm from the line: outside the corridor near the target, inside it under the entry
    const deep = streamlines(Array.from({ length: 10 }, (_, i) => along(6 + i * 0.1, 65)));
    const atTarget = corridorFibers(CONE, deep.points, deep.offsets)!;
    expect(atTarget).toMatchObject({ crossing: 0, total: 10 });
    expect(atTarget.marginMm).toBeCloseTo((6 - radiusAt(65)) * SLANT, 2);
    const shallow = streamlines(Array.from({ length: 10 }, (_, i) => along(6 + i * 0.1, 5)));
    const atEntry = corridorFibers(CONE, shallow.points, shallow.offsets)!;
    expect(atEntry).toMatchObject({ crossing: 10, total: 10 });
    expect(atEntry.marginMm).toBeCloseTo((6 - radiusAt(5)) * SLANT, 2);
  });

  it('follows the fibers between their stored points', () => {
    const random = randomizer(3);
    // The same fibers stored finely and with two points only give the same numbers
    const lines = Array.from({ length: 40 }, (): [number, number] => [(random() - 0.5) * 40, random() * 80 - 5]);
    const fine = streamlines(lines.map(([y, z]) => along(y, z, 0.25)));
    const coarse = streamlines(lines.map(([y, z]) => along(y, z, 60)));
    const [a, b] = [corridorFibers(CONE, fine.points, fine.offsets)!, corridorFibers(CONE, coarse.points, coarse.offsets)!];
    expect(b.crossing).toBe(a.crossing);
    expect(b.crossing).toBe(lines.filter(([y, z]) => gapAt(CONE, [0, y, z]) <= 0).length);
    expect(b.crossing).toBeGreaterThan(3);
    expect(b.crossing).toBeLessThan(37);
    expect(b.marginMm).toBeCloseTo(a.marginMm, 5);
    expect(b.marginMm).toBeCloseTo(Math.min(...lines.map(([y, z]) => gapAt(CONE, [0, y, z]))), 5);
  });

  it('counts fibers within half a millimeter of a bare line or a thin electrode', () => {
    const lines = streamlines([along(0.3, 20), along(0.45, 30), along(0.7, 40), along(5, 50)]);
    const bare = corridorFibers({ path: CONE.path, radii: [0, 0] }, lines.points, lines.offsets)!;
    expect(bare).toMatchObject({ crossing: 2, total: 4 });
    expect(bare.marginMm).toBeCloseTo(0.3, 5);
    // An electrode of 1.27 mm: fibers within its radius
    const electrode = corridorFibers({ path: CONE.path, radii: [0.635, 0.635] }, lines.points, lines.offsets)!;
    expect(electrode).toMatchObject({ crossing: 2, total: 4 });
    expect(electrode.marginMm).toBeCloseTo(0.3 - 0.635, 5);
  });

  it('agrees with a fine sampling of bent fibers', () => {
    const random = randomizer(8);
    const bent = Array.from({ length: 30 }, (): Vec3[] => {
      let at: Vec3 = [(random() - 0.5) * 50, (random() - 0.5) * 50, random() * 70];
      return Array.from({ length: 8 }, () => (at = [at[0] + (random() - 0.5) * 30, at[1] + (random() - 0.5) * 30, at[2] + (random() - 0.5) * 30]));
    });
    const profile: CorridorProfile = { path: [[0, 0, 0], [5, 3, 40], [0, 0, 70]], radii: [10, 6, 1] };
    let smallest = Infinity;
    let crossing = 0;
    for (const fiber of bent) {
      let own = Infinity;
      for (let i = 1; i < fiber.length; i++) {
        for (let k = 0; k <= 2000; k++) own = Math.min(own, gapAt(profile, [0, 1, 2].map((axis) => fiber[i - 1][axis] + (k / 2000) * (fiber[i][axis] - fiber[i - 1][axis])) as Vec3));
      }
      smallest = Math.min(smallest, own);
      if (own <= 0) crossing++;
    }
    const lines = streamlines(bent);
    const found = corridorFibers(profile, lines.points, lines.offsets)!;
    expect(found.marginMm).toBeLessThanOrEqual(smallest + 1e-6);
    expect(found.marginMm).toBeGreaterThan(smallest - 0.05);
    expect(found.crossing).toBe(crossing);
    expect(found.total).toBe(30);
  });

  it('has nothing to say about a tract without points', () => {
    expect(corridorFibers(CONE, new Float32Array(0), Uint32Array.of(0))).toBeNull();
    expect(() => corridorFibers(CONE, new Float32Array(6), Uint32Array.of(0, 5))).toThrow('The tract data is damaged. Load it again.');
  });
});

describe('fibers and a surface', () => {
  const tumor = icosphere(10, 6);
  /** Twenty straight fibers around the tumor: the closest passes 15 mm from its center, each next one 0.5 mm further out */
  const passing = Array.from({ length: 20 }, (_, i) => along((15 + i * 0.5) * Math.cos(i * 0.3), (15 + i * 0.5) * Math.sin(i * 0.3), 4));

  it('measures fibers that pass a tumor', () => {
    const lines = streamlines(passing);
    const found = fiberClearance(lines.points, lines.offsets, tumor, 2)!;
    expect(found.distanceMm).toBeGreaterThan(4.9);
    expect(found.distanceMm).toBeLessThan(5.1);
    expect(found).toMatchObject({ through: 0, within: 0, total: 20 });
    expect(Math.hypot(...found.pointB)).toBeCloseTo(10, 0);
    expect(Math.hypot(...found.pointA)).toBeCloseTo(15, 0);
    // Counted within a wider margin: the fibers lie 0.5 mm apart
    expect(fiberClearance(lines.points, lines.offsets, tumor, 6.2)!.within).toBe(3);
  });

  it('reads 0 for a fiber through the tumor, also when its stored points lie far outside', () => {
    const lines = streamlines([...passing, [[-60, 0, 0], [60, 0, 0]]]);
    const found = fiberClearance(lines.points, lines.offsets, tumor, 2)!;
    expect(found).toMatchObject({ distanceMm: 0, through: 1, within: 1, total: 21 });
    expect(Math.hypot(...found.pointA)).toBeCloseTo(10, 0);
  });

  it('counts a fiber that lies wholly inside a closed surface, and none inside an open one', () => {
    const inside = streamlines([...passing, along(0, 0, 1, 3)]);
    expect(fiberClearance(inside.points, inside.offsets, tumor, 2)).toMatchObject({ distanceMm: 0, through: 1, within: 1, total: 21 });
    const open = tube(10, 40, 32, 8);
    const within = streamlines([[[0, 0, 15], [0, 0, 25]]]);
    const found = fiberClearance(within.points, within.offsets, open, 2)!;
    expect(found.through).toBe(0);
    expect(found.distanceMm).toBeCloseTo(10 * Math.cos(Math.PI / 32), 2);
  });

  it('agrees with the distance of each stretch taken as a path', () => {
    const random = randomizer(21);
    const surface = warped(icosphere(12, 5), (x, y, z) => [x * 1.4, y + 2 * Math.sin(x / 3), z]);
    const bent = Array.from({ length: 25 }, (): Vec3[] => {
      let at: Vec3 = [(random() - 0.5) * 60, (random() - 0.5) * 60, (random() - 0.5) * 60];
      return Array.from({ length: 6 }, () => (at = [at[0] + (random() - 0.5) * 24, at[1] + (random() - 0.5) * 24, at[2] + (random() - 0.5) * 24]));
    });
    const each = bent.map((fiber) => pathClearance(fiber, surface).distanceMm);
    const lines = streamlines(bent);
    const found = fiberClearance(lines.points, lines.offsets, surface, 3)!;
    expect(found.distanceMm).toBeCloseTo(Math.min(...each), 5);
    expect(found.through).toBe(each.filter((d) => d === 0).length);
    expect(found.within).toBe(each.filter((d) => d <= 3).length);
    expect(found.through).toBeGreaterThan(0);
    expect(found.within).toBeLessThan(25);
  });
});

describe('what a cavity has outside of the solid around it', () => {
  /** The cavity reaches from x = 2 to x = 22, the ball around it ends at 20. */
  const hollow = mergeMeshes([icosphere(20, 10), flipped(icosphere(10, 10, [12, 0, 0]))]);

  // Also where the surface is inside out as a whole
  it.each([['outwards', hollow], ['inwards', flipped(hollow)]])('is not inside, in a surface that faces %s', (_, surface) => {
    const stretches = pathInside([[30, 0.1, 0.2], [-30, 0.1, 0.2]], surface);
    expect(stretches.map((s) => [s.fromMm, s.toMm].map(Math.round))).toEqual([[28, 50]]);

    const beside = streamlines([[[21, -0.5, 0], [21, 0.5, 0]]]);
    const fibers = fiberClearance(beside.points, beside.offsets, surface, 2)!;
    expect(fibers).toMatchObject({ through: 0, within: 1, total: 1 });
    expect(fibers.distanceMm).toBeCloseTo(1, 1);
    const through = streamlines([[[-10, -0.5, 0], [-10, 0.5, 0]]]);
    expect(fiberClearance(through.points, through.offsets, surface, 2)).toMatchObject({ distanceMm: 0, through: 1 });

    expect(surfaceRelation(surface, icosphere(0.5, 3, [21, 0, 0])).relation).toBe('apart');
    expect(surfaceRelation(surface, icosphere(0.5, 3, [-10, 0, 0])).relation).toBe('b-in-a');
  });

  it('leaves a part that is inside out its inside', () => {
    const wrong = mergeMeshes([icosphere(20, 10), flipped(icosphere(10, 10, [40, 0, 0]))]);
    expect(pathInside([[-30, 0.1, 0.2], [60, 0.1, 0.2]], wrong).map((s) => [s.fromMm, s.toMm].map(Math.round))).toEqual([[10, 50], [60, 80]]);
  });
});

describe('how two objects lie to each other', () => {
  const tumor = icosphere(10, 6);
  /** A vessel of 2 mm along z whose axis passes the center of the tumor at this distance */
  const vessel = (distance: number): MeshData => translated(tube(1, 60, 16, 30, true), [distance, 0, -30]);

  it('measures a vessel that passes a tumor', () => {
    const found = surfaceRelation(tumor, vessel(14));
    expect(found.relation).toBe('apart');
    expect(found.distanceMm).toBeGreaterThan(2.8);
    expect(found.distanceMm).toBeLessThan(3.2);
    expect(found.distanceMm).toBe(surfaceClearance(tumor, vessel(14)).distanceMm);
    expect(Math.hypot(...found.pointA)).toBeCloseTo(10, 0);
  });

  it('reads 0 and touching for a vessel through the tumor', () => {
    expect(surfaceRelation(tumor, vessel(4))).toMatchObject({ distanceMm: 0, relation: 'touching' });
  });

  it('says that a structure lies inside the tumor instead of giving the distance to its wall', () => {
    const small = icosphere(2, 3, [5, 0, 0]);
    const found = surfaceRelation(tumor, small);
    expect(found.relation).toBe('b-in-a');
    // The surfaces are 3 mm apart, which is not a clearance
    expect(found.distanceMm).toBeGreaterThan(2.8);
    expect(found.distanceMm).toBeLessThan(3.2);
    expect(surfaceRelation(small, tumor).relation).toBe('a-in-b');
    // One of several separate parts inside is enough
    expect(surfaceRelation(tumor, mergeMeshes([icosphere(2, 3, [30, 0, 0]), small])).relation).toBe('b-in-a');
    expect(surfaceRelation(tumor, mergeMeshes([icosphere(2, 3, [30, 0, 0]), icosphere(2, 3, [0, 30, 0])])).relation).toBe('apart');
  });

  it('claims no inside for a surface with openings', () => {
    const open = tube(10, 40, 32, 8);
    const small = icosphere(2, 3, [0, 0, 20]);
    expect(surfaceRelation(open, small).relation).toBe('apart');
    // The open surface itself can lie inside a closed one
    expect(surfaceRelation(box([40, 40, 60], 1, [0, 0, 20]), open).relation).toBe('b-in-a');
  });
});
