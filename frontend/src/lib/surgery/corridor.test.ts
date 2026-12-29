import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@/lib/api/types';
import { corridorShape } from './corridor';

describe('a corridor that ends in a point', () => {
  it('has no radius below 0, whatever the rounding does', () => {
    for (let i = 0; i < 400; i++) {
      const path: Vec3[] = [[0.31 * i, -0.07 * i, 40 + 0.731 * i], [1, 2, 12.5], [0, 0.017 * i, 0]];
      const { radii } = corridorShape({ path, entryRadiusMm: 1 + 0.0937 * i, targetRadiusMm: 0 });
      expect(Math.min(...radii), `path ${i}`).toBeGreaterThanOrEqual(0);
      expect(radii[radii.length - 1]).toBeLessThan(1e-9);
    }
  });
});
