import { describe, expect, it } from 'vitest';
import { dist, type Vec3 } from '@/lib/vec';
import { cameraAxes, frameSphere, interpolateCamera, orbit, setProjection, STANDARD_VIEWS, ViewProjection, visibleHeight, zoom } from './camera';

const sphere = { center: [10, -20, 30] as Vec3, radius: 90 };
const anterior = frameSphere(sphere, STANDARD_VIEWS.anterior.from, STANDARD_VIEWS.anterior.up);
const near = (a: Vec3, b: Vec3, tolerance = 1e-6) => expect(dist(a, b)).toBeLessThan(tolerance);

describe('camera', () => {
  it('shows the patient’s left on the right of the screen in an anterior view', () => {
    const { right, up } = cameraAxes(anterior);
    near(right, [-1, 0, 0]);
    near(up, [0, 0, 1]);
  });
  it('projects and casts consistently in both projections', () => {
    for (const camera of [anterior, setProjection(anterior, true), orbit(anterior, 0.7, 0.4, 0.2)]) {
      const view = new ViewProjection(camera, 800, 600, sphere);
      const p: Vec3 = [30, 5, 60];
      const s = view.project(p);
      expect(s.visible).toBe(true);
      const ray = view.rayAt(s.x, s.y);
      const t = (p[0] - ray.origin[0]) * ray.direction[0] + (p[1] - ray.origin[1]) * ray.direction[1] + (p[2] - ray.origin[2]) * ray.direction[2];
      near([0, 1, 2].map((i) => ray.origin[i] + ray.direction[i] * t) as Vec3, p, 1e-3);
      near(view.onPlaneThrough(p, s.x, s.y)!, p, 1e-3);
    }
  });
  it('drags what is on the right towards the left when orbiting to the left', () => {
    const view = (c: typeof anterior) => new ViewProjection(c, 800, 600, sphere).project([10, 70, 30]).x;
    expect(view(orbit(anterior, 0.2, 0))).toBeGreaterThan(view(anterior));
  });
  it('keeps the point under the pointer while zooming', () => {
    for (const camera of [anterior, setProjection(anterior, true)]) {
      const p: Vec3 = [40, -20, 70];
      const a = new ViewProjection(camera, 800, 600, sphere).project(p);
      const b = new ViewProjection(zoom(camera, 1.5, p), 800, 600, sphere).project(p);
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(0.5);
    }
  });
  it('keeps the size at the target when the projection changes', () => {
    expect(visibleHeight(setProjection(anterior, true))).toBeCloseTo(visibleHeight(anterior), 6);
    near(setProjection(setProjection(anterior, true), false).position, anterior.position, 1e-6);
  });
  it('interpolates between opposite views without passing through the target', () => {
    const posterior = frameSphere(sphere, STANDARD_VIEWS.posterior.from, STANDARD_VIEWS.posterior.up);
    const middle = interpolateCamera(anterior, posterior, 0.5);
    expect(dist(middle.position, middle.target)).toBeCloseTo(dist(anterior.position, anterior.target), 3);
  });
});
