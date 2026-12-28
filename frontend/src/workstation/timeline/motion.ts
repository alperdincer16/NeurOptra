/** A structure on the way from its place in one step to its place in the next. */
import * as THREE from 'three';
import type { Vec3 } from '@/lib/api/types';
import { transformPoint } from '@/lib/vec';

const linearPart = (transform: number[]): THREE.Matrix3 => new THREE.Matrix3().setFromMatrix4(new THREE.Matrix4().fromArray(transform));

/** The turn in a linear map, without the stretch and shear that it may have as well (polar decomposition). */
function turnIn(map: THREE.Matrix3): THREE.Matrix3 {
  const turn = map.clone();
  // Every round halves what is not a turn, and the last ones do far better. 20 are enough for a factor of 10 000.
  for (let round = 0; round < 20; round++) {
    const back = turn.clone().invert().transpose();
    for (let i = 0; i < 9; i++) turn.elements[i] = (turn.elements[i] + back.elements[i]) / 2;
  }
  return turn;
}

/**
 * The transform at t, from 0 (a) to 1 (b). The change from one to the other is taken apart into a turn and a stretch,
 * because the average of two directions is shorter than either: averaging the matrices would flatten what turns. The
 * structure turns about its own center (in its own coordinates), and the center moves in a straight line.
 */
export function transformBetween(a: number[], b: number[], t: number, center: Vec3): number[] {
  const mix = (x: ArrayLike<number>, y: ArrayLike<number>): number[] => Array.from(x, (v, i) => v + (y[i] - v) * t);
  const from = linearPart(a);
  const change = linearPart(b).multiply(from.clone().invert());
  // No turn leads to a mirror image.
  if (!(change.determinant() > 1e-9)) return mix(a, b);
  const turn = turnIn(change);
  const stretch = turn.clone().transpose().multiply(change);
  const turned = new THREE.Quaternion().slerp(new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().setFromMatrix3(turn)), t);
  const linear = new THREE.Matrix3()
    .setFromMatrix4(new THREE.Matrix4().makeRotationFromQuaternion(turned))
    .multiply(new THREE.Matrix3().fromArray(mix(new THREE.Matrix3().elements, stretch.elements)))
    .multiply(from);
  const at = new THREE.Vector3(...center).applyMatrix3(linear);
  const [x, y, z] = mix(transformPoint(a, center), transformPoint(b, center));
  return new THREE.Matrix4().setFromMatrix3(linear).setPosition(x - at.x, y - at.y, z - at.z).toArray();
}
