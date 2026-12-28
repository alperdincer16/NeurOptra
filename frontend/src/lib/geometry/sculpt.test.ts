import { describe, expect, it } from 'vitest';
import type { SculptBrush } from './contract';
import type { MeshData, Vec3 } from './mesh';
import { computeNormals } from './normals';
import { beginSculpt } from './sculpt';
import { solidProblems } from './testing/inspect';
import { box, brainlike, icosphere, sheet, soup } from './testing/shapes';
import { buildTopology, topologyOf } from './topology';
import { weldExact } from './weld';

const brush = (change: Partial<SculptBrush>): SculptBrush => ({
  tool: 'draw', radiusMm: 4, strength: 1, falloff: 'smooth', invert: false, maxDepthMm: 0, ...change,
});
const point = (mesh: { positions: Float32Array }, v: number): Vec3 => [...mesh.positions.subarray(3 * v, 3 * v + 3)] as unknown as Vec3;
const distance = (a: Vec3, b: Vec3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** The triangle whose centroid is nearest to a point, and that centroid */
function hit(mesh: MeshData, target: Vec3): { center: Vec3; seedTriangle: number } {
  let best = { center: target, seedTriangle: 0 };
  let nearest = Infinity;
  for (let t = 0; t < mesh.indices.length / 3; t++) {
    const corners = [0, 1, 2].map((k) => point(mesh, mesh.indices[3 * t + k]));
    const center = [0, 1, 2].map((axis) => (corners[0][axis] + corners[1][axis] + corners[2][axis]) / 3) as Vec3;
    const d = distance(center, target);
    if (d < nearest) {
      nearest = d;
      best = { center, seedTriangle: t };
    }
  }
  return best;
}

const movedVertices = (mesh: MeshData, positions: Float32Array): number[] =>
  Array.from({ length: positions.length / 3 }, (_, v) => v).filter((v) => distance(point(mesh, v), point({ positions }, v)) > 0);

describe('beginSculpt', () => {
  it('moves only vertices within the radius that are connected to the hit point', () => {
    const slab = box([40, 40, 0.5], 40);
    const spot = hit(slab, [0, 0, 0.25]);
    for (const tool of ['draw', 'inflate', 'pinch', 'grab'] as const) {
      const stroke = beginSculpt(buildTopology(slab), brush({ tool }));
      const reported = stroke.dab({ ...spot, delta: [0, 0, 1] }).slice();
      const moved = movedVertices(slab, stroke.positions);
      expect(moved.length, tool).toBeGreaterThan(20);
      for (const v of moved) {
        expect(point(slab, v)[2], tool).toBeCloseTo(0.25, 5);
        expect(distance(point(slab, v), spot.center)).toBeLessThanOrEqual(4);
        expect(reported).toContain(v);
      }
      expect(solidProblems(stroke.finish()).filter((problem) => !problem.startsWith('degenerate')), tool).toEqual([]);
    }
  });

  it('raises and lowers by a tenth of the radius at the center', () => {
    const mesh = icosphere(30, 60);
    const spot = hit(mesh, [0, 0, 30]);
    for (const tool of ['draw', 'inflate'] as const) {
      for (const invert of [false, true]) {
        const stroke = beginSculpt(buildTopology(mesh), brush({ tool, radiusMm: 8, invert }));
        stroke.dab(spot);
        let extreme = 0;
        for (const v of movedVertices(mesh, stroke.positions)) {
          const change = Math.hypot(...point(stroke, v)) - 30;
          if (Math.abs(change) > Math.abs(extreme)) extreme = change;
        }
        expect(extreme).toBeCloseTo(invert ? -0.8 : 0.8, 1);
      }
    }
  });

  it('keeps the normals of all vertices current', () => {
    const mesh = brainlike(30, 30);
    const stroke = beginSculpt(buildTopology(mesh), brush({ radiusMm: 7 }));
    for (const target of [[30, 0, 0], [28, 6, 0], [25, 12, 3]] as Vec3[]) {
      stroke.dab(hit({ positions: stroke.positions, indices: mesh.indices }, target));
    }
    const expected = computeNormals(stroke.positions, mesh.indices);
    let largest = 0;
    for (let i = 0; i < expected.length; i++) largest = Math.max(largest, Math.abs(expected[i] - stroke.normals[i]));
    expect(largest).toBeLessThan(1e-5);
  });

  it('works the same on coarse and fine meshes', () => {
    const height = (n: number, tool: SculptBrush['tool'], start: (r: number) => number): number => {
      const flat = sheet(40, 40, n, n);
      const positions = flat.positions.slice();
      for (let i = 0; i < positions.length; i += 3) positions[i + 2] = start(Math.hypot(positions[i], positions[i + 1]));
      const mesh = { positions, indices: flat.indices };
      const stroke = beginSculpt(buildTopology(mesh), brush({ tool, radiusMm: 10, strength: 0.7 }));
      for (let i = 0; i < 5; i++) stroke.dab(hit({ positions: stroke.positions, indices: mesh.indices }, [0.1, 0.1, start(0)]));
      let top = -Infinity;
      for (let i = 2; i < positions.length; i += 3) top = Math.max(top, stroke.positions[i]);
      return top;
    };
    expect(height(20, 'draw', () => 0) / height(80, 'draw', () => 0)).toBeCloseTo(1, 1);
    const bump = (r: number): number => 2 * Math.exp(-((r / 3) ** 2));
    const [coarse, fine] = [height(30, 'smooth', bump), height(120, 'smooth', bump)];
    expect(fine).toBeLessThan(1.4);
    expect(coarse / fine).toBeGreaterThan(0.85);
    expect(coarse / fine).toBeLessThan(1.15);
  });

  it('flattens onto the plane of the region', () => {
    const flat = sheet(20, 20, 40, 40);
    const rough = { positions: flat.positions.map((x, i) => (i % 3 === 2 ? 0.3 * Math.sin(i) + 5 : x)), indices: flat.indices };
    const stroke = beginSculpt(buildTopology(rough), brush({ tool: 'flatten', radiusMm: 6, falloff: 'constant' }));
    stroke.dab(hit(rough, [0, 0, 5]));
    for (const v of movedVertices(rough, stroke.positions)) expect(point(stroke, v)[2]).toBeCloseTo(5, 1);
  });

  it('smooths noise away without moving the rim of a sheet inwards', () => {
    const flat = sheet(20, 20, 40, 40);
    const rough = { positions: flat.positions.map((x, i) => (i % 3 === 2 ? 0.2 * Math.sin(37 * i) : x)), indices: flat.indices };
    const stroke = beginSculpt(buildTopology(rough), brush({ tool: 'smooth', radiusMm: 6 }));
    const roughness = (positions: Float32Array): number => {
      let sum = 0;
      for (let i = 0; i < positions.length; i += 3) if (Math.hypot(positions[i], positions[i + 1]) < 3) sum += positions[i + 2] ** 2;
      return sum;
    };
    stroke.dab(hit(rough, [0, 0, 0]));
    expect(roughness(stroke.positions)).toBeLessThan(0.1 * roughness(rough.positions));
    const atRim = beginSculpt(buildTopology(flat), brush({ tool: 'smooth', radiusMm: 6 }));
    for (let i = 0; i < 10; i++) atRim.dab(hit(flat, [0, -10, 0]));
    for (let v = 1; v < 40; v++) expect(point(atRim, v)[1]).toBeCloseTo(-10, 5);
  });

  it('pinches towards the center and expands when inverted', () => {
    const flat = sheet(20, 20, 40, 40);
    const spot = hit(flat, [0, 0, 0]);
    for (const invert of [false, true]) {
      const stroke = beginSculpt(buildTopology(flat), brush({ tool: 'pinch', radiusMm: 6, invert }));
      stroke.dab(spot);
      for (const v of movedVertices(flat, stroke.positions)) {
        const [before, after] = [distance(point(flat, v), spot.center), distance(point(stroke, v), spot.center)];
        if (invert) expect(after).toBeGreaterThan(before - 1e-5);
        else expect(after).toBeLessThan(before + 1e-5);
        expect(point(stroke, v)[2]).toBeCloseTo(0, 5);
      }
    }
  });

  it('grab keeps the vertices of its first dab and follows the pointer', () => {
    const mesh = icosphere(20, 40);
    const spot = hit(mesh, [0, 0, 20]);
    const stroke = beginSculpt(buildTopology(mesh), brush({ tool: 'grab', radiusMm: 5 }));
    stroke.dab({ ...spot, delta: [0, 0, 0] });
    stroke.dab({ center: [0, 0, 25], seedTriangle: -1, delta: [0, 0, 5] });
    stroke.dab({ center: [4, 0, 27], seedTriangle: 9999999, delta: [4, 0, 2] });
    const moved = movedVertices(mesh, stroke.positions);
    let farthest = 0;
    for (const v of moved) {
      expect(distance(point(mesh, v), spot.center)).toBeLessThanOrEqual(5);
      farthest = Math.max(farthest, distance(point(mesh, v), point(stroke, v)));
    }
    expect(farthest).toBeGreaterThan(0.95 * Math.hypot(4, 7));
    expect(farthest).toBeLessThanOrEqual(Math.hypot(4, 7) + 1e-4);
  });

  it('honors the depth limit in every tool', () => {
    const mesh = brainlike(30, 30, 2, 0.1);
    for (const tool of ['draw', 'inflate', 'smooth', 'flatten', 'pinch', 'grab'] as const) {
      const stroke = beginSculpt(buildTopology(mesh), brush({ tool, radiusMm: 8, maxDepthMm: 0.5 }));
      for (let i = 0; i < 12; i++) stroke.dab({ ...hit(mesh, [30, 0, 0]), delta: [0.3, 0, 0] });
      const depths = movedVertices(mesh, stroke.positions).map((v) => distance(point(mesh, v), point(stroke, v)));
      expect(Math.max(...depths), tool).toBeLessThanOrEqual(0.5 + 1e-5);
      if (tool !== 'pinch' && tool !== 'smooth') expect(Math.max(...depths), tool).toBeGreaterThan(0.45);
    }
  });

  it('respects the mask', () => {
    const mesh = icosphere(20, 30);
    const mask = new Uint8Array(mesh.positions.length / 3);
    for (let v = 0; v < mask.length; v++) mask[v] = mesh.positions[3 * v] > 0 ? 1 : 0;
    const stroke = beginSculpt(buildTopology(mesh), brush({ radiusMm: 8 }), mask);
    stroke.dab(hit(mesh, [0, 0, 20]));
    const moved = movedVertices(mesh, stroke.positions);
    expect(moved.length).toBeGreaterThan(10);
    for (const v of moved) expect(mask[v]).toBe(1);
  });

  it('does not tear a surface apart whose triangles have points of their own', () => {
    const whole = brainlike(20, 12);
    const loose = soup(whole);
    const spot = hit(whole, [0, 0, 20]);
    // one corner of a triangle must stay, so everything at its place has to
    const fixed = point(whole, whole.indices[3 * spot.seedTriangle]);
    const maskOf = (mesh: MeshData): Uint8Array => {
      const mask = new Uint8Array(mesh.positions.length / 3).fill(1);
      mask[Array.from(mask.keys()).find((v) => distance(point(mesh, v), fixed) === 0)!] = 0;
      return mask;
    };
    for (const tool of ['draw', 'inflate', 'flatten', 'smooth', 'pinch', 'grab'] as const) {
      const run = (mesh: MeshData): { positions: Float32Array; normals: Float32Array; changed: Set<number>; mesh: MeshData } => {
        const stroke = beginSculpt(topologyOf(mesh), brush({ tool, radiusMm: 7, strength: 0.7 }), maskOf(mesh));
        const changed = new Set<number>();
        for (let i = 0; i < 3; i++) for (const v of stroke.dab({ ...spot, delta: [0.1, 0, 0.3] })) changed.add(v);
        return { positions: stroke.positions, normals: stroke.normals, changed, mesh: stroke.finish() };
      };
      const [expected, result] = [run(whole), run(loose)];
      expect(result.mesh.indices).toEqual(loose.indices);
      expect(solidProblems(weldExact(result.mesh)).filter((problem) => !problem.startsWith('degenerate')), tool).toEqual([]);
      for (let c = 0; c < whole.indices.length; c++) {
        expect(distance(point(result, c), point(expected, whole.indices[c])), tool).toBeLessThan(1e-4);
        expect(distance(point({ positions: result.normals }, c), point({ positions: expected.normals }, whole.indices[c])), tool).toBeLessThan(1e-3);
        expect(result.changed.has(c), tool).toBe(expected.changed.has(whole.indices[c]));
      }
      expect(movedVertices(whole, expected.positions).length).toBeGreaterThan(30);
    }
  });
  it('never touches the input and hands over an independent mesh with its topology', () => {
    const mesh = icosphere(20, 20);
    const before = { positions: mesh.positions.slice(), indices: mesh.indices.slice() };
    const stroke = beginSculpt(topologyOf(mesh), brush({}));
    stroke.dab(hit(mesh, [0, 0, 20]));
    const result = stroke.finish();
    expect(mesh).toEqual(before);
    expect(result.positions.buffer).not.toBe(mesh.positions.buffer);
    expect(result.indices.buffer).not.toBe(mesh.indices.buffer);
    expect(topologyOf(result).triangleEdges).toBe(topologyOf(mesh).triangleEdges);
    stroke.dab(hit(mesh, [20, 0, 0]));
    expect(result.positions).not.toEqual(stroke.positions);
    expect(solidProblems(result)).toEqual([]);
  });

  it('ignores dabs that hit nothing', () => {
    const mesh = icosphere(20, 10);
    for (const tool of ['draw', 'grab', 'smooth'] as const) {
      const stroke = beginSculpt(buildTopology(mesh), brush({ tool }));
      expect(stroke.dab({ center: [0, 0, 60], seedTriangle: 5 }).length).toBe(0);
      expect(stroke.dab({ center: [NaN, 0, 0], seedTriangle: 5 }).length).toBe(0);
      expect(stroke.dab({ center: [0, 0, 20], seedTriangle: -1 }).length).toBe(0);
      expect(stroke.finish().positions).toEqual(mesh.positions);
    }
  });
});
