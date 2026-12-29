import { describe, expect, it } from 'vitest';
import type { CameraState } from '@/lib/api/types';
import { along, dist, type Vec3 } from '@/lib/vec';
import { cameraAxes, frameOutline, frameSphere, interpolateCamera, orbit, setProjection, STANDARD_VIEWS, ViewProjection, visibleHeight, withAngle, zoom } from './camera';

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
  it('gets another angle of view without changing the size at the target or the direction', () => {
    const inFlight = interpolateCamera(anterior, setProjection(anterior, true), 0.8);
    expect(inFlight.fov).toBeLessThan(6);
    for (const camera of [inFlight, anterior]) {
      const wide = withAngle(camera, 28);
      expect(wide).toMatchObject({ fov: 28, orthographic: false });
      expect(visibleHeight(wide)).toBeCloseTo(visibleHeight(camera), 6);
      near(wide.position, anterior.position, 1e-4);
      near(wide.target, anterior.target);
    }
    expect(withAngle(setProjection(anterior, true), 40)).toEqual({ ...setProjection(anterior, true), fov: 40 });
  });
  it('interpolates between opposite views without passing through the target', () => {
    const posterior = frameSphere(sphere, STANDARD_VIEWS.posterior.from, STANDARD_VIEWS.posterior.up);
    const middle = interpolateCamera(anterior, posterior, 0.5);
    expect(dist(middle.position, middle.target)).toBeCloseTo(dist(anterior.position, anterior.target), 3);
  });
});

describe('surfaces fitted into a pane', () => {
  // The size of a head: 193 mm wide, 229 mm from front to back, 230 mm tall. Its middle is not the origin.
  const middle: Vec3 = [4, -18, 9];
  const half: Vec3 = [96.5, 114.5, 115];
  const corners = Array.from({ length: 8 }, (_, i): Vec3 => [middle[0] + half[0] * (i & 1 ? 1 : -1), middle[1] + half[1] * (i & 2 ? 1 : -1), middle[2] + half[2] * (i & 4 ? 1 : -1)]);
  /** Outermost points of a head-like ellipsoid of that size */
  const head = Array.from({ length: 2000 }, (_, i): Vec3 => {
    const z = 1 - (2 * i + 1) / 2000;
    const r = Math.sqrt(1 - z * z);
    return [middle[0] + half[0] * r * Math.cos(i * 2.399963), middle[1] + half[1] * r * Math.sin(i * 2.399963), middle[2] + half[2] * z];
  });
  const HEIGHT = 600;
  /** Free space around the points on each side, in shares of the width and the height of the pane */
  const edges = (camera: CameraState, points: Vec3[], aspect: number) => {
    const view = new ViewProjection(camera, HEIGHT * aspect, HEIGHT, { center: middle, radius: 200 });
    const seen = points.map((p) => view.project(p));
    expect(seen.every((p) => p.visible && p.depth >= 0 && p.depth <= 1)).toBe(true);
    const x = seen.map((p) => p.x / (HEIGHT * aspect));
    const y = seen.map((p) => p.y / HEIGHT);
    return { left: Math.min(...x), right: 1 - Math.max(...x), above: Math.min(...y), below: 1 - Math.max(...y) };
  };

  it('fills the height of the pane with a head that is seen from the front', () => {
    for (const orthographic of [false, true]) {
      const camera = frameOutline(head, STANDARD_VIEWS.anterior.from, STANDARD_VIEWS.anterior.up, { aspect: 1.4, orthographic });
      const free = edges(camera, head, 1.4);
      expect(1 - free.above - free.below).toBeGreaterThan(0.8);
      expect(1 - free.above - free.below).toBeLessThan(0.95);
    }
    const sphere = frameSphere({ center: middle, radius: Math.hypot(...half) }, STANDARD_VIEWS.anterior.from, STANDARD_VIEWS.anterior.up, { aspect: 1.4 });
    const before = edges(sphere, head, 1.4);
    expect(1 - before.above - before.below).toBeLessThan(0.65); // what the sphere around it left of the pane
  });
  it('cuts nothing off and leaves no side more room than needed, from every direction and in every pane', () => {
    const oblique: { from: Vec3; up: Vec3 }[] = [{ from: [0.78, 0.58, 0.22], up: [-0.1, -0.2, 1] }, { from: [0.32, 0.1, 0.94], up: [0, 1, -0.1] }];
    for (const { from, up } of [...Object.values(STANDARD_VIEWS), ...oblique]) for (const aspect of [0.6, 1, 1.4, 2.2]) for (const orthographic of [false, true]) for (const points of [corners, head]) {
      const camera = frameOutline(points, from, up, { aspect, orthographic });
      const { left, right, above, below } = edges(camera, points, aspect);
      expect(Math.min(left, right, above, below)).toBeCloseTo(0.08, 3); // the margin, on the side that limits the size
      // In the middle of the pane: exactly in the direction that limits the size, and to a few percent in the other one
      for (const [one, other] of [[left, right], [above, below]]) expect(Math.abs(one - other)).toBeLessThan(Math.min(one, other) < 0.081 ? 0.001 : 0.04);
      expect(cameraAxes(camera).forward.map((v) => -v)).toEqual(from.map((v) => expect.closeTo(v / Math.hypot(...from), 6)));
    }
  });
  it('keeps the size when the projection changes, and its distance from a single point', () => {
    const camera = frameOutline(head, STANDARD_VIEWS.left.from, STANDARD_VIEWS.left.up, { aspect: 1.2 });
    expect(camera.orthoHeight).toBeCloseTo(visibleHeight(camera), 6);
    for (const orthographic of [false, true]) {
      const point = frameOutline([middle], STANDARD_VIEWS.left.from, STANDARD_VIEWS.left.up, { orthographic });
      near(point.target, middle);
      expect(dist(point.position, point.target)).toBeGreaterThan(5);
    }
  });
});

