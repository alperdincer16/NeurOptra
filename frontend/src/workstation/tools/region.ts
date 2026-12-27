/** Moving part of a surface: the selected vertices follow fully, those around them less and less. */
import * as THREE from 'three';
import type { Matrix4Elements } from '@/lib/api/types';
import type { Selection } from '@/lib/geometry/contract';
import type { MeshData } from '@/lib/geometry/mesh';
import { normalizeAt } from '@/lib/geometry/normals';
import { topologyOf } from '@/lib/geometry/topology';
import { live } from '../engine/live';
import { boundingSphere, LiveSurface } from '../engine/scene-renderer';
import { elementsObject } from '../state/edit';

/** Share of the movement each vertex takes part in: 1 in the selection, falling to 0 at `falloffMm` along the surface. */
export function regionWeights(data: MeshData, vertices: Uint32Array, falloffMm: number): Float32Array {
  const { positions } = data;
  const weight = new Float32Array(positions.length / 3);
  for (const v of vertices) weight[v] = 1;
  if (falloffMm <= 0) return weight;
  // Shortest way along the edges, from the selection outwards.
  const { vertexNeighborOffsets: offsets, vertexNeighbors: neighbors } = topologyOf(data);
  const reached = new Float32Array(weight.length).fill(Infinity);
  for (const v of vertices) reached[v] = 0;
  let front = [...vertices];
  while (front.length) {
    const next = new Set<number>();
    for (const v of front) {
      for (let i = offsets[v]; i < offsets[v + 1]; i++) {
        const n = neighbors[i];
        const d = reached[v] + Math.hypot(positions[v * 3] - positions[n * 3], positions[v * 3 + 1] - positions[n * 3 + 1], positions[v * 3 + 2] - positions[n * 3 + 2]);
        if (d >= reached[n] - 1e-6 || d >= falloffMm) continue;
        reached[n] = d;
        next.add(n);
      }
    }
    front = [...next];
  }
  for (let v = 0; v < weight.length; v++) {
    if (reached[v] >= falloffMm) continue;
    const t = 1 - reached[v] / falloffMm;
    weight[v] = t * t * (3 - 2 * t);
  }
  return weight;
}

/** Writes the moved positions into `out`; `matrix` is in the coordinates of the mesh. */
function moveInto(out: Float32Array, positions: Float32Array, weight: Float32Array, moved: Uint32Array, m: Matrix4Elements): void {
  for (const v of moved) {
    const [x, y, z] = [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
    const w = weight[v];
    out[v * 3] = x + (m[0] * x + m[4] * y + m[8] * z + m[12] - x) * w;
    out[v * 3 + 1] = y + (m[1] * x + m[5] * y + m[9] * z + m[13] - y) * w;
    out[v * 3 + 2] = z + (m[2] * x + m[6] * y + m[10] * z + m[14] - z) * w;
  }
}
const touchedBy = (weight: Float32Array): Uint32Array => {
  const list: number[] = [];
  weight.forEach((w, v) => w > 0 && list.push(v));
  return Uint32Array.from(list);
};

export function transformRegion(data: MeshData, vertices: Uint32Array, matrix: Matrix4Elements, falloffMm: number): MeshData {
  const weight = regionWeights(data, vertices, falloffMm);
  const positions = data.positions.slice();
  moveInto(positions, data.positions, weight, touchedBy(weight), matrix);
  return { positions, indices: data.indices };
}

/** The same movement shown while it is being dragged, with its shading and the highlight of the selection. */
export class RegionPreview {
  readonly surface: LiveSurface;
  private readonly weight: Float32Array;
  private readonly moved: Uint32Array;
  /** Vertices whose shading changes: the moved ones and their neighbors */
  private readonly shaded: Uint32Array;
  private readonly positions: Float32Array;
  private readonly normal = new Float32Array(3);
  private highlight: THREE.Object3D | null = null;

  constructor(private readonly data: MeshData, vertices: Uint32Array, falloffMm: number, private readonly shading: Int16Array, private readonly transform: Matrix4Elements, selection: Selection | null) {
    this.weight = regionWeights(data, vertices, falloffMm);
    this.moved = touchedBy(this.weight);
    const { vertexNeighborOffsets: offsets, vertexNeighbors: neighbors } = topologyOf(data);
    const around = new Set(this.moved);
    for (const v of this.moved) for (let i = offsets[v]; i < offsets[v + 1]; i++) around.add(neighbors[i]);
    this.shaded = Uint32Array.from(around);
    this.positions = data.positions.slice();
    this.surface = new LiveSurface(data.indices, this.positions, shading, boundingSphere(this.positions));
    if (selection) this.highlight = elementsObject({ positions: this.positions, indices: data.indices }, transform, selection);
  }

  update(matrix: Matrix4Elements): void {
    moveInto(this.positions, this.data.positions, this.weight, this.moved, matrix);
    this.shade();
    this.surface.sphere = boundingSphere(this.positions);
    this.surface.changed();
    if (!this.highlight) return;
    ((this.highlight as THREE.Mesh).geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    live.selection = this.highlight;
  }

  private shade(): void {
    const { positions: p, normal, shading } = this;
    const { indices } = this.data;
    const { vertexTriangleOffsets: offsets, vertexTriangles: triangles } = topologyOf(this.data);
    for (const v of this.shaded) {
      normal.fill(0);
      for (let i = offsets[v]; i < offsets[v + 1]; i++) {
        const [a, b, c] = [0, 1, 2].map((k) => indices[triangles[i] * 3 + k] * 3);
        const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
        const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
        normal[0] += uy * vz - uz * vy;
        normal[1] += uz * vx - ux * vz;
        normal[2] += ux * vy - uy * vx;
      }
      normalizeAt(normal, 0);
      for (let c = 0; c < 3; c++) shading[v * 4 + c] = normal[c] * 32767;
    }
  }

  dispose(): void {
    this.surface.dispose();
    (this.highlight as THREE.Mesh | null)?.geometry.dispose();
  }
}
