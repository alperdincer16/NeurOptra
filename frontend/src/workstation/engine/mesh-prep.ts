/**
 * Everything the renderer needs from a mesh besides its geometry: normals, crease shading,
 * a ray-casting tree and a few extreme points for sorting. Runs in the geometry worker.
 */
import * as THREE from 'three';
import { CENTER, MeshBVH } from 'three-mesh-bvh';
import type { MeshData } from '@/lib/geometry/mesh';

export interface PreparedMesh {
  /** xyz normal and crease (negative = groove, positive = ridge), normalized int16 per vertex */
  shading: Int16Array;
  bvh: { roots: ArrayBuffer[]; indirectBuffer: Uint32Array | Uint16Array | null };
  /** Extreme points in many directions; the nearest one tells how close the surface comes to the eye */
  support: Float32Array;
  /** Without boundary, so that cuts through it can be filled */
  closed: boolean;
}

/**
 * Whether every edge is matched by one in the opposite direction. Adding pseudo-random numbers
 * per directed edge gives zero exactly when they cancel, without building an edge table.
 */
export function isClosed({ indices }: MeshData): boolean {
  let x = 0;
  let y = 0;
  const edge = (a: number, b: number) => {
    const [lo, hi, sign] = a < b ? [a, b, 1] : [b, a, -1];
    let h = Math.imul(lo ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(hi + 0x27d4eb2f, 0xc2b2ae35);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    h ^= h >>> 13;
    x = (x + sign * h) | 0;
    y = (y + sign * Math.imul(h ^ (h >>> 16), 0x297a2d39)) | 0;
  };
  for (let t = 0; t < indices.length; t += 3) {
    edge(indices[t], indices[t + 1]);
    edge(indices[t + 1], indices[t + 2]);
    edge(indices[t + 2], indices[t]);
  }
  return indices.length > 0 && x === 0 && y === 0;
}

/** Area-weighted vertex normals. */
export function vertexNormals(mesh: MeshData): Float32Array {
  const { positions: p, indices } = mesh;
  const n = new Float32Array(p.length);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    for (const i of [a, b, c]) {
      n[i] += x;
      n[i + 1] += y;
      n[i + 2] += z;
    }
  }
  for (let i = 0; i < n.length; i += 3) {
    const length = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= length;
    n[i + 1] /= length;
    n[i + 2] /= length;
  }
  return n;
}

/** How far each vertex lies below (−) or above (+) its surroundings, relative to the edge length, slightly spread out. */
function creases(mesh: MeshData, normals: Float32Array): Float32Array {
  const { positions: p, indices } = mesh;
  const count = p.length / 3;
  let value = new Float32Array(count);
  const degree = new Uint16Array(count);
  const edge = (a: number, b: number) => {
    const dx = p[b * 3] - p[a * 3], dy = p[b * 3 + 1] - p[a * 3 + 1], dz = p[b * 3 + 2] - p[a * 3 + 2];
    const length = Math.hypot(dx, dy, dz) || 1;
    value[a] -= (dx * normals[a * 3] + dy * normals[a * 3 + 1] + dz * normals[a * 3 + 2]) / length;
    degree[a]++;
  };
  for (let t = 0; t < indices.length; t += 3) {
    edge(indices[t], indices[t + 1]);
    edge(indices[t + 1], indices[t + 2]);
    edge(indices[t + 2], indices[t]);
  }
  for (let v = 0; v < count; v++) value[v] /= degree[v] || 1;
  for (let pass = 0; pass < 4; pass++) {
    const next = new Float32Array(count);
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t], b = indices[t + 1], c = indices[t + 2];
      next[a] += value[b];
      next[b] += value[c];
      next[c] += value[a];
    }
    for (let v = 0; v < count; v++) next[v] = 0.35 * value[v] + (0.65 * next[v]) / (degree[v] || 1);
    value = next;
  }
  return value;
}

export function packShading(normals: Float32Array, crease: Float32Array | null, out = new Int16Array((normals.length / 3) * 4)): Int16Array {
  for (let v = 0, i = 0, o = 0; i < normals.length; v++, i += 3, o += 4) {
    out[o] = normals[i] * 32767;
    out[o + 1] = normals[i + 1] * 32767;
    out[o + 2] = normals[i + 2] * 32767;
    if (crease) out[o + 3] = Math.max(-1, Math.min(1, crease[v] * 2.5)) * 32767;
  }
  return out;
}

const DIRECTIONS = 96;
function supportPoints(positions: Float32Array): Float32Array {
  const count = positions.length / 3;
  const step = Math.max(1, Math.floor(count / 20_000));
  const out = new Float32Array(DIRECTIONS * 3);
  for (let d = 0; d < DIRECTIONS; d++) {
    // Fibonacci sphere
    const z = 1 - (2 * d + 1) / DIRECTIONS;
    const r = Math.sqrt(1 - z * z);
    const x = r * Math.cos(d * 2.399963);
    const y = r * Math.sin(d * 2.399963);
    let best = -Infinity;
    let at = 0;
    for (let v = 0; v < count; v += step) {
      const h = positions[v * 3] * x + positions[v * 3 + 1] * y + positions[v * 3 + 2] * z;
      if (h > best) {
        best = h;
        at = v;
      }
    }
    out.set(positions.subarray(at * 3, at * 3 + 3), d * 3);
  }
  return out;
}

export function bufferGeometryOf(mesh: MeshData): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
  return geometry;
}

const BVH_OPTIONS = { indirect: true, strategy: CENTER, targetLeafSize: 8, setBoundingBox: false } as const;

export function prepareMesh(mesh: MeshData): PreparedMesh {
  if (!mesh.indices.length) return { shading: new Int16Array(0), bvh: { roots: [], indirectBuffer: null }, support: new Float32Array(0), closed: false };
  const normals = vertexNormals(mesh);
  // `indirect` leaves the index buffer alone: triangle numbers stay those of the MeshData.
  const { roots, indirectBuffer } = MeshBVH.serialize(new MeshBVH(bufferGeometryOf(mesh), BVH_OPTIONS), { cloneBuffers: false });
  return {
    shading: packShading(normals, creases(mesh, normals)),
    bvh: { roots: roots as ArrayBuffer[], indirectBuffer: indirectBuffer as Uint32Array | Uint16Array | null },
    support: supportPoints(mesh.positions),
    closed: isClosed(mesh),
  };
}

const cache = new WeakMap<MeshData, MeshBVH>();
/** Ray-casting tree of an immutable mesh, built on first use. */
export function bvhOf(mesh: MeshData, prepared?: PreparedMesh): MeshBVH {
  let bvh = cache.get(mesh);
  if (!bvh) {
    const geometry = bufferGeometryOf(mesh);
    bvh = prepared?.bvh.roots.length
      ? MeshBVH.deserialize({ version: 1, ...prepared.bvh, index: null } as unknown as Parameters<typeof MeshBVH.deserialize>[0], geometry, { setIndex: false })
      : new MeshBVH(geometry, BVH_OPTIONS);
    cache.set(mesh, bvh);
  }
  return bvh;
}
