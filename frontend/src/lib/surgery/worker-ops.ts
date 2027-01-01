/**
 * Functions that run next to the geometry engine, in the same worker: preparation of surfaces
 * for drawing, mask editing and surgical geometry.
 * `geometry.worker.ts` exposes them beside GeometryApi.
 */
import type { MeshData } from '@/lib/geometry/mesh';
import * as masks from '@/lib/masks/ops';
import { prepareMesh as prepare, type PreparedMesh } from '@/workstation/engine/mesh-prep';
import { carver } from './carver';
import { retractTissue } from './corridor';
import { visibleArea, workingAngles } from './exposure';
import { detachAbove, openLayer } from './open';
import { removeTools } from './removal';
import { debulk } from './resect';
import { screwFit } from './screw';
import { sightPrism } from './sight';

export type MaskOperation =
  | { kind: 'dilate' | 'erode'; mm: number }
  | { kind: 'smooth'; sigmaMm: number }
  | { kind: 'largest'; count: number }
  | { kind: 'remove-small'; minVoxels: number }
  | { kind: 'component-at'; index: number; remove?: boolean }
  | { kind: 'fill-holes'; axis: masks.Axis | null }
  | { kind: 'interpolate'; axis: masks.Axis }
  /** `grid`: the voxels of `other` when they are not those of the mask, and the matrix that leads to them from there */
  | { kind: masks.MaskBoolean; other: Uint8Array; grid?: { dims: [number, number, number]; fromTarget: number[] } };

export const surgeryOps = {
  async prepareMesh(mesh: MeshData): Promise<PreparedMesh> {
    return prepare(mesh);
  },

  /** Null when the operation has nothing to do. */
  async editMask(mask: Uint8Array, dims: [number, number, number], spacing: [number, number, number], operation: MaskOperation): Promise<Uint8Array | null> {
    switch (operation.kind) {
      case 'dilate': return masks.dilate(mask, dims, spacing, operation.mm);
      case 'erode': return masks.erode(mask, dims, spacing, operation.mm);
      case 'smooth': return masks.smooth(mask, dims, spacing, operation.sigmaMm);
      case 'largest': return masks.keepLargest(mask, dims, operation.count);
      case 'remove-small': return masks.removeSmall(mask, dims, operation.minVoxels);
      case 'component-at': return masks.componentAt(mask, dims, operation.index, operation.remove);
      case 'fill-holes': return masks.fillHoles(mask, dims, operation.axis);
      case 'interpolate': return masks.interpolateSlices(mask, dims, spacing, operation.axis)?.mask ?? null;
      default: return masks.combine(mask, operation.grid ? masks.onGrid(operation.other, operation.grid.dims, operation.grid.fromTarget, dims) : operation.other, operation.kind);
    }
  },
  async inspectMask(mask: Uint8Array, dims: [number, number, number]): Promise<ReturnType<typeof masks.inspect>> {
    return masks.inspect(mask, dims);
  },

  ...carver,
  openLayer,
  detachAbove,
  retractTissue,
  removeTools,
  debulk,
  sightPrism,
  async visibleArea(...args: Parameters<typeof visibleArea>): Promise<ReturnType<typeof visibleArea>> {
    return visibleArea(...args);
  },
  async screwFit(...args: Parameters<typeof screwFit>): Promise<ReturnType<typeof screwFit>> {
    return screwFit(...args);
  },
  async workingAngles(...args: Parameters<typeof workingAngles>): Promise<ReturnType<typeof workingAngles>> {
    return workingAngles(...args);
  },
};
export type SurgeryApi = typeof surgeryOps;
