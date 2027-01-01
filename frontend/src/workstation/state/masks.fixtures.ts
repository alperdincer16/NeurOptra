/**
 * Test support for mask editing: a session with the real mask store on a graphics card that does
 * nothing, generated images, and pointers on slice panes that place their plane as the real pane does.
 * Tests replace `session()` of `../session` by `fake.session`.
 */
import type { Segmentation, Series, Vec3 } from '@/lib/api/types';
import * as ops from '@/lib/masks/ops';
import type { MaskOperation } from '@/lib/surgery/worker-ops';
import { along, dot, sub, transformPoint } from '@/lib/vec';
import type { Gpu } from '../engine/gpu';
import { gridOf } from '../engine/volume';
import { MaskStore } from '../session';
import type { SlicePointer } from '../tools/types';
import type { SlicePane } from '../views/slice-pane';
import { sliceAxes, view, type SliceKind } from './view';

/** Accepts every call of the mask volume and keeps nothing. */
export function fakeGpu(): Gpu {
  const nothing = () => undefined;
  return {
    gl: new Proxy({}, { get: () => nothing }),
    renderer: { initTexture: nothing, state: { bindTexture: nothing, unbindTexture: nothing }, properties: { get: () => ({ __webglTexture: {} }) } },
  } as unknown as Gpu;
}

export interface FakeSession {
  masks: MaskStore;
  images: { peek: (seriesId: string | null, frame?: number) => unknown; load: (series: Series, frame?: number) => Promise<unknown>; state: () => null };
  geometry: { editMask: (mask: Uint8Array, dims: Vec3, spacing: Vec3, operation: MaskOperation) => Promise<Uint8Array | null> };
  signal: AbortSignal;
}
/** What `session()` returns in a test. `images` holds no image until a test says otherwise; mask operations run here, not in a worker. */
export function fakeSession(): FakeSession {
  const { signal } = new AbortController();
  const session: FakeSession = {
    masks: new MaskStore(fakeGpu(), signal),
    images: { peek: () => null, load: () => new Promise(() => undefined), state: () => null },
    geometry: {
      async editMask(mask, dims, spacing, operation) {
        if (operation.kind === 'smooth') return ops.smooth(mask, dims, spacing, operation.sigmaMm);
        if (operation.kind === 'erode') return ops.erode(mask, dims, spacing, operation.mm);
        if (operation.kind === 'component-at') return ops.componentAt(mask, dims, operation.index, operation.remove);
        if (operation.kind === 'interpolate') return ops.interpolateSlices(mask, dims, spacing, operation.axis)?.mask ?? null;
        if (operation.kind === 'union' || operation.kind === 'subtract' || operation.kind === 'intersect') return ops.combine(mask, operation.grid ? ops.onGrid(operation.other, operation.grid.dims, operation.grid.fromTarget, dims) : operation.other, operation.kind);
        throw new Error(`The test session does not know the operation ${operation.kind}.`);
      },
    },
    signal,
  };
  return session;
}

/** The middle of an image. It lies between two voxels where their number is even. */
export const middleOf = (series: Series): Vec3 => transformPoint(gridOf(series).worldFromVoxel, series.dims.map((n) => (n - 1) / 2) as Vec3);

/** A series whose voxel axes are the columns of `directions` (unit vectors), with one corner voxel at `origin`. */
export function makeSeries(dims: Vec3, spacing: Vec3, more: { id?: string; directions?: [Vec3, Vec3, Vec3]; origin?: Vec3; frames?: number } = {}): Series {
  const [x, y, z] = more.directions ?? [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const origin = more.origin ?? [0, 0, 0];
  const affine = [0, 1, 2].map((row) => [x[row] * spacing[0], y[row] * spacing[1], z[row] * spacing[2], origin[row]]);
  return {
    id: more.id ?? 'series', case_id: 'case', sequence: 'T1', description: 'T1', metadata: {}, warnings: [], dims, spacing, frames: more.frames ?? 1,
    affine: [...affine, [0, 0, 0, 1]], to_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
    dtype: 'int16', unit: '', intensity: { min: 0, max: 1000, p01: 0, p50: 500, p99: 1000 }, window: { center: 500, width: 1000 },
  } as unknown as Series;
}

export function makeSegmentation(id: string, series: Series, more: Partial<Segmentation> = {}): Segmentation {
  return {
    id, case_id: 'case', series_id: series.id, name: id, structure: 'tumor', color: '#e0552d', method: 'manual', review_status: 'unreviewed', version: 1,
    voxel_count: 0, volume_ml: 0, algorithm: null, confidence: null, limitations: [], quality: null, edited_fraction: null, reviewed_by: null, reviewed_at: null,
    mesh_id: null, mesh_outdated: false, created_at: '', updated_at: '', ...more,
  };
}

const panes = new Map<string, SlicePane>();
/** The pane of one kind that shows a series: its plane goes through the crosshair, as in SlicePane.plane(). */
export function slicePane(kind: SliceKind, series: Series): SlicePane {
  const key = `${kind}:${series.id}:${series.dims.join()}:${series.affine.join()}`;
  let pane = panes.get(key);
  if (!pane) {
    const plane = () => {
      const axes = sliceAxes(kind, view());
      const middle = middleOf(series);
      return { ...axes, center: along(middle, axes.normal, dot(sub(view().cursor, middle), axes.normal)), mmPerPixel: 0.5 };
    };
    // Pixels from the middle of the pane, y downward.
    const toPane = (world: Vec3) => {
      const { center, right, up, normal, mmPerPixel } = plane();
      const offset = sub(world, center);
      return { x: dot(offset, right) / mmPerPixel, y: -dot(offset, up) / mmPerPixel, depth: dot(offset, normal) };
    };
    pane = { kind, series, plane, toPane } as unknown as SlicePane;
    panes.set(key, pane);
  }
  return pane;
}
/** A pointer on a slice pane, `right` and `up` millimetres from the middle of the image. */
export function slicePointer(kind: SliceKind, series: Series, right: number, up: number, more: Partial<SlicePointer> = {}): SlicePointer {
  const pane = slicePane(kind, series);
  const { center, right: r, up: u, mmPerPixel } = pane.plane()!;
  return { on: 'slice', pane, world: along(along(center, r, right), u, up), x: right / mmPerPixel, y: -up / mmPerPixel, button: 0, buttons: 1, shift: false, alt: false, ctrl: false, clicks: 1, touch: false, ...more };
}
