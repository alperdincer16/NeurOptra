import { describe, expect, it } from 'vitest';
import { signedVolume } from './audit';
import { emptyMesh, vertexCount, type MeshData } from './mesh';
import { mergeMeshes } from './parts';
import { deleteFaces, extractFaces, separateParts } from './separate';
import { smoothMesh } from './smooth';
import { subdivideMesh } from './subdivide';
import { bruteDistance, inspect, solidProblems } from './testing/inspect';
import { box, brainlike, flipped, icosphere, randomizer, sheet, soup, torus, translated, tube, withoutFaces } from './testing/shapes';
import { meshFromMask } from './voxel';

const facesWhere = (mesh: MeshData, test: (x: number, y: number, z: number) => boolean): Uint32Array => {
  const faces: number[] = [];
  for (let t = 0; t < mesh.indices.length / 3; t++) {
    const center = [0, 1, 2].map((axis) => [0, 1, 2].reduce((sum, k) => sum + mesh.positions[3 * mesh.indices[3 * t + k] + axis], 0) / 3);
    if (test(center[0], center[1], center[2])) faces.push(t);
  }
  return Uint32Array.from(faces);
};
const snapshot = (mesh: MeshData): MeshData => ({ positions: mesh.positions.slice(), indices: mesh.indices.slice() });

describe('deleting and extracting faces', () => {
  const mesh = icosphere(10, 8);
  it('splits the surface without losing a triangle', () => {
    const faces = facesWhere(mesh, (x) => x > 4);
    const { selected, rest } = extractFaces(mesh, faces);
    expect(selected.indices.length / 3).toBe(faces.length);
    expect(selected.indices.length + rest.indices.length).toBe(mesh.indices.length);
    expect(inspect(selected).area + inspect(rest).area).toBeCloseTo(inspect(mesh).area, 3);
    expect(inspect(rest)).toMatchObject({ unusedVertices: 0, misorientedEdges: 0, crowdedEdges: 0 });
    expect(deleteFaces(mesh, faces)).toEqual(rest);
  });
  it('explains selections that make no sense', () => {
    const all = Uint32Array.from({ length: 1280 }, (_, i) => i);
    expect(() => deleteFaces(mesh, new Uint32Array(0))).toThrow('Nothing is selected');
    expect(() => deleteFaces(mesh, all)).toThrow('Delete the object instead');
    expect(() => extractFaces(mesh, all)).toThrow('nothing would be left');
    expect(() => deleteFaces(mesh, Uint32Array.of(5000))).toThrow('does not belong to this surface');
  });
});

describe('separateParts', () => {
  it('returns the pieces by size and keeps cavities with their solid', () => {
    const parts = separateParts(mergeMeshes([
      icosphere(2, 4, [30, 0, 0]),
      flipped(icosphere(3, 5)),
      icosphere(1, 3), // a separate solid inside the cavity
      icosphere(10, 10),
      flipped(icosphere(0.4, 2, [6, 0, 0])),
    ]));
    expect(parts).toHaveLength(3);
    const volumes = parts.map(signedVolume);
    expect(volumes[0]).toBeCloseTo(signedVolume(icosphere(10, 10)) - signedVolume(icosphere(3, 5)) - signedVolume(icosphere(0.4, 2)), 1);
    expect(volumes[1]).toBeCloseTo(signedVolume(icosphere(2, 4)), 2);
    expect(volumes[2]).toBeCloseTo(signedVolume(icosphere(1, 3)), 3);
    for (const part of parts) expect(solidProblems(part)).toEqual([]);
  });
  it('sorts open pieces by area and joins triangles that only share positions', () => {
    const parts = separateParts(soup(mergeMeshes([sheet(2, 2, 2, 2), sheet(10, 10, 3, 3)].map((m, i) => translated(m, [0, 0, 5 * i])))));
    expect(parts.map((part) => part.indices.length / 3)).toEqual([18, 8]);
    // closed neighbors that touch stay separate
    expect(separateParts(mergeMeshes([box([1, 1, 1]), box([1, 1, 1], 1, [1, 0, 0])]))).toHaveLength(2);
  });
  it('handles thousands of pieces and none at all', () => {
    const specks = mergeMeshes(Array.from({ length: 3000 }, (_, i) => box([1, 1, 1], 1, [2 * (i % 60), 2 * Math.floor(i / 60), 0])));
    expect(separateParts(specks)).toHaveLength(3000);
    expect(separateParts(emptyMesh())).toEqual([]);
  });
});

