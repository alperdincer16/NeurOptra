import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { bvhOf, isClosed, prepareMesh } from './mesh-prep';
import type { MeshData } from '@/lib/geometry/mesh';

function sphere(radius = 10, detail = 24): MeshData {
  const g = new THREE.SphereGeometry(radius, detail * 2, detail);
  return { positions: new Float32Array(g.getAttribute('position').array), indices: new Uint32Array(g.getIndex()!.array) };
}

function weld(positions: Float32Array, indices: Uint32Array): MeshData {
  const seen = new Map<string, number>();
  const map = Array.from({ length: positions.length / 3 }, (_, v) => {
    const key = [0, 1, 2].map((c) => positions[v * 3 + c].toFixed(4)).join();
    if (!seen.has(key)) seen.set(key, v);
    return seen.get(key)!;
  });
  return { positions, indices: indices.map((v) => map[v]) };
}

describe('prepareMesh', () => {
  it('keeps triangle numbering and finds hits through the serialized tree', () => {
    const mesh = sphere();
    const before = mesh.indices.slice();
    const prepared = prepareMesh(mesh);
    const bvh = bvhOf(mesh, prepared);
    expect(mesh.indices).toEqual(before);
    const hit = bvh.raycastFirst(new THREE.Ray(new THREE.Vector3(3, 2, 50), new THREE.Vector3(0, 0, -1)), THREE.DoubleSide)!;
    expect(hit.point.length()).toBeCloseTo(10, 0);
    const [a, b, c] = [0, 1, 2].map((k) => new THREE.Vector3().fromArray(mesh.positions, mesh.indices[hit.faceIndex! * 3 + k] * 3));
    expect(new THREE.Triangle(a, b, c).containsPoint(hit.point)).toBe(true);
  });
  it('gives outward normals and support points on the surface', () => {
    const mesh = sphere();
    const { shading, support } = prepareMesh(mesh);
    for (let v = 0; v < mesh.positions.length / 3; v += 17) {
      const n = new THREE.Vector3().fromArray(shading, v * 4).divideScalar(32767);
      const p = new THREE.Vector3().fromArray(mesh.positions, v * 3).normalize();
      expect(n.dot(p)).toBeGreaterThan(0.9);
    }
    expect(Math.max(...support)).toBeGreaterThan(9.8);
  });
  it('recognizes closed surfaces', () => {
    const g = new THREE.TorusKnotGeometry(10, 3, 60, 12);
    const { positions, indices } = weld(new Float32Array(g.getAttribute('position').array), new Uint32Array(g.getIndex()!.array));
    expect(isClosed({ positions, indices })).toBe(true);
    expect(isClosed({ positions, indices: indices.slice(3) })).toBe(false);
    const flipped = indices.slice();
    [flipped[0], flipped[1]] = [flipped[1], flipped[0]];
    expect(isClosed({ positions, indices: flipped })).toBe(false);
  });
  it('separates grooves from ridges', () => {
    // A corrugated sheet: z = sin(x)
    const g = new THREE.PlaneGeometry(20, 20, 80, 80);
    const p = new Float32Array(g.getAttribute('position').array);
    for (let i = 0; i < p.length; i += 3) p[i + 2] = Math.sin(p[i]);
    const { shading } = prepareMesh({ positions: p, indices: new Uint32Array(g.getIndex()!.array) });
    let ridge = 0;
    let groove = 0;
    for (let v = 0; v < p.length / 3; v++) {
      if (Math.abs(p[v * 3 + 1]) > 8 || Math.abs(p[v * 3]) > 8) continue;
      if (p[v * 3 + 2] > 0.95) ridge = Math.min(ridge || 1e9, shading[v * 4 + 3]);
      if (p[v * 3 + 2] < -0.95) groove = Math.max(groove || -1e9, shading[v * 4 + 3]);
    }
    expect(ridge).toBeGreaterThan(0);
    expect(groove).toBeLessThan(0);
  });
});
