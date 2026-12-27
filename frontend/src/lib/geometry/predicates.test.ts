import { describe, expect, it } from 'vitest';
import { ENTERS, IN_PLANE, LEAVES, MISSES, segmentCrossing, sideOfPlane, TOUCHES, trianglesIntersect, turn } from './predicates';
import { randomizer } from './testing/shapes';

const triangle = (...corners: number[]): Float32Array => Float32Array.from(corners);
const meet = (a: number[], b: number[]): boolean => {
  const result = trianglesIntersect(triangle(...a), 0, triangle(...b), 0);
  expect(trianglesIntersect(triangle(...b), 0, triangle(...a), 0)).toBe(result);
  return result;
};

/** Independent reference: rational arithmetic on small integer coordinates cannot round */
const exactSide = (p: number[]): number => {
  const [ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz] = p.map(BigInt);
  const [ux, uy, uz, vx, vy, vz, wx, wy, wz] = [bx - ax, by - ay, bz - az, cx - ax, cy - ay, cz - az, dx - ax, dy - ay, dz - az];
  const value = (uy * vz - uz * vy) * wx + (uz * vx - ux * vz) * wy + (ux * vy - uy * vx) * wz;
  return value > 0n ? 1 : value < 0n ? -1 : 0;
};

describe('exact predicates', () => {
  it('knows the side of a plane, exactly on it included', () => {
    expect(sideOfPlane(0, 0, 0, 1, 0, 0, 0, 1, 0, 0.2, 0.3, 1)).toBeGreaterThan(0);
    expect(sideOfPlane(0, 0, 0, 1, 0, 0, 0, 1, 0, 0.2, 0.3, -1)).toBeLessThan(0);
    const random = randomizer(3);
    const seen = [0, 0, 0];
    for (let i = 0; i < 20_000; i++) {
      // a coarse lattice far from the origin makes exact zeros and cancellation frequent
      const p = Array.from({ length: 12 }, () => 8_000_000 + Math.floor(6 * random()));
      const expected = exactSide(p);
      seen[expected + 1]++;
      const [a, b, c, d, e, f, g, h, j, k, l, m] = p.map((x) => x / 1024);
      expect(Math.sign(sideOfPlane(a, b, c, d, e, f, g, h, j, k, l, m))).toBe(expected);
    }
    expect(Math.min(...seen)).toBeGreaterThan(1000);
  });

  it('resolves points that miss a sloping plane by one unit in the last place', () => {
    const up = Math.fround(0.1);
    const one = 2 ** -27;
    const at = (z: number): number => sideOfPlane(0, 0, 0, 1, 0, up, 0, 1, up, 0.5, 0.5, z);
    expect(at(up)).toBe(0);
    expect(at(up + one)).toBeGreaterThan(0);
    expect(at(up - one)).toBeLessThan(0);
    expect(turn(0, 0, 3 * 2 ** -20, 2 ** -20, 3, 1)).toBe(0);
    expect(turn(0, 0, 3, 1, 6, Math.fround(2 + 2 ** -22))).toBeGreaterThan(0);
  });

  it('detects intersections, touching included', () => {
    const base = [0, 0, 0, 4, 0, 0, 0, 4, 0];
    expect(meet(base, [1, 1, -1, 1, 1, 1, 9, 9, 1])).toBe(true); // passes through
    expect(meet(base, [1, 1, 0, 1, 1, 5, 2, 2, 5])).toBe(true); // corner on the face
    expect(meet(base, [1, 1, 2 ** -40, 1, 1, 5, 2, 2, 5])).toBe(false); // corner just above it
    expect(meet(base, [2, 2, -1, 2, 2, 1, 9, 9, 0])).toBe(true); // through the slanted edge
    expect(meet(base, [2, Math.fround(2 + 2 ** -22), -1, 2, Math.fround(2 + 2 ** -22), 1, 9, 9, 0])).toBe(false);
    expect(meet(base, [0, 0, 0, -1, -1, 1, -1, -1, -1])).toBe(true); // shared position
    expect(meet(base, [5, 5, -1, 5, 5, 1, 9, 9, 0])).toBe(false);
  });

  it('handles triangles in one plane', () => {
    for (const tilt of [0, 0.25, -3]) {
      const lift = (p: number[]): number[] => p.flatMap((x, i) => (i % 2 === 0 ? [] : [p[i - 1], x, tilt * x]));
      const base = lift([0, 0, 4, 0, 0, 4]);
      expect(meet(base, lift([1, 1, 9, 1, 9, 9]))).toBe(true);
      expect(meet(base, lift([0.5, 0.5, 1, 0.5, 0.5, 1]))).toBe(true); // one inside the other
      expect(meet(base, lift([4, 0, 6, 0, 6, 2]))).toBe(true); // corner to corner
      expect(meet(base, lift([1, 0, 3, 0, 2, -3]))).toBe(true); // along one edge
      expect(meet(base, lift([3, 3, 9, 3, 9, 9]))).toBe(false);
    }
  });

  it('agrees with dense sampling on random triangles', () => {
    const random = randomizer(11);
    let hits = 0;
    for (let i = 0; i < 3000; i++) {
      const a = Array.from({ length: 9 }, () => 2 * random() - 1);
      const b = Array.from({ length: 9 }, () => 2 * random() - 1);
      const result = meet(a, b);
      if (result) hits++;
      // the edges of each triangle, tested by solving for the intersection point
      let expected = false;
      for (const [line, face] of [[a, b], [b, a]]) {
        const u = [0, 1, 2].map((k) => face[3 + k] - face[k]);
        const v = [0, 1, 2].map((k) => face[6 + k] - face[k]);
        for (let e = 0; e < 3; e++) {
          const p = line.slice(3 * e, 3 * e + 3);
          const d = p.map((x, k) => line[3 * ((e + 1) % 3) + k] - x);
          const h = [d[1] * v[2] - d[2] * v[1], d[2] * v[0] - d[0] * v[2], d[0] * v[1] - d[1] * v[0]];
          const det = u[0] * h[0] + u[1] * h[1] + u[2] * h[2];
          const s = p.map((x, k) => x - face[k]);
          const q = [s[1] * u[2] - s[2] * u[1], s[2] * u[0] - s[0] * u[2], s[0] * u[1] - s[1] * u[0]];
          const [beta, gamma, t] = [
            (s[0] * h[0] + s[1] * h[1] + s[2] * h[2]) / det,
            (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) / det,
            (v[0] * q[0] + v[1] * q[1] + v[2] * q[2]) / det,
          ];
          if (beta >= 0 && gamma >= 0 && beta + gamma <= 1 && t >= 0 && t <= 1) expected = true;
        }
      }
      expect(result).toBe(expected);
    }
    expect(hits).toBeGreaterThan(300);
  });

  it('classifies how a segment meets a triangle', () => {
    const base = triangle(0, 0, 0, 4, 0, 0, 0, 4, 0);
    const kind = (...p: [number, number, number, number, number, number]): number => segmentCrossing(base, 0, ...p);
    expect(kind(1, 1, -1, 1, 1, 1)).toBe(LEAVES);
    expect(kind(1, 1, 1, 1, 1, -1)).toBe(ENTERS);
    expect(kind(3, 3, 1, 3, 3, -1)).toBe(MISSES);
    expect(kind(1, 1, 1, 1, 1, 2)).toBe(MISSES);
    expect(kind(2, 2, 1, 2, 2, -1)).toBe(TOUCHES);
    expect(kind(0, 0, 1, 0, 0, -1)).toBe(TOUCHES);
    expect(kind(1, 1, 1, 1, 1, 0)).toBe(TOUCHES);
    expect(kind(9, 9, 0, 1, 1, 0)).toBe(IN_PLANE);
  });
});
