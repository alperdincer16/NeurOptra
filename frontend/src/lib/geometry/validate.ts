/** Input checks shared by the engine functions. Problems are reported in words a surgeon can act on. */
import { GeometryError, type Plane } from './contract';
import { triangleCount, vertexCount, type MeshData, type Vec3 } from './mesh';

/** Largest mesh the engine accepts or produces; beyond this a browser tab runs out of memory */
export const MAX_TRIANGLES = 8_000_000;

export const formatCount = (value: number): string => Math.round(value).toLocaleString('en-US');

/** "1 hole", "3 holes" */
export const plural = (count: number, noun: string, many = `${noun}s`): string =>
  `${formatCount(count)} ${count === 1 ? noun : many}`;

/** Rejects buffers that are not an indexed triangle mesh with finite coordinates */
export function assertMesh(mesh: MeshData, what = 'This surface'): void {
  const { positions, indices } = mesh;
  if (positions.length % 3 !== 0 || indices.length % 3 !== 0) {
    throw new GeometryError('invalid_input', `${what} is damaged: its data is incomplete. Load it again.`);
  }
  if (triangleCount(mesh) > MAX_TRIANGLES) {
    throw new GeometryError(
      'too_large',
      `${what} has ${formatCount(triangleCount(mesh))} triangles, which is too many to edit here. Simplify it first.`,
    );
  }
  const vertices = vertexCount(mesh);
  let highest = 0;
  for (let i = 0; i < indices.length; i++) if (indices[i] > highest) highest = indices[i];
  if (indices.length > 0 && highest >= vertices) {
    throw new GeometryError('invalid_input', `${what} is damaged: a triangle refers to a missing point. Load it again.`);
  }
  // Infinity - Infinity and NaN - NaN are NaN, so one accumulated value reveals any bad coordinate
  let check = 0;
  for (let i = 0; i < positions.length; i++) check += positions[i] - positions[i];
  if (check !== 0) {
    throw new GeometryError('invalid_input', `${what} is damaged: it contains invalid coordinates. Load it again.`);
  }
}

export function assertNotEmpty(mesh: MeshData, what = 'This object'): void {
  if (mesh.indices.length === 0) throw new GeometryError('invalid_input', `${what} has no surface.`);
}

/** Checks a face selection and returns one flag per triangle */
export function faceFlags(mesh: MeshData, faces: Uint32Array): Uint8Array {
  const triangles = triangleCount(mesh);
  const flags = new Uint8Array(triangles);
  for (let i = 0; i < faces.length; i++) {
    if (faces[i] >= triangles) {
      throw new GeometryError('invalid_input', 'The selection does not belong to this surface. Select the area again.');
    }
    flags[faces[i]] = 1;
  }
  return flags;
}

export function assertSelection(faces: Uint32Array): void {
  if (faces.length === 0) throw new GeometryError('no_selection', 'Nothing is selected. Select an area of the surface first.');
}

export function assertPositive(value: number, name: string): void {
  if (!(value > 0) || !Number.isFinite(value)) {
    throw new GeometryError('invalid_input', `${name} must be greater than zero.`);
  }
}

export function assertPoint(point: Vec3, name: string): void {
  if (!(Number.isFinite(point[0]) && Number.isFinite(point[1]) && Number.isFinite(point[2]))) {
    throw new GeometryError('invalid_input', `${name} is not a valid position.`);
  }
}

/** Returns the plane with a normal of exactly unit length, as doubles */
export function normalizedPlane(plane: Plane): Plane {
  const [x, y, z] = plane.normal;
  const length = Math.hypot(x, y, z);
  if (!(length > 1e-12) || !Number.isFinite(length) || !Number.isFinite(plane.constant)) {
    throw new GeometryError('invalid_input', 'The cutting plane has no direction.');
  }
  return { normal: [x / length, y / length, z / length], constant: plane.constant / length };
}
