/** Analytic and anatomy-like meshes for the tests. */
import { extractSurface } from '../isosurface';
import type { MeshData, Vec3 } from '../mesh';

/** Small seeded random generator (mulberry32), so that every failure can be reproduced */
export function randomizer(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mesh = (positions: ArrayLike<number>, indices: ArrayLike<number>): MeshData => ({
  positions: Float32Array.from(positions),
  indices: Uint32Array.from(indices),
});

export function translated(source: MeshData, offset: Vec3): MeshData {
  return { positions: source.positions.map((value, i) => value + offset[i % 3]), indices: source.indices.slice() };
}

/** Applies a function to every vertex */
export function warped(source: MeshData, move: (x: number, y: number, z: number) => Vec3): MeshData {
  const positions = new Float32Array(source.positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    positions.set(move(source.positions[i], source.positions[i + 1], source.positions[i + 2]), i);
  }
  return { positions, indices: source.indices.slice() };
}

/** Geodesic sphere with 20 n² triangles */
export function icosphere(radius: number, n: number, center: Vec3 = [0, 0, 0]): MeshData {
  const golden = (1 + Math.sqrt(5)) / 2;
  const corners: Vec3[] = [
    [-1, golden, 0], [1, golden, 0], [-1, -golden, 0], [1, -golden, 0],
    [0, -1, golden], [0, 1, golden], [0, -1, -golden], [0, 1, -golden],
    [golden, 0, -1], [golden, 0, 1], [-golden, 0, -1], [-golden, 0, 1],
  ];
  const faces = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  const positions: number[] = [];
  const indices: number[] = [];
  const known = new Map<string, number>();
  const add = (face: number[], i: number, j: number): number => {
    // weights of the three corners; the key only mentions corners that contribute, so edges are shared
    const weights = [n - i - j, i, j];
    const key = face.map((corner, k) => (weights[k] ? `${corner}:${weights[k]}` : '')).filter(Boolean).sort().join();
    let index = known.get(key);
    if (index === undefined) {
      const p = [0, 1, 2].map((axis) => face.reduce((sum, corner, k) => sum + weights[k] * corners[corner][axis], 0));
      const scale = radius / Math.hypot(p[0], p[1], p[2]);
      index = positions.length / 3;
      positions.push(center[0] + p[0] * scale, center[1] + p[1] * scale, center[2] + p[2] * scale);
      known.set(key, index);
    }
    return index;
  };
  for (const face of faces) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n - i; j++) {
        indices.push(add(face, i, j), add(face, i + 1, j), add(face, i, j + 1));
        if (i + j < n - 1) indices.push(add(face, i + 1, j), add(face, i + 1, j + 1), add(face, i, j + 1));
      }
    }
  }
  return mesh(positions, indices);
}

/** Closed box with n subdivisions per side */
export function box(size: Vec3, n = 1, center: Vec3 = [0, 0, 0]): MeshData {
  const positions: number[] = [];
  const indices: number[] = [];
  const known = new Map<number, number>();
  const add = (i: number, j: number, k: number): number => {
    const key = i + (n + 1) * (j + (n + 1) * k);
    let index = known.get(key);
    if (index === undefined) {
      index = positions.length / 3;
      positions.push(
        center[0] + size[0] * (i / n - 0.5),
        center[1] + size[1] * (j / n - 0.5),
        center[2] + size[2] * (k / n - 0.5),
      );
      known.set(key, index);
    }
    return index;
  };
  const quad = (a: number, b: number, c: number, d: number): void => void indices.push(a, b, c, a, c, d);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      quad(add(i, j, 0), add(i, j + 1, 0), add(i + 1, j + 1, 0), add(i + 1, j, 0));
      quad(add(i, j, n), add(i + 1, j, n), add(i + 1, j + 1, n), add(i, j + 1, n));
      quad(add(i, 0, j), add(i + 1, 0, j), add(i + 1, 0, j + 1), add(i, 0, j + 1));
      quad(add(i, n, j), add(i, n, j + 1), add(i + 1, n, j + 1), add(i + 1, n, j));
      quad(add(0, i, j), add(0, i, j + 1), add(0, i + 1, j + 1), add(0, i + 1, j));
      quad(add(n, i, j), add(n, i + 1, j), add(n, i + 1, j + 1), add(n, i, j + 1));
    }
  }
  return mesh(positions, indices);
}

/** Torus around the z axis: genus 1 */
export function torus(major: number, minor: number, around: number, across: number): MeshData {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i < around; i++) {
    for (let j = 0; j < across; j++) {
      const u = (2 * Math.PI * i) / around;
      const v = (2 * Math.PI * j) / across;
      const r = major + minor * Math.cos(v);
      positions.push(r * Math.cos(u), r * Math.sin(u), minor * Math.sin(v));
      const next = ((i + 1) % around) * across;
      const right = (j + 1) % across;
      indices.push(i * across + j, next + j, next + right, i * across + j, next + right, i * across + right);
    }
  }
  return mesh(positions, indices);
}

