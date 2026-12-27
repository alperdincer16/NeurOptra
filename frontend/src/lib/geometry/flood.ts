/** Walking over the surface inside a sphere, the footprint of brushes and brush selections. */
import { countEdgeUse, NONE } from './connectivity';
import type { MeshTopology } from './contract';

/**
 * Finds the part of a surface inside a ball that is connected to a seed triangle within the
 * ball. The walk only crosses edges that pass through the ball, so the far side of a thin
 * wall and separate structures nearby are never reached. Buffers are reused between calls.
 */
export class SphereFlood {
  /** Visited triangles; the first `triangleCount` entries are valid until the next call */
  readonly triangles: Uint32Array;
  triangleCount = 0;
  /** Vertices of visited triangles inside the ball; the first `vertexCount` entries are valid */
  readonly vertices: Uint32Array;
  /** Squared distance of each of these vertices to the center */
  readonly squaredDistances: Float64Array;
  vertexCount = 0;

  private readonly topology: MeshTopology;
  private readonly triangleStamp: Uint32Array;
  private readonly vertexStamp: Uint32Array;
  private stamp = 0;
  private readonly edgeUse: Uint32Array;

  constructor(topology: MeshTopology) {
    const triangleTotal = topology.mesh.indices.length / 3;
    const vertexTotal = topology.mesh.positions.length / 3;
    this.topology = topology;
    this.triangles = new Uint32Array(triangleTotal);
    this.vertices = new Uint32Array(vertexTotal);
    this.squaredDistances = new Float64Array(vertexTotal);
    this.triangleStamp = new Uint32Array(triangleTotal);
    this.vertexStamp = new Uint32Array(vertexTotal);
    this.edgeUse = countEdgeUse(topology.mesh.indices, topology.triangleEdges, topology.edges.length / 2);
  }

  /** `positions` may differ from the topology's mesh, as during a sculpting stroke */
  run(positions: Float32Array, seedTriangle: number, x: number, y: number, z: number, radius: number): void {
    this.triangleCount = 0;
    this.vertexCount = 0;
    const { indices } = this.topology.mesh;
    const { triangleNeighbors, triangleEdges } = this.topology;
    if (!(seedTriangle >= 0 && seedTriangle < this.triangles.length) || !(radius > 0)) return;
    this.stamp++;
    const { stamp, triangleStamp, vertexStamp, triangles } = this;
    const limit = radius * radius;
    triangles[this.triangleCount++] = seedTriangle;
    triangleStamp[seedTriangle] = stamp;
    for (let head = 0; head < this.triangleCount; head++) {
      const start = 3 * triangles[head];
      for (let c = start; c < start + 3; c++) {
        const v = indices[c];
        if (vertexStamp[v] === stamp) continue;
        vertexStamp[v] = stamp;
        const dx = positions[3 * v] - x;
        const dy = positions[3 * v + 1] - y;
        const dz = positions[3 * v + 2] - z;
        const squared = dx * dx + dy * dy + dz * dz;
        if (squared > limit) continue;
        this.vertices[this.vertexCount] = v;
        this.squaredDistances[this.vertexCount++] = squared;
      }
      for (let c = start; c < start + 3; c++) {
        const neighbor = triangleNeighbors[c];
        if (neighbor !== NONE && triangleStamp[neighbor] === stamp) continue;
        const a = 3 * indices[c];
        const b = 3 * indices[c === start + 2 ? start : c + 1];
        const ex = positions[b] - positions[a];
        const ey = positions[b + 1] - positions[a + 1];
        const ez = positions[b + 2] - positions[a + 2];
        const px = x - positions[a];
        const py = y - positions[a + 1];
        const pz = z - positions[a + 2];
        const squaredLength = ex * ex + ey * ey + ez * ez;
        let t = squaredLength > 0 ? (px * ex + py * ey + pz * ez) / squaredLength : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const qx = px - t * ex;
        const qy = py - t * ey;
        const qz = pz - t * ez;
        if (qx * qx + qy * qy + qz * qz > limit) continue;
        if (neighbor !== NONE) {
          triangleStamp[neighbor] = stamp;
          triangles[this.triangleCount++] = neighbor;
        } else if (this.edgeUse[triangleEdges[c]] > 2) {
          this.crossNonManifoldEdge(triangleEdges[c], indices[c]);
        }
      }
    }
  }

  private crossNonManifoldEdge(edge: number, vertex: number): void {
    const { vertexTriangleOffsets, vertexTriangles, triangleEdges } = this.topology;
    for (let i = vertexTriangleOffsets[vertex]; i < vertexTriangleOffsets[vertex + 1]; i++) {
      const t = vertexTriangles[i];
      if (this.triangleStamp[t] === this.stamp) continue;
      if (triangleEdges[3 * t] !== edge && triangleEdges[3 * t + 1] !== edge && triangleEdges[3 * t + 2] !== edge) continue;
      this.triangleStamp[t] = this.stamp;
      this.triangles[this.triangleCount++] = t;
    }
  }
}

const floods = new WeakMap<Uint32Array, SphereFlood>();

/** The flood of a topology; topologies that share their connectivity share the buffers */
export function floodOf(topology: MeshTopology): SphereFlood {
  let flood = floods.get(topology.triangleEdges);
  if (!flood) {
    flood = new SphereFlood(topology);
    floods.set(topology.triangleEdges, flood);
  }
  return flood;
}
