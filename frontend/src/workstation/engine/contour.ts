/** Where a surface meets a slice plane, for drawing over the image. */
import * as THREE from 'three';
import type { Vec3 } from '@/lib/api/types';
import { bvhOf } from './mesh-prep';
import type { GpuMesh } from './scene-renderer';

const plane = new THREE.Plane();
const inverse = new THREE.Matrix4();

/**
 * Line segments [u0, v0, u1, v1, ...] in millimetres along `right` and `up`, for the plane
 * n·p = offset. Fast enough to run while the user scrolls: only triangles near the plane are visited.
 */
export function planeContour(mesh: GpuMesh, matrix: number[], normal: Vec3, offset: number, right: Vec3, up: Vec3): Float32Array {
  const world = new THREE.Matrix4().fromArray(matrix);
  inverse.copy(world).invert();
  plane.normal.set(...normal);
  plane.constant = -offset;
  plane.applyMatrix4(inverse);
  // Coordinates along right/up directly from local positions.
  const e = world.elements;
  const row = (axis: Vec3): [number, number, number, number] => [
    axis[0] * e[0] + axis[1] * e[1] + axis[2] * e[2], axis[0] * e[4] + axis[1] * e[5] + axis[2] * e[6],
    axis[0] * e[8] + axis[1] * e[9] + axis[2] * e[10], axis[0] * e[12] + axis[1] * e[13] + axis[2] * e[14],
  ];
  const [u0, u1, u2, u3] = row(right);
  const [v0, v1, v2, v3] = row(up);
  const out: number[] = [];
  const emit = (a: THREE.Vector3, b: THREE.Vector3, da: number, db: number) => {
    const t = da / (da - db);
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    const z = a.z + (b.z - a.z) * t;
    out.push(u0 * x + u1 * y + u2 * z + u3, v0 * x + v1 * y + v2 * z + v3);
  };
  bvhOf(mesh.data, mesh.prepared).shapecast({
    intersectsBounds: (box) => plane.intersectsBox(box),
    intersectsTriangle: ({ a, b, c }) => {
      // Vertices exactly on the plane count as above it, so every crossing triangle gives one segment.
      const da = plane.distanceToPoint(a);
      const db = plane.distanceToPoint(b);
      const dc = plane.distanceToPoint(c);
      const above = (da >= 0 ? 1 : 0) + (db >= 0 ? 1 : 0) + (dc >= 0 ? 1 : 0);
      if (above === 0 || above === 3) return false;
      if (da >= 0 !== db >= 0) emit(a, b, da, db);
      if (db >= 0 !== dc >= 0) emit(b, c, db, dc);
      if (dc >= 0 !== da >= 0) emit(c, a, dc, da);
      return false;
    },
  });
  return new Float32Array(out);
}

export function contourPath(segments: Float32Array): Path2D {
  const path = new Path2D();
  for (let i = 0; i < segments.length; i += 4) {
    path.moveTo(segments[i], segments[i + 1]);
    path.lineTo(segments[i + 2], segments[i + 3]);
  }
  return path;
}