/** Cylinder wall around the z axis from 0 to `length`, open at both ends unless `caps` */
export function tube(radius: number, length: number, around: number, along: number, caps = false): MeshData {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let k = 0; k <= along; k++) {
    for (let i = 0; i < around; i++) {
      const angle = (2 * Math.PI * i) / around;
      positions.push(radius * Math.cos(angle), radius * Math.sin(angle), (length * k) / along);
    }
  }
  for (let k = 0; k < along; k++) {
    for (let i = 0; i < around; i++) {
      const j = (i + 1) % around;
      const [a, b, c, d] = [k * around + i, k * around + j, (k + 1) * around + j, (k + 1) * around + i];
      indices.push(a, b, c, a, c, d);
    }
  }
  if (caps) {
    const bottom = positions.length / 3;
    positions.push(0, 0, 0, 0, 0, length);
    for (let i = 0; i < around; i++) {
      const j = (i + 1) % around;
      indices.push(bottom, j, i, bottom + 1, along * around + i, along * around + j);
    }
  }
  return mesh(positions, indices);
}

/** Flat grid in the xy plane facing +z */
export function sheet(width: number, height: number, columns: number, rows: number): MeshData {
  const positions: number[] = [];
  const indices: number[] = [];
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= columns; i++) positions.push(width * (i / columns - 0.5), height * (j / rows - 0.5), 0);
  }
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < columns; i++) {
      const a = j * (columns + 1) + i;
      indices.push(a, a + 1, a + columns + 2, a, a + columns + 2, a + columns + 1);
    }
  }
  return mesh(positions, indices);
}

/** Sphere with folds and bumps, a stand-in for a brain surface: 20 n² triangles */
export function brainlike(radius: number, n: number, seed = 1, depth = 0.06): MeshData {
  const random = randomizer(seed);
  const waves = Array.from({ length: 12 }, () => {
    const frequency = (4 + 14 * random()) / radius;
    const theta = Math.acos(2 * random() - 1);
    const phi = 2 * Math.PI * random();
    return [
      frequency * Math.sin(theta) * Math.cos(phi),
      frequency * Math.sin(theta) * Math.sin(phi),
      frequency * Math.cos(theta),
      2 * Math.PI * random(),
      1 / Math.sqrt(12),
    ];
  });
  return warped(icosphere(radius, n), (x, y, z) => {
    let height = 0;
    for (const [fx, fy, fz, phase, weight] of waves) height += weight * Math.sin(fx * x + fy * y + fz * z + phase);
    const scale = 1 + depth * height;
    return [x * scale, y * scale, z * scale];
  });
}

/** A ball cut out of a gyroid wall, a maze of thin sheets with many handles; `n` grid points per side */
export function gyroid(radius: number, n: number, periods = 2, wall = 0.5): MeshData {
  const step = (2 * radius) / (n - 3);
  const wave = (2 * Math.PI * periods) / (2 * radius);
  const field = (i: number, j: number, k: number): number => {
    const [x, y, z] = [i, j, k].map((index) => (index - (n - 1) / 2) * step);
    const [a, b, c] = [wave * x + 0.3, wave * y + 0.7, wave * z + 1.1];
    const sheet = Math.abs(Math.sin(a) * Math.cos(b) + Math.sin(b) * Math.cos(c) + Math.sin(c) * Math.cos(a)) - wall;
    return Math.max(sheet / wave, Math.hypot(x, y, z) - radius);
  };
  const inside = new Uint8Array(n * n * n);
  for (let i = 0; i < inside.length; i++) inside[i] = field(i % n, Math.floor(i / n) % n, Math.floor(i / n / n)) < 0 ? 1 : 0;
  const { points, indices } = extractSurface(inside, [n, n, n], (x, y, z, axis) => {
    const from = field(x, y, z);
    return from / (from - field(x + (axis === 0 ? 1 : 0), y + (axis === 1 ? 1 : 0), z + (axis === 2 ? 1 : 0)));
  });
  return { positions: points.finish().map((value) => (value - (n - 1) / 2) * step), indices };
}

/** The same mesh as a triangle soup: every triangle has its own three vertices */
export function soup(source: MeshData): MeshData {
  const positions = new Float32Array(3 * source.indices.length);
  source.indices.forEach((v, corner) => positions.set(source.positions.subarray(3 * v, 3 * v + 3), 3 * corner));
  return { positions, indices: Uint32Array.from(source.indices, (_, corner) => corner) };
}

export function flipped(source: MeshData): MeshData {
  const indices = source.indices.slice();
  for (let c = 0; c < indices.length; c += 3) [indices[c + 1], indices[c + 2]] = [indices[c + 2], indices[c + 1]];
  return { positions: source.positions.slice(), indices };
}

export function withoutFaces(source: MeshData, remove: (triangle: number) => boolean): MeshData {
  return { positions: source.positions.slice(), indices: source.indices.filter((_, c) => !remove(Math.floor(c / 3))) };
}
