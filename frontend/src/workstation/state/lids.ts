/** Flat lids over the openings of a surface. They only serve to measure what it encloses, and are never shown or stored. */
import { buildEdgeTable, DisjointSets, nextCorner } from '@/lib/geometry/connectivity';
import type { MeshData } from '@/lib/geometry/mesh';
import { joinSeams } from '@/lib/geometry/seams';

/**
 * Connects every rim with a point in its middle. A triangle that faces the wrong way, is there
 * twice or sticks out of the surface has a rim as well: its lid makes up for what it would do to
 * the volume. That holds for single triangles. Where a larger part is there twice or turned, the
 * result can be measured, but the figure is wrong: remove that first (`sound` in mesh-tools.ts).
 */
export function withLids(source: MeshData): { mesh: MeshData; /** Whether there are openings, and not only triangles that are wrong */ open: boolean } {
  const { positions: p, indices } = joinSeams(source);
  const vertices = p.length / 3;
  const { edges, cornerEdges, edgeUse } = buildEdgeTable(indices, vertices);
  // Where a surface is closed, the triangles on both sides of an edge run along it in opposite directions.
  const surplus = new Int32Array(edgeUse.length);
  for (let c = 0; c < indices.length; c++) surplus[cornerEdges[c]] += Math.sign(indices[nextCorner(c)] - indices[c]);
  const rims: number[] = [];
  const joined = new DisjointSets(vertices);
  surplus.forEach((times, edge) => {
    if (!times) return;
    rims.push(edge);
    joined.union(edges[2 * edge], edges[2 * edge + 1]);
  });

  const middles = new Map<number, { sum: number[]; length: number; vertex: number }>();
  const lids: number[] = [];
  for (const edge of rims) {
    const [a, b] = [edges[2 * edge], edges[2 * edge + 1]];
    const rim = joined.find(a);
    let middle = middles.get(rim);
    if (!middle) middles.set(rim, (middle = { sum: [0, 0, 0], length: 0, vertex: vertices + middles.size }));
    // Long edges weigh more, so that the middle does not depend on how finely a rim is divided.
    const length = Math.hypot(p[3 * a] - p[3 * b], p[3 * a + 1] - p[3 * b + 1], p[3 * a + 2] - p[3 * b + 2]);
    middle.length += length;
    for (let k = 0; k < 3; k++) middle.sum[k] += (length * (p[3 * a + k] + p[3 * b + k])) / 2;
    const [from, to] = surplus[edge] > 0 ? [b, a] : [a, b];
    for (let times = Math.abs(surplus[edge]); times > 0; times--) lids.push(from, to, middle.vertex);
  }

  const positions = new Float32Array(3 * (vertices + middles.size));
  positions.set(p);
  for (const { sum, length, vertex } of middles.values()) positions.set(sum.map((value) => value / (length || 1)), 3 * vertex);
  const closed = new Uint32Array(indices.length + lids.length);
  closed.set(indices);
  closed.set(lids, indices.length);
  return { mesh: { positions, indices: closed }, open: edgeUse.includes(1) };
}
