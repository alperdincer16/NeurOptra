/** Camera mathematics on plain CameraState values, shared by navigation, playback and picking. */
import * as THREE from 'three';
import type { CameraState, Vec3 } from '@/lib/api/types';
import { add, along, cross, dist, dot, lerp, norm, normalize, perpendicular, rotate, scale, sub } from '@/lib/vec';

export interface Sphere { center: Vec3; radius: number }

export const viewDirection = (camera: CameraState): Vec3 => normalize(sub(camera.target, camera.position), [0, 1, 0]);

/** Screen axes of the camera in world space. */
export function cameraAxes(camera: CameraState): { right: Vec3; up: Vec3; forward: Vec3 } {
  const forward = viewDirection(camera);
  let right = cross(forward, camera.up);
  if (norm(right) < 1e-6) right = cross(forward, perpendicular(forward));
  right = normalize(right);
  return { right, up: cross(right, forward), forward };
}

/** Visible height in mm at the target. */
export const visibleHeight = (camera: CameraState): number =>
  camera.orthographic ? camera.orthoHeight : 2 * dist(camera.position, camera.target) * Math.tan((camera.fov * Math.PI) / 360);

/** Turns around the target. Angles in radians: `yaw` to the right, `pitch` upwards, `roll` clockwise. */
export function orbit(camera: CameraState, yaw: number, pitch: number, roll = 0): CameraState {
  const { right, up, forward } = cameraAxes(camera);
  const turn = (v: Vec3) => rotate(rotate(v, up, -yaw), right, -pitch);
  const offset = turn(sub(camera.position, camera.target));
  return { ...camera, position: add(camera.target, offset), up: rotate(turn(up), forward, roll) };
}

/** Moves camera and target together; distances in fractions of the visible height. */
export function pan(camera: CameraState, dx: number, dy: number): CameraState {
  const { right, up } = cameraAxes(camera);
  const h = visibleHeight(camera);
  const move = add(scale(right, -dx * h), scale(up, dy * h));
  return { ...camera, position: add(camera.position, move), target: add(camera.target, move) };
}

/**
 * Zooms by a factor (> 1 = closer) towards `anchor`, so that the point under the pointer stays there. It ends where the
 * view is 1 mm or 3 m high, or 2 mm in front of the target. How far away the eye may be is no limit, for a narrow angle
 * of view needs a long distance. A view that is beyond an end already stays there rather than moving against the wheel.
 */
export function zoom(camera: CameraState, factor: number, anchor: Vec3 = camera.target): CameraState {
  const height = visibleHeight(camera);
  const closest = Math.max(1 / height, camera.orthographic ? 0 : 2 / dist(camera.position, camera.target));
  const k = factor > 1 ? Math.max(1 / factor, Math.min(1, closest)) : Math.min(1 / factor, Math.max(1, 3000 / height));
  if (camera.orthographic) {
    const { forward } = cameraAxes(camera);
    const lateral = sub(anchor, camera.target);
    const move = scale(sub(lateral, scale(forward, dot(lateral, forward))), 1 - k);
    return { ...camera, orthoHeight: height * k, position: add(camera.position, move), target: add(camera.target, move) };
  }
  const to = (p: Vec3) => lerp(anchor, p, k);
  return { ...camera, position: to(camera.position), target: to(camera.target) };
}

export type StandardView = 'anterior' | 'posterior' | 'left' | 'right' | 'superior' | 'inferior';
export const STANDARD_VIEWS: Record<StandardView, { label: string; from: Vec3; up: Vec3; shortcut: string }> = {
  anterior: { label: 'Anterior', from: [0, 1, 0], up: [0, 0, 1], shortcut: '1' },
  posterior: { label: 'Posterior', from: [0, -1, 0], up: [0, 0, 1], shortcut: '2' },
  left: { label: 'Left', from: [-1, 0, 0], up: [0, 0, 1], shortcut: '3' },
  right: { label: 'Right', from: [1, 0, 0], up: [0, 0, 1], shortcut: '4' },
  superior: { label: 'Superior', from: [0, 0, 1], up: [0, 1, 0], shortcut: '5' },
  inferior: { label: 'Inferior', from: [0, 0, -1], up: [0, 1, 0], shortcut: '6' },
};