describe('zoom', () => {
  const head = frameSphere(sphere, STANDARD_VIEWS.right.from, STANDARD_VIEWS.right.up);
  const parallel = setProjection(head, true);
  const views: [string, CameraState][] = [
    ['the usual view', head], ['a parallel view', parallel],
    ['everything, through the narrowest microscope', frameSphere(sphere, STANDARD_VIEWS.right.from, STANDARD_VIEWS.right.up, { fov: 2 })],
    ['a wide endoscope', { ...head, position: along(sphere.center, [1, 0, 0], 25), fov: 110 }],
    ['the end of a flight to a parallel view', interpolateCamera(head, parallel, 0.92)],
  ];

  it('changes what is seen by its factor, however far away the eye is', () => {
    for (const [name, camera] of views) {
      for (const factor of [1.17, 1 / 1.17]) expect(visibleHeight(zoom(camera, factor)), name).toBeCloseTo(visibleHeight(camera) / factor, 6);
    }
  });

  it('ends at 1 mm and at 3 m from top to bottom, and does not come closer than 2 mm', () => {
    for (const [name, camera] of views) {
      const turned = (factor: number) => Array.from({ length: 80 }).reduce<CameraState>((at) => zoom(at, factor), camera);
      const [closest, farthest] = [turned(1.17), turned(1 / 1.17)];
      if (camera.fov > 100) expect(dist(closest.position, closest.target), name).toBeCloseTo(2, 6);
      else expect(visibleHeight(closest), name).toBeCloseTo(1, 1);
      expect(visibleHeight(farthest), name).toBeCloseTo(3000, 6);
      for (const end of [closest, farthest]) expect(dist(end.position, end.target), name).toBeGreaterThan(2 - 1e-9);
    }
  });

  it('never moves against the wheel where a view is beyond a limit already', () => {
    for (const camera of [{ ...parallel, orthoHeight: 4000 }, { ...head, position: along(sphere.center, [1, 0, 0], 9000) }]) {
      const height = visibleHeight(camera);
      expect(height).toBeGreaterThan(3000);
      expect(visibleHeight(zoom(camera, 0.9))).toBeCloseTo(height, 6);
      expect(visibleHeight(zoom(camera, 1.1))).toBeCloseTo(height / 1.1, 6);
    }
    for (const camera of [{ ...parallel, orthoHeight: 0.5 }, { ...head, position: along(sphere.center, [1, 0, 0], 0.8) }]) {
      const height = visibleHeight(camera);
      expect(visibleHeight(zoom(camera, 1.1))).toBeCloseTo(height, 6);
      expect(visibleHeight(zoom(camera, 0.9))).toBeCloseTo(height / 0.9, 6);
    }
  });
});

