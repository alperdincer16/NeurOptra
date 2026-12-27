/** NPMG, the lossless binary mesh format shared with the server (docs/API.md, section 2). */
import { GeometryError } from './contract';
import type { MeshData } from './mesh';
import { formatCount, MAX_TRIANGLES } from './validate';

const MAGIC = [0x4e, 0x50, 0x4d, 0x47]; // "NPMG"
const VERSION = 1;
const HEADER = 16;

export function encodeMesh(mesh: MeshData): Uint8Array {
  const { positions, indices } = mesh;
  const vertices = positions.length / 3;
  const corners = indices.length;
  const out = new Uint8Array(HEADER + 12 * vertices + 4 * corners);
  out.set(MAGIC);
  const header = new DataView(out.buffer);
  header.setUint32(4, VERSION, true);
  header.setUint32(8, vertices, true);
  header.setUint32(12, corners / 3, true);

  const bits = new Uint32Array(positions.buffer, positions.byteOffset, positions.length);
  for (let component = 0; component < 3; component++) {
    const plane0 = HEADER + 4 * vertices * component;
    const plane1 = plane0 + vertices;
    const plane2 = plane1 + vertices;
    const plane3 = plane2 + vertices;
    let previous = 0;
    for (let v = 0, i = component; v < vertices; v++, i += 3) {
      const value = bits[i];
      const delta = value - previous; // the byte masks below make the subtraction wrap at 2^32
      previous = value;
      out[plane0 + v] = delta;
      out[plane1 + v] = delta >> 8;
      out[plane2 + v] = delta >> 16;
      out[plane3 + v] = delta >> 24;
    }
  }

  const plane0 = HEADER + 12 * vertices;
  const plane1 = plane0 + corners;
  const plane2 = plane1 + corners;
  const plane3 = plane2 + corners;
  let previous = 0;
  for (let i = 0; i < corners; i++) {
    const value = indices[i];
    const delta = (value - previous) | 0;
    previous = value;
    const zigzag = (delta << 1) ^ (delta >> 31);
    out[plane0 + i] = zigzag;
    out[plane1 + i] = zigzag >> 8;
    out[plane2 + i] = zigzag >> 16;
    out[plane3 + i] = zigzag >> 24;
  }
  return out;
}

const invalid = (reason: string): GeometryError =>
  new GeometryError('invalid_input', `The mesh data could not be read: ${reason}. Load it again.`);

export function decodeMesh(npmg: ArrayBuffer | Uint8Array): MeshData {
  const bytes = npmg instanceof Uint8Array ? npmg : new Uint8Array(npmg);
  if (bytes.length < HEADER || MAGIC.some((byte, i) => bytes[i] !== byte)) throw invalid('it is not a mesh file');
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = header.getUint32(4, true);
  if (version !== VERSION) throw invalid(`format version ${version} is not supported`);
  const vertices = header.getUint32(8, true);
  const triangles = header.getUint32(12, true);
  if (bytes.length !== HEADER + 12 * vertices + 12 * triangles) throw invalid('the file is incomplete');
  if (triangles > MAX_TRIANGLES) {
    throw new GeometryError('too_large', `This mesh has ${formatCount(triangles)} triangles, which is too many to show here.`);
  }

  const positions = new Float32Array(3 * vertices);
  const bits = new Uint32Array(positions.buffer);
  for (let component = 0; component < 3; component++) {
    const plane0 = HEADER + 4 * vertices * component;
    const plane1 = plane0 + vertices;
    const plane2 = plane1 + vertices;
    const plane3 = plane2 + vertices;
    let value = 0;
    for (let v = 0, i = component; v < vertices; v++, i += 3) {
      value = (value + (bytes[plane0 + v] | (bytes[plane1 + v] << 8) | (bytes[plane2 + v] << 16) | (bytes[plane3 + v] << 24))) | 0;
      bits[i] = value;
    }
  }

  const corners = 3 * triangles;
  const indices = new Uint32Array(corners);
  const plane0 = HEADER + 12 * vertices;
  const plane1 = plane0 + corners;
  const plane2 = plane1 + corners;
  const plane3 = plane2 + corners;
  let value = 0;
  for (let i = 0; i < corners; i++) {
    const zigzag = bytes[plane0 + i] | (bytes[plane1 + i] << 8) | (bytes[plane2 + i] << 16) | (bytes[plane3 + i] << 24);
    value = (value + ((zigzag >>> 1) ^ -(zigzag & 1))) | 0;
    indices[i] = value;
    if (indices[i] >= vertices) throw invalid('a triangle refers to a missing point');
  }
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) throw invalid('it contains invalid coordinates');
  }
  return { positions, indices };
}