/** The surgeon's line of sight in common approaches; direction from the patient to the eye. */
export const SURGICAL_VIEWS: { key: string; label: string; region: 'cranial' | 'spinal'; sided: boolean; from: Vec3; up: Vec3 }[] = [
  { key: 'pterional', label: 'Pterional', region: 'cranial', sided: true, from: [0.78, 0.58, 0.22], up: [-0.1, -0.2, 1] },
  { key: 'supraorbital', label: 'Supraorbital', region: 'cranial', sided: true, from: [0.35, 0.92, 0.18], up: [0, -0.15, 1] },
  { key: 'bifrontal', label: 'Bifrontal', region: 'cranial', sided: false, from: [0, 0.82, 0.57], up: [0, -0.57, 0.82] },
  { key: 'parasagittal', label: 'Parasagittal', region: 'cranial', sided: true, from: [0.32, 0.1, 0.94], up: [0, 1, -0.1] },
  { key: 'temporal', label: 'Temporal / subtemporal', region: 'cranial', sided: true, from: [0.98, 0, -0.18], up: [0, 0, 1] },
  { key: 'retrosigmoid', label: 'Retrosigmoid', region: 'cranial', sided: true, from: [0.68, -0.72, -0.12], up: [0, 0, 1] },
  { key: 'suboccipital', label: 'Midline suboccipital', region: 'cranial', sided: false, from: [0, -0.95, -0.3], up: [0, -0.3, 0.95] },
  { key: 'transsphenoidal', label: 'Endonasal', region: 'cranial', sided: false, from: [0, 0.97, -0.24], up: [0, 0.24, 0.97] },
  { key: 'posterior-spine', label: 'Posterior spine, prone', region: 'spinal', sided: false, from: [0, -1, 0], up: [0, 0, 1] },
  { key: 'posterolateral-spine', label: 'Posterolateral spine', region: 'spinal', sided: true, from: [0.64, -0.77, 0], up: [0, 0, 1] },
  { key: 'anterior-spine', label: 'Anterior cervical', region: 'spinal', sided: false, from: [0, 1, 0], up: [0, 0, 1] },
];

/** Looks at a sphere from a direction, filling the pane. For what is known by its size only; surfaces are fitted by their outline. */
export function frameSphere(sphere: Sphere, from: Vec3, up: Vec3, options: { aspect?: number; fov?: number; orthographic?: boolean } = {}): CameraState {
  const fov = options.fov ?? 28;
  const fit = (sphere.radius * 1.08) / Math.min(1, options.aspect ?? 1);
  const distance = fit / Math.sin((fov * Math.PI) / 360);
  const direction = normalize(from, [0, 1, 0]);
  return {
    position: along(sphere.center, direction, distance),
    target: sphere.center,
    up: perpendicular(direction, up),
    fov,
    orthographic: options.orthographic ?? false,
    orthoHeight: fit * 2,
  };
}

/** What stays free on each side of a pane around the surfaces that are fitted into it */
const MARGIN = 0.08;
/** The eye comes no nearer than this to the first surface, in mm. */
const NEAREST = 12;

/**
 * Looks from a direction at what lies between the outermost `points` of the surfaces, as large as the pane allows without
 * cutting anything off. Nothing but the pane limits it: a head that is seen from the front fills the height of the pane,
 * while the sphere around it, which `frameSphere` fits, is a good deal larger than what is seen of it from any side.
 */