describe('smoothMesh', () => {
  const noisy = (mesh: MeshData, amount: number): MeshData => {
    const random = randomizer(1);
    return { positions: mesh.positions.map((x) => x + amount * (2 * random() - 1)), indices: mesh.indices };
  };
  const roughness = (mesh: MeshData, radius: number): number => {
    let sum = 0;
    for (let i = 0; i < mesh.positions.length; i += 3) sum += (Math.hypot(...mesh.positions.subarray(i, i + 3)) - radius) ** 2;
    return Math.sqrt((3 * sum) / mesh.positions.length);
  };
  it('keeps the volume with taubin, as documented', () => {
    const change = (mesh: MeshData, iterations: number): number =>
      Math.abs(signedVolume(smoothMesh(mesh, { method: 'taubin', iterations, strength: 1 })) / signedVolume(mesh) - 1);
    for (const mesh of [icosphere(20, 32), icosphere(20, 10), torus(20, 1.5, 120, 10)]) for (const iterations of [1, 3, 10, 50]) expect(change(mesh, iterations)).toBeLessThan(5e-5);
    expect(change(torus(20, 1, 120, 6), 50)).toBeLessThan(2e-4);
  });
  it('does not thin out the finest vessels or swallow single voxels', () => {
    const grid = { dims: [24, 24, 40] as [number, number, number], worldFromVoxel: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]] };
    const surfaceOf = (isMarked: (x: number, y: number, z: number) => boolean): MeshData =>
      meshFromMask(Uint8Array.from({ length: 24 * 24 * 40 }, (_, i) => (isMarked(i % 24, Math.floor(i / 24) % 24, Math.floor(i / 576)) ? 1 : 0)), grid, 0);
    const vessel = surfaceOf((x, y, z) => z > 3 && z < 37 && x === Math.round(12 + 8 * Math.sin(z / 5)) && y === Math.round(12 + 6 * Math.cos(z / 7)));
    const speck = surfaceOf((x, y, z) => x === 12 && y === 12 && z === 20);
    for (const [mesh, iterations, strength, loss] of [[vessel, 10, 0.5, 0.005], [vessel, 10, 1, 0.03], [vessel, 50, 1, 0.07], [speck, 50, 1, 0.001]] as const) {
      const smooth = smoothMesh(mesh, { method: 'taubin', iterations, strength });
      expect(solidProblems(smooth)).toEqual([]);
      expect(Math.abs(signedVolume(smooth) / signedVolume(mesh) - 1)).toBeLessThan(loss);
    }
  });
  it('moves points at the same place together and keeps the numbers of all', () => {
    const mesh = noisy(icosphere(10, 8), 0.2);
    for (const method of ['taubin', 'laplacian'] as const) {
      const options = { method, iterations: 10, strength: 1 };
      expect(smoothMesh(soup(mesh), options)).toEqual(soup(smoothMesh(mesh, options)));
    }
  });
  it('removes noise, and more of it with more strength and iterations', () => {
    const mesh = noisy(icosphere(20, 32), 0.15);
    const after = (iterations: number, strength: number): number => roughness(smoothMesh(mesh, { method: 'taubin', iterations, strength }), 20);
    expect(roughness(mesh, 20)).toBeGreaterThan(0.08);
    expect(after(10, 1)).toBeLessThan(0.03);
    expect(after(10, 0.3)).toBeGreaterThan(after(10, 1));
    expect(after(3, 0.5)).toBeGreaterThan(after(10, 0.5));
    expect(after(0, 1)).toBeCloseTo(roughness(mesh, 20), 6);
    expect(after(10, 0)).toBeCloseTo(roughness(mesh, 20), 6);
  });
  it('shrinks with laplacian', () => {
    const mesh = icosphere(20, 10);
    const smaller = smoothMesh(mesh, { method: 'laplacian', iterations: 10, strength: 1 });
    expect(signedVolume(smaller) / signedVolume(mesh)).toBeLessThan(0.9);
    expect(solidProblems(smaller)).toEqual([]);
  });
  it('moves only the inside of a selection', () => {
    const mesh = noisy(icosphere(20, 20), 0.2);
    const faces = facesWhere(mesh, (x, y, z) => z > 12);
    const result = smoothMesh(mesh, { method: 'taubin', iterations: 10, strength: 1, faces });
    const selected = new Set(faces);
    const touchedByRest = new Set<number>();
    mesh.indices.forEach((v, c) => { if (!selected.has(Math.floor(c / 3))) touchedByRest.add(v); });
    let moved = 0;
    for (let v = 0; v < vertexCount(mesh); v++) {
      const distance = Math.hypot(...[0, 1, 2].map((k) => mesh.positions[3 * v + k] - result.positions[3 * v + k]));
      if (touchedByRest.has(v)) expect(distance).toBe(0);
      else if (distance > 0.01) moved++;
    }
    expect(moved).toBeGreaterThan(100);
    expect(result.indices).toEqual(mesh.indices);
    expect(() => smoothMesh(mesh, { method: 'taubin', iterations: 5, strength: 1, faces: Uint32Array.of(3) })).toThrow('Select a larger area');
  });
  it('keeps holes and rims in place', () => {
    const open = tube(5, 20, 40, 20);
    const result = smoothMesh(open, { method: 'taubin', iterations: 30, strength: 1 });
    const height = (mesh: MeshData): number => Math.max(...mesh.positions.filter((_, i) => i % 3 === 2)) - Math.min(...mesh.positions.filter((_, i) => i % 3 === 2));
    expect(height(result)).toBeCloseTo(height(open), 3);
    expect(inspect(result).area / inspect(open).area).toBeCloseTo(1, 2);
    // small holes, some of them next to each other, neither close nor grow
    const ball = icosphere(10, 6);
    const holed = withoutFaces(ball, (t) => t % 50 < 3);
    const smooth = smoothMesh(holed, { method: 'taubin', iterations: 10, strength: 0.5 });
    expect(inspect(smooth).area / inspect(holed).area).toBeCloseTo(1, 2);
    for (let v = 0; v < vertexCount(holed); v++) expect(bruteDistance(holed, smooth.positions.subarray(3 * v, 3 * v + 3))).toBeLessThan(0.2);
    const plate = sheet(10, 10, 10, 10);
    const flat = smoothMesh(plate, { method: 'laplacian', iterations: 20, strength: 1 });
    for (let i = 2; i < flat.positions.length; i += 3) expect(flat.positions[i]).toBeCloseTo(0, 6);
  });
  it('stays finite on broken input and leaves the input alone', () => {
    const broken: MeshData = { positions: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 5, 5, 5, 9, 9, 9), indices: Uint32Array.of(0, 1, 2, 0, 1, 3, 1, 0, 2, 4, 4, 4, 0, 0, 1) };
    const before = snapshot(broken);
    for (const method of ['taubin', 'laplacian'] as const) {
      const result = smoothMesh(broken, { method, iterations: 20, strength: 1 });
      expect(result.positions.every(Number.isFinite)).toBe(true);
    }
    expect(broken).toEqual(before);
    expect(smoothMesh(emptyMesh(), { method: 'taubin', iterations: 5, strength: 1 })).toEqual(emptyMesh());
    expect(() => smoothMesh(broken, { method: 'taubin', iterations: 5, strength: 2 })).toThrow('between 0 and 1');
  });
});

