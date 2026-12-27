import { describe, expect, it } from 'vitest';
import { angleAt, directionLetters, dist, fromRows, invertAffine, multiply, pathLength, pointAlong, resample, rotationAbout, spline, transformPoint, type Vec3 } from './vec';

const close = (a: Vec3, b: Vec3, tolerance = 1e-6) => expect(dist(a, b)).toBeLessThan(tolerance);

describe('vectors and matrices', () => {
  it('reads row-major affines as column-major elements', () => {
    const m = fromRows([[2, 0, 0, 10], [0, 3, 0, 20], [0, 0, 4, 30], [0, 0, 0, 1]]);
    close(transformPoint(m, [1, 1, 1]), [12, 23, 34]);
  });
  it('inverts oblique affines', () => {
    const m = multiply(rotationAbout([10, -5, 3], [0.6, 0.8, 0], 0.7), fromRows([[-1.2, 0, 0, 90], [0, 1.1, 0.2, -120], [0, 0, 2.5, -70], [0, 0, 0, 1]]));
    close(transformPoint(invertAffine(m), transformPoint(m, [12, 34, 56])), [12, 34, 56], 1e-9);
  });
  it('rotates about a pivot', () => {
    close(transformPoint(rotationAbout([1, 0, 0], [0, 0, 1], Math.PI / 2), [2, 0, 0]), [1, 1, 0]);
  });
  it('measures angles and walks along paths', () => {
    expect(angleAt([1, 0, 0], [0, 0, 0], [0, 1, 0])).toBeCloseTo(90);
    const path: Vec3[] = [[0, 0, 0], [10, 0, 0], [10, 10, 0]];
    expect(pathLength(path)).toBe(20);
    close(pointAlong(path, 15).point, [10, 5, 0]);
    close(pointAlong(path, 25).point, [10, 15, 0]);
  });
  it('resamples evenly, open and closed', () => {
    const square: Vec3[] = [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]];
    const open = resample(square, 1);
    expect(open).toHaveLength(31);
    close(open[30], [0, 10, 0]);
    expect(resample(square, 1, true)).toHaveLength(40);
  });
  it('interpolates its control points', () => {
    const points: Vec3[] = [[0, 0, 0], [10, 5, 0], [20, -3, 4], [30, 0, 0]];
    const curve = spline(points, false, 10);
    points.forEach((p) => expect(Math.min(...curve.map((c) => dist(c, p)))).toBeLessThan(1e-9));
    expect(spline(points, true, 10)).toHaveLength(40);
  });
  it('names directions', () => {
    expect(directionLetters([-1, 0, 0])).toBe('L');
    expect(directionLetters([0.1, -0.9, 0.4])).toBe('PS');
  });
});