export function frameOutline(points: Vec3[], from: Vec3, up: Vec3, options: { aspect?: number; fov?: number; orthographic?: boolean } = {}): CameraState {
  const fov = options.fov ?? 28;
  const aspect = options.aspect ?? 1;
  const direction = normalize(from, [0, 1, 0]);
  const top = perpendicular(direction, up);
  const right = cross(top, direction);
  const share = 1 - 2 * MARGIN;
  const tall = Math.tan((fov * Math.PI) / 360) * share;
  /** Range of a value over all points, given how it changes to the right, upward and toward the eye */
  const reach = (x: number, y: number, z: number) => {
    let low = Infinity;
    let high = -Infinity;
    for (const p of points) {
      const value = x * dot(p, right) + y * dot(p, top) + z * dot(p, direction);
      if (value < low) low = value;
      if (value > high) high = value;
    }
    return { low, high };
  };
  const depth = reach(0, 0, 1);
  const middle = (depth.low + depth.high) / 2;
  const at = (x: number, y: number, z: number) => add(add(scale(right, x), scale(top, y)), scale(direction, z));

  // Parallel: the outline itself. Never less than a few millimeters, for a single point or a thin sheet seen from its edge.
  const wide = reach(1, 0, 0);
  const high = reach(0, 1, 0);
  const orthoHeight = Math.max(high.high - high.low, (wide.high - wide.low) / aspect, 5) / share;
  if (options.orthographic) {
    const x = (wide.low + wide.high) / 2;
    const y = (high.low + high.high) / 2;
    const distance = orthoHeight / 2 / Math.tan((fov * Math.PI) / 360) + (depth.high - depth.low) / 2;
    return { position: at(x, y, middle + distance), target: at(x, y, middle), up: top, fov, orthographic: true, orthoHeight };
  }

  // In perspective what is nearer looks larger. A point is inside when the eye lies behind the two lines that run through
  // it at the angle of the edges of the pane; where the outermost of those lines cross, both edges are just touched.
  const [sideways, upward] = [tall * aspect, tall].map((slope, axis) => {
    const plus = reach(axis ? 0 : 1 / slope, axis ? 1 / slope : 0, 1).high;
    const minus = reach(axis ? 0 : -1 / slope, axis ? -1 / slope : 0, 1).high;
    return { place: (slope * (plus - minus)) / 2, eye: (plus + minus) / 2 };
  });
  const eye = Math.max(sideways.eye, upward.eye, depth.high + NEAREST);
  const state = { position: at(sideways.place, upward.place, eye), target: at(sideways.place, upward.place, middle), up: top, fov, orthographic: false };
  return { ...state, orthoHeight: 2 * (eye - middle) * Math.tan((fov * Math.PI) / 360) };
}

/** Same picture at the target with the other projection. */
export function setProjection(camera: CameraState, orthographic: boolean): CameraState {
  if (camera.orthographic === orthographic) return camera;
  if (orthographic) return { ...camera, orthographic, orthoHeight: visibleHeight(camera) };
  const distance = camera.orthoHeight / 2 / Math.tan((camera.fov * Math.PI) / 360);
  return { ...camera, orthographic, position: along(camera.target, viewDirection(camera), -distance) };
}

/** The same picture at the target with another angle of view: the eye moves nearer or farther away. */
export const withAngle = (camera: CameraState, fov: number): CameraState => (camera.orthographic || camera.fov === fov ? { ...camera, fov } : setProjection({ ...camera, fov, orthographic: true, orthoHeight: visibleHeight(camera) }, false));

/** From this far, in mm, a view passes for a parallel one: what lies 50 mm in front of the target is drawn 1 % larger. */
const FAR = 5000;

/**
 * Smooth flight between two cameras; t from 0 to 1. Orientation is interpolated on the sphere, and what is seen at the
 * target grows or shrinks evenly. A parallel view is one from infinitely far away, with an angle of view of zero: the
 * flight to it narrows the angle while the eye moves back, so that what lies in front of the target does not jump in
 * size either, as it would if the projection changed half way.
 */
export function interpolateCamera(a: CameraState, b: CameraState, t: number): CameraState {
  if (t <= 0) return a;
  if (t >= 1) return b;
  const qa = cameraQuaternion(a);
  const qb = cameraQuaternion(b);
  const q = qa.slerp(qb, t);
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(q).toArray() as Vec3;
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q).toArray() as Vec3;
  const target = lerp(a.target, b.target, t);
  const log = (x: number, y: number) => Math.exp(Math.log(Math.max(x, 1e-3)) * (1 - t) + Math.log(Math.max(y, 1e-3)) * t);
  const height = log(visibleHeight(a), visibleHeight(b));
  const distanceOf = (camera: CameraState) => dist(camera.position, camera.target);
  const even = (of: (camera: CameraState) => number) => of(a) * (1 - t) + of(b) * t;
  const angle = even((camera) => (camera.orthographic ? 0 : camera.fov));
  const nearness = even((camera) => (camera.orthographic ? 0 : 1 / distanceOf(camera)));
  // The angle changes evenly, or 1 / distance where that keeps the eye farther away: on the way to a small field an even
  // angle alone would take the eye into the head and out again.
  const distance = Math.max(height / 2 / Math.tan((angle * Math.PI) / 360), 1 / nearness);
  const orthographic = (a.orthographic || b.orthographic) && distance > FAR;
  return {
    target,
    position: along(target, forward, orthographic ? -log(distanceOf(a), distanceOf(b)) : -distance),
    up,
    fov: orthographic ? even((camera) => camera.fov) : (Math.atan(height / 2 / distance) * 360) / Math.PI,
    orthographic,
    orthoHeight: height,
  };
}