describe('subdivideMesh', () => {
  it('keeps the shape exactly with midpoint', () => {
    const mesh = brainlike(20, 10);
    const result = subdivideMesh(mesh, { method: 'midpoint' });
    expect(result.indices.length).toBe(4 * mesh.indices.length);
    expect(solidProblems(result)).toEqual([]);
    expect(signedVolume(result)).toBeCloseTo(signedVolume(mesh), 1);
    expect(inspect(result).area / inspect(mesh).area).toBeCloseTo(1, 6);
    for (let v = 0; v < vertexCount(result); v += 41) expect(bruteDistance(mesh, result.positions.subarray(3 * v, 3 * v + 3))).toBeLessThan(3e-6);
    expect(result.positions.subarray(0, mesh.positions.length)).toEqual(mesh.positions);
  });
  it('stays closed around a selection of any form', () => {
    const mesh = brainlike(20, 10);
    const random = randomizer(6);
    for (const method of ['midpoint', 'loop'] as const) {
      for (const faces of [Uint32Array.of(17), facesWhere(mesh, (x) => x > 8), Uint32Array.from({ length: 2000 }, (_, i) => i).filter(() => random() < 0.3)]) {
        const result = subdivideMesh(mesh, { method, faces });
        expect(solidProblems(result)).toEqual([]);
        if (method === 'midpoint') expect(signedVolume(result)).toBeCloseTo(signedVolume(mesh), 1);
        const selected = new Set(faces);
        for (let t = 0; t < 2000; t += 7) {
          // vertices of unselected triangles stay where they are
          if (!selected.has(t)) for (let c = 3 * t; c < 3 * t + 3; c++) {
            const v = mesh.indices[c];
            expect(result.positions.subarray(3 * v, 3 * v + 3)).toEqual(mesh.positions.subarray(3 * v, 3 * v + 3));
          }
        }
      }
    }
  });
  it('converges to a rounder shape with loop', () => {
    let mesh = box([10, 10, 10], 2);
    for (let i = 0; i < 3; i++) mesh = subdivideMesh(mesh, { method: 'loop' });
    expect(solidProblems(mesh)).toEqual([]);
    expect(Math.max(...mesh.positions)).toBeLessThanOrEqual(5);
    expect(signedVolume(mesh)).toBeLessThan(950);
    expect(signedVolume(mesh)).toBeGreaterThan(700);
    // rims are treated as curves of their own, so a flat sheet stays flat and keeps its straight sides
    const plate = subdivideMesh(sheet(10, 10, 5, 5), { method: 'loop' });
    expect(inspect(plate).area).toBeGreaterThan(98.5);
    for (let i = 2; i < plate.positions.length; i += 3) expect(plate.positions[i]).toBe(0);
  });
  it('drops collapsed triangles, handles crowded edges and refuses absurd sizes', () => {
    const fins: MeshData = { positions: Float32Array.of(0, 0, 0, 2, 0, 0, 1, 2, 0, 1, 0, 2, 1, -2, 0, 7, 7, 7), indices: Uint32Array.of(0, 1, 2, 0, 1, 3, 0, 1, 4, 5, 5, 0) };
    for (const method of ['midpoint', 'loop'] as const) {
      const result = subdivideMesh(fins, { method });
      expect(result.indices.length / 3).toBe(12);
      expect(inspect(result)).toMatchObject({ unusedVertices: 0, degenerateTriangles: 0, notFinite: 0, crowdedEdges: 2 });
    }
    expect(withoutFaces(icosphere(1, 1), () => false).indices.length).toBe(60);
    const large = { positions: new Float32Array(9), indices: new Uint32Array(3 * 2_100_000).map((_, i) => i % 3) };
    expect(() => subdivideMesh(large, { method: 'midpoint' })).toThrow('This would create 8,400,000 triangles');
  });
});
