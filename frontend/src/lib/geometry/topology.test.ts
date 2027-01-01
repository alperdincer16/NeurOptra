import { describe, expect, it } from 'vitest';
import { NONE } from './connectivity';
import { emptyMesh, type MeshData } from './mesh';
import { box, brainlike, icosphere, sheet, torus } from './testing/shapes';
import { adoptTopology, buildTopology, topologyOf } from './topology';

const rows = (offsets: Uint32Array, values: Uint32Array, v: number): number[] => [...values.subarray(offsets[v], offsets[v + 1])];

/** The same tables computed the slow and obvious way */
function expectTablesToMatch(mesh: MeshData): void {
  const topology = buildTopology(mesh);
  const { indices } = mesh;
  const vertices = mesh.positions.length / 3;
  const edgeKeys = new Map<string, number[]>();
  for (let c = 0; c < indices.length; c++) {
    const a = indices[c];
    const b = indices[c % 3 === 2 ? c - 2 : c + 1];
    const key = `${Math.min(a, b)}-${Math.max(a, b)}`;
    edgeKeys.set(key, [...(edgeKeys.get(key) ?? []), c]);
  }
  expect(topology.edges.length / 2).toBe(edgeKeys.size);
  for (let e = 0; e < topology.edges.length / 2; e++) {
    expect(topology.edges[2 * e]).toBeLessThanOrEqual(topology.edges[2 * e + 1]);
    const corners = edgeKeys.get(`${topology.edges[2 * e]}-${topology.edges[2 * e + 1]}`)!;
    for (const c of corners) expect(topology.triangleEdges[c]).toBe(e);
    const proper = corners.filter((c) => new Set(indices.subarray(3 * Math.floor(c / 3), 3 * Math.floor(c / 3) + 3)).size === 3);
    for (const c of proper) {
      const expected = proper.length === 2 ? Math.floor(proper.find((other) => other !== c)! / 3) : NONE;
      expect(topology.triangleNeighbors[c]).toBe(expected);
    }
  }
  for (let v = 0; v < vertices; v++) {
    const triangles: number[] = [];
    const neighbors = new Set<number>();
    for (let t = 0; t < indices.length / 3; t++) {
      const corners = [...indices.subarray(3 * t, 3 * t + 3)];
      if (!corners.includes(v)) continue;
      triangles.push(t);
      corners.filter((u) => u !== v).forEach((u) => neighbors.add(u));
    }
    expect(rows(topology.vertexTriangleOffsets, topology.vertexTriangles, v)).toEqual(triangles);
    expect(rows(topology.vertexNeighborOffsets, topology.vertexNeighbors, v).sort((a, b) => a - b)).toEqual(
      [...neighbors].sort((a, b) => a - b),
    );
  }
}

describe('buildTopology', () => {
  it('matches a direct computation on closed, open and genus-1 surfaces', () => {
    expectTablesToMatch(icosphere(10, 3));
    expectTablesToMatch(box([2, 3, 4], 2));
    expectTablesToMatch(torus(10, 3, 9, 7));
    expectTablesToMatch(sheet(4, 4, 4, 3));
  });

  it('handles empty, degenerate and non-manifold input', () => {
    expectTablesToMatch(emptyMesh());
    // three triangles on the edge 0-1, one collapsed triangle, one unused vertex
    const positions = Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, -1, 0, 9, 9, 9);
    expectTablesToMatch({ positions, indices: Uint32Array.of(0, 1, 2, 1, 0, 3, 0, 1, 4, 2, 2, 1) });
    // a collapsed triangle on a shared edge does not separate its neighbors
    const mesh = { positions, indices: Uint32Array.of(0, 1, 2, 1, 0, 3, 0, 0, 1) };
    expectTablesToMatch(mesh);
    expect(buildTopology(mesh).triangleNeighbors[0]).toBe(1);
  });

  it('is linear for a vertex shared by very many triangles', () => {
    const spokes = 50_000;
    const positions = new Float32Array(3 * (spokes + 1));
    const indices = new Uint32Array(3 * spokes);
    for (let i = 0; i < spokes; i++) {
      positions[3 * i + 3] = Math.cos(i);
      positions[3 * i + 4] = Math.sin(i);
      indices.set([0, i + 1, ((i + 1) % spokes) + 1], 3 * i);
    }
    const started = performance.now();
    const topology = buildTopology({ positions, indices });
    // Comparing every triangle with every other one would take many seconds, also on a fast computer
    expect(performance.now() - started).toBeLessThan(2000);
    expect(topology.edges.length / 2).toBe(2 * spokes);
  });

  it('satisfies the Euler formula', () => {
    const count = (mesh: MeshData): number =>
      mesh.positions.length / 3 - buildTopology(mesh).edges.length / 2 + mesh.indices.length / 3;
    expect(count(brainlike(60, 20))).toBe(2);
    expect(count(torus(10, 3, 24, 12))).toBe(0);
  });
});

describe('topologyOf', () => {
  it('builds once per mesh and adopts connectivity for moved vertices', () => {
    const mesh = icosphere(5, 4);
    const topology = topologyOf(mesh);
    expect(topologyOf(mesh)).toBe(topology);
    const moved = { positions: mesh.positions.map((x) => 2 * x), indices: mesh.indices.slice() };
    adoptTopology(topology, moved);
    expect(topologyOf(moved).mesh).toBe(moved);
    expect(topologyOf(moved).edges).toBe(topology.edges);
  });
});