function cameraQuaternion(camera: CameraState): THREE.Quaternion {
  const { right, up, forward } = cameraAxes(camera);
  const m = new THREE.Matrix4().makeBasis(new THREE.Vector3(...right), new THREE.Vector3(...up), new THREE.Vector3(...forward).negate());
  return new THREE.Quaternion().setFromRotationMatrix(m);
}

export interface Ray { origin: Vec3; direction: Vec3 }

/** A CameraState bound to a pane size: projection, rays and the three.js camera. */
export class ViewProjection {
  readonly three: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  readonly axes: { right: Vec3; up: Vec3; forward: Vec3 };
  private readonly halfHeight: number;
  private readonly matrix = new THREE.Matrix4();
  private readonly scratch = new THREE.Vector3();

  constructor(readonly state: CameraState, readonly width: number, readonly height: number, scene: Sphere) {
    this.axes = cameraAxes(state);
    const aspect = width / Math.max(1, height);
    const depth = dot(sub(scene.center, state.position), this.axes.forward);
    const far = Math.max(depth + scene.radius * 1.05, 10);
    if (state.orthographic) {
      this.halfHeight = state.orthoHeight / 2;
      const near = Math.min(depth - scene.radius * 1.05, 0);
      this.three = new THREE.OrthographicCamera(-this.halfHeight * aspect, this.halfHeight * aspect, this.halfHeight, -this.halfHeight, near, far);
    } else {
      this.halfHeight = Math.tan((state.fov * Math.PI) / 360);
      this.three = new THREE.PerspectiveCamera(state.fov, aspect, Math.max(depth - scene.radius * 1.05, 0.5), far);
    }
    this.three.position.set(...state.position);
    this.three.up.set(...this.axes.up);
    this.three.lookAt(...state.target);
    this.three.updateMatrixWorld();
    this.matrix.multiplyMatrices(this.three.projectionMatrix, this.three.matrixWorldInverse);
  }

  /** Column-major world → clip matrix */
  get viewProjection(): number[] {
    return this.matrix.elements;
  }

  /** Pane pixels (origin top left) and depth in 0..1; `visible` is false behind the camera. */
  project(p: Vec3): { x: number; y: number; depth: number; visible: boolean } {
    const front = this.state.orthographic || dot(sub(p, this.state.position), this.axes.forward) > 0.01;
    const v = this.scratch.set(...p).applyMatrix4(this.matrix);
    return { x: ((v.x + 1) / 2) * this.width, y: ((1 - v.y) / 2) * this.height, depth: (v.z + 1) / 2, visible: front };
  }

  rayAt(x: number, y: number): Ray {
    const nx = ((x / this.width) * 2 - 1) * this.halfHeight * (this.width / this.height);
    const ny = (1 - (y / this.height) * 2) * this.halfHeight;
    const { right, up, forward } = this.axes;
    const offset = add(scale(right, nx), scale(up, ny));
    if (this.state.orthographic) {
      // Start well in front of everything, also when the scene lies behind the camera point.
      return { origin: along(add(this.state.position, offset), forward, -2000), direction: forward };
    }
    return { origin: this.state.position, direction: normalize(add(forward, offset)) };
  }

  /** Millimetres covered by one pixel at a world point. */
  mmPerPixel(p: Vec3): number {
    const depth = this.state.orthographic ? 1 : Math.max(0.01, dot(sub(p, this.state.position), this.axes.forward));
    return (2 * this.halfHeight * depth) / this.height;
  }

  /** Point under the pointer on the plane through `p` that faces the viewer. */
  onPlaneThrough(p: Vec3, x: number, y: number, normal: Vec3 = this.axes.forward): Vec3 | null {
    const ray = this.rayAt(x, y);
    const d = dot(ray.direction, normal);
    if (Math.abs(d) < 1e-6) return null;
    return along(ray.origin, ray.direction, dot(sub(p, ray.origin), normal) / d);
  }
}