describe('flight between a perspective and a parallel view', () => {
  // A path from the skin on the right side of the head to a target 60 mm deep
  const skin: Vec3 = [90, -20, 30];
  const target: Vec3 = [30, -20, 30];
  /** The probe's-eye view of that path, as `lookAlong` in views/look.ts sets it */
  const alongPath: CameraState = { position: along(skin, [1, 0, 0], 200), target, up: [0, 0, 1], fov: 28, orthographic: true, orthoHeight: 40 };
  const head = frameSphere(sphere, STANDARD_VIEWS.right.from, STANDARD_VIEWS.right.up);
  /** Zoomed in from the whole head: `orthoHeight` still says what was seen when it was framed. */
  const closeUp = zoom({ ...head, target, position: along(target, [1, 0, 0], 420) }, 4);
  const microscope: CameraState = { position: along(skin, [1, 0, 0], 300), target, up: [0, 0, 1], fov: 7.6, orthographic: false, orthoHeight: 40 };
  const pairs: [string, CameraState, CameraState][] = [
    ['whole head', head, alongPath], ['close-up', closeUp, alongPath], ['microscope', microscope, setProjection(head, true)],
    ['whole head to 10 mm', { ...head, target }, { ...alongPath, orthoHeight: 10 }],
  ];
  /** Here the eye starts behind the skin, 21 mm from the target. */
  const outwards: [string, CameraState, CameraState] = ['10 mm to the whole head', zoom(closeUp, 5), setProjection(head, true)];
  /** How large 10 mm are drawn at a place, in pixels */
  const size = (camera: CameraState, at: Vec3): number => {
    const view = new ViewProjection(camera, 800, 600, sphere);
    const [a, b] = [view.project(at), view.project([at[0], at[1], at[2] + 10])];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };

  it('never jumps in size, neither at the target nor at the skin in front of it', () => {
    for (const [name, perspective, parallel] of pairs) {
      for (const [from, to] of [[perspective, parallel], [parallel, perspective]]) {
        const frames = Array.from({ length: 201 }, (_, i) => interpolateCamera(from, to, i / 200));
        for (const [place, at, limit] of [['target', target, 1.03], ['skin', skin, 1.08]] as const) {
          frames.slice(1).forEach((frame, i) => {
            const change = size(frame, at) / size(frames[i], at);
            expect(Math.max(change, 1 / change), `${name}, ${place}, ${from.orthographic ? 'from' : 'to'} parallel, step ${i}`).toBeLessThan(limit);
          });
        }
        // Where the projection changes, the skin keeps its size against the target.
        const switched = frames.findIndex((frame, i) => i > 0 && frame.orthographic !== frames[i - 1].orthographic);
        const [before, after] = [frames[switched - 1], frames[switched]].map((frame) => size(frame, skin) / size(frame, target));
        expect(Math.abs(before / after - 1), `${name}, ${from.orthographic ? 'from' : 'to'} parallel`).toBeLessThan(0.02);
        // What is seen at the target goes from the one height to the other, and never beyond.
        const heights = frames.map(visibleHeight);
        const way = Math.sign(visibleHeight(to) - visibleHeight(from));
        heights.slice(1).forEach((height, i) => expect((height - heights[i]) * way, `${name}, step ${i}`).toBeGreaterThan(-1e-9));
      }
    }
  });

  it('passes only through cameras that can be used like any other, for whoever stops the flight there', () => {
    for (const [name, perspective, parallel] of [...pairs, outwards]) {
      let [angle, eye] = [perspective.fov, dist(perspective.position, perspective.target)];
      for (let t = 0.01; t < 1; t += 0.01) {
        const camera = interpolateCamera(perspective, parallel, t);
        expect(camera.fov, name).toBeLessThanOrEqual(28 + 1e-9);
        if (!camera.orthographic) {
          // The angle only narrows, and the eye only moves back: it never passes through what lies in front of the target.
          expect(camera.fov, name).toBeLessThan(angle);
          expect(dist(camera.position, camera.target), name).toBeGreaterThan(eye);
          [angle, eye] = [camera.fov, dist(camera.position, camera.target)];
        }
        // The wheel goes on from there by its factor, and the other projection shows the same.
        for (const factor of [1.17, 1 / 1.17]) expect(visibleHeight(zoom(camera, factor)), name).toBeCloseTo(visibleHeight(camera) / factor, 6);
        expect(visibleHeight(setProjection(camera, !camera.orthographic))).toBeCloseTo(visibleHeight(camera), 6);
      }
      // The projection is that of the camera at each end.
      expect(interpolateCamera(perspective, parallel, 0.02).orthographic).toBe(false);
      expect(interpolateCamera(perspective, parallel, 0.98).orthographic).toBe(true);
    }
  });

  it('keeps the angle of view where both views have the same, and the projection where both are parallel', () => {
    const middle = interpolateCamera(head, closeUp, 0.5);
    expect(middle.fov).toBeCloseTo(28, 9);
    expect(dist(middle.position, middle.target)).toBeCloseTo(Math.sqrt(dist(head.position, head.target) * dist(closeUp.position, closeUp.target)), 6);
    // Where the angles differ, too, the eye comes no nearer than in the nearer of the two views.
    const eyes = [microscope, head].map((camera) => dist(camera.position, camera.target));
    for (let t = 0.05; t < 1; t += 0.05) {
      const camera = interpolateCamera(microscope, head, t);
      expect(dist(camera.position, camera.target)).toBeGreaterThan(Math.min(...eyes));
      expect(camera.orthographic).toBe(false);
    }
    const flat = interpolateCamera(setProjection(head, true), alongPath, 0.5);
    expect(flat).toMatchObject({ orthographic: true, fov: 28 });
    expect(flat.orthoHeight).toBeCloseTo(Math.sqrt(visibleHeight(head) * 40), 6);
  });
});
