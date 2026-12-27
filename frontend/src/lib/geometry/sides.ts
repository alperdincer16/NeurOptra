/** Which side of a surface a point lies on, decided at its nearest point of the surface. */
import type { NearestPoint, TriangleTree } from './bvh';
import { NONE } from './connectivity';
import type { MeshTopology } from './contract';
import { topologyOf } from './topology';
import { weldExact } from './weld';

/**
 * Uses the angle-weighted normals of Baerentzen and Aanaes, which give the right sign for every
 * point around a closed surface, sharp edges and corners included. On open surfaces the side is
 * the one the normals point to.
 */
export class SurfaceSides {
  private readonly topology: MeshTopology;
  /** Angle-weighted normal per vertex */
  private readonly vertexNormals: Float32Array;

  constructor(tree: TriangleTree) {
    // Welding keeps the triangle numbers, so the tree's results stay valid
    this.topology = topologyOf(weldExact(tree.mesh));
    this.vertexNormals = angleWeightedNormals(this.topology.mesh.positions, this.topology.mesh.indices);
  }

  /** Whether the point lies behind the surface, that is inside a closed one */
  isBehind(nearest: NearestPoint, x: number, y: number, z: number): boolean {
    const dx = x - nearest.x;
    const dy = y - nearest.y;
    const dz = z - nearest.z;
    const alignment = this.alignment(nearest, dx, dy, dz);
    if (alignment !== 0) return alignment < 0;
    // A degenerate triangle has no side of its own; its corners know that of their other triangles
    const { indices } = this.topology.mesh;
    let sum = 0;
    for (let c = 3 * nearest.triangle; c < 3 * nearest.triangle + 3; c++) {
      const v = 3 * indices[c];
      sum += dx * this.vertexNormals[v] + dy * this.vertexNormals[v + 1] + dz * this.vertexNormals[v + 2];
    }
    return sum < 0;
  }

  /** Scalar product of a direction with the (unnormalized) normal of the surface at the nearest point */
  private alignment(nearest: NearestPoint, dx: number, dy: number, dz: number): number {
    const { indices } = this.topology.mesh;
    const first = 3 * nearest.triangle;
    if (nearest.feature === 0) return this.triangleAlignment(nearest.triangle, dx, dy, dz);
    if (nearest.feature <= 3) {
      const v = 3 * indices[first + nearest.feature - 1];
      return dx * this.vertexNormals[v] + dy * this.vertexNormals[v + 1] + dz * this.vertexNormals[v + 2];
    }
    const neighbor = this.topology.triangleNeighbors[first + nearest.feature - 4];
    const own = this.triangleAlignment(nearest.triangle, dx, dy, dz);
    return neighbor === NONE ? own : own + this.triangleAlignment(neighbor, dx, dy, dz);
  }

  private triangleAlignment(triangle: number, dx: number, dy: number, dz: number): number {
    const { positions, indices } = this.topology.mesh;
    const a = 3 * indices[3 * triangle];
    const b = 3 * indices[3 * triangle + 1];
    const c = 3 * indices[3 * triangle + 2];
    const ux = positions[b] - positions[a];
    const uy = positions[b + 1] - positions[a + 1];
    const uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a];
    const vy = positions[c + 1] - positions[a + 1];
    const vz = positions[c + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
    return length > 0 ? (nx * dx + ny * dy + nz * dz) / length : 0;
  }
}

/** Sum of the unit normals of the triangles around each vertex, weighted by their angles there; not normalized */
export function angleWeightedNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let c = 0; c < indices.length; c += 3) {
    const a = 3 * indices[c];
    const b = 3 * indices[c + 1];
    const d = 3 * indices[c + 2];
    const ux = positions[b] - positions[a];
    const uy = positions[b + 1] - positions[a + 1];
    const uz = positions[b + 2] - positions[a + 2];
    const vx = positions[d] - positions[a];
    const vy = positions[d + 1] - positions[a + 1];
    const vz = positions[d + 2] - positions[a + 2];
    const wx = vx - ux;
    const wy = vy - uy;
    const wz = vz - uz;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const doubled = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (!(doubled > 0)) continue;
    nx /= doubled;
    ny /= doubled;
    nz /= doubled;
    const atA = Math.atan2(doubled, ux * vx + uy * vy + uz * vz);
    const atB = Math.atan2(doubled, -(ux * wx + uy * wy + uz * wz));
    const atD = Math.PI - atA - atB;
    normals[a] += atA * nx;
    normals[a + 1] += atA * ny;
    normals[a + 2] += atA * nz;
    normals[b] += atB * nx;
    normals[b + 1] += atB * ny;
    normals[b + 2] += atB * nz;
    normals[d] += atD * nx;
    normals[d + 1] += atD * ny;
    normals[d + 2] += atD * nz;
  }
  return normals;
}
