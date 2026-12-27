import { describe, expect, it } from 'vitest';
import type { ToolSolid } from './contract';
import type { Vec3 } from './mesh';
import { inspect, solidProblems } from './testing/inspect';
import { randomizer } from './testing/shapes';
import { buildToolMesh, TOOL_TOLERANCE_MM } from './tools';

const volumeOf = (tool: ToolSolid): number => inspect(buildToolMesh(tool)).volume;

describe('tool solids', () => {
  it('are closed manifolds in every direction', () => {
    const random = randomizer(3);
    for (let i = 0; i < 60; i++) {
      const point = (): Vec3 => [40 * random() - 20, 40 * random() - 20, 40 * random() - 20];
      const a = point();
      const b = i % 10 === 0 ? ([a[0], a[1], a[2] + 7] as Vec3) : point();
      const tools: ToolSolid[] = [
        { kind: 'capsule', a, b, radius: 0.5 + 4 * random() },
        { kind: 'capsule', a, b: a, radius: 0.5 + 4 * random() },
        { kind: 'frustum', a, b, radiusA: 4 * random(), radiusB: 1 + 4 * random() },
        { kind: 'frustum', a, b, radiusA: 0, radiusB: 3 },
        { kind: 'frustum', a, b, radiusA: 3, radiusB: 0 },
        { kind: 'matchhead', a, b, radius: 0.5 + 4 * random() },
      ];
      for (const tool of tools) expect(solidProblems(buildToolMesh(tool)), JSON.stringify(tool)).toEqual([]);
    }
  });

  it('have the volume of the round shape', () => {
    const r = 3;
    const a: Vec3 = [1, 2, 3];
    const b: Vec3 = [5, 5, 3];
    const ball = (4 / 3) * Math.PI * r ** 3;
    const cylinder = Math.PI * r * r * 5;
    expect(volumeOf({ kind: 'capsule', a, b: a, radius: r }) / ball).toBeCloseTo(1, 5);
    expect(volumeOf({ kind: 'capsule', a, b, radius: r }) / (ball + cylinder)).toBeCloseTo(1, 2);
    expect(volumeOf({ kind: 'frustum', a, b, radiusA: r, radiusB: r }) / cylinder).toBeCloseTo(1, 5);
    expect(volumeOf({ kind: 'frustum', a, b, radiusA: 2, radiusB: 4 }) / ((Math.PI * 5 * (4 + 8 + 16)) / 3)).toBeCloseTo(1, 5);
    expect(volumeOf({ kind: 'matchhead', a, b, radius: r }) / (cylinder + ball / 2)).toBeCloseTo(1, 2);
    const stretch = [2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 7, 8, 9, 1];
    expect(volumeOf({ kind: 'box', matrix: stretch })).toBeCloseTo(24, 4);
    expect(volumeOf({ kind: 'ellipsoid', matrix: stretch }) / ((4 / 3) * Math.PI * 24)).toBeCloseTo(1, 5);
  });

  it('stay within the tolerance of the round shape', () => {
    const r = 6;
    const { positions, indices } = buildToolMesh({ kind: 'capsule', a: [0, 0, 0], b: [0, 0, 0], radius: r });
    for (let c = 0; c < indices.length; c += 3) {
      const mid = [0, 1, 2].map((k) => (positions[3 * indices[c] + k] + positions[3 * indices[c + 1] + k] + positions[3 * indices[c + 2] + k]) / 3);
      expect(Math.abs(Math.hypot(...mid) - r)).toBeLessThan(1.05 * TOOL_TOLERANCE_MM);
      expect(Math.abs(Math.hypot(...positions.subarray(3 * indices[c], 3 * indices[c] + 3)) - r)).toBeLessThan(1.05 * TOOL_TOLERANCE_MM);
    }
  });

  it('mirrored placements stay outward oriented', () => {
    const mirror = [-2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1];
    expect(solidProblems(buildToolMesh({ kind: 'box', matrix: mirror }))).toEqual([]);
    expect(solidProblems(buildToolMesh({ kind: 'ellipsoid', matrix: mirror }))).toEqual([]);
  });

  it('explain what is wrong with an impossible tool', () => {
    const at: Vec3 = [0, 0, 0];
    expect(() => buildToolMesh({ kind: 'capsule', a: at, b: at, radius: 0 })).toThrow(/radius must be greater than zero/);
    expect(() => buildToolMesh({ kind: 'frustum', a: at, b: at, radiusA: 1, radiusB: 1 })).toThrow(/no length/);
    expect(() => buildToolMesh({ kind: 'capsule', a: [NaN, 0, 0], b: at, radius: 1 })).toThrow(/not a valid position/);
    expect(() => buildToolMesh({ kind: 'box', matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1] })).toThrow(/flat/);
  });
});
