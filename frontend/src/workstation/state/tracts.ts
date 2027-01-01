/** Imported fiber tracts: loading and drawing. Their distances are computed in lib/geometry/analysis.ts. */
import * as THREE from 'three';
import { create } from 'zustand';
import { api } from '@/lib/api/client';
import type { Tractogram, Vec3 } from '@/lib/api/types';
import { flatMaterial } from '../engine/scene-renderer';
import { redrawAll } from '../views/panes';

/**
 * The fibers of a tract as they are in memory. A file with more fibers than the server sends at
 * once arrives thinned evenly: `Tractogram.streamline_count` is the number in the file.
 */
export interface Streamlines {
  /** First point of each streamline; one more entry than there are streamlines */
  offsets: Uint32Array;
  points: Float32Array;
}
export interface TractView {
  visible: boolean;
  /** Colored by the direction of the fibers */
  directional: boolean;
  /** Also seen through solid structures */
  xray: boolean;
}
export const DEFAULT_TRACT_VIEW: TractView = { visible: true, directional: false, xray: false };

interface TractState { loaded: Record<string, Streamlines>; errors: Record<string, string>; views: Record<string, TractView> }
export const useTracts = create<TractState>(() => ({ loaded: {}, errors: {}, views: {} }));
const without = (errors: Record<string, string>, tract: string) => Object.fromEntries(Object.entries(errors).filter(([id]) => id !== tract));
const pending = new Map<string, Promise<Streamlines>>();
const objects = new Map<string, { key: string; object: THREE.LineSegments }>();

export function decodeStreamlines(buffer: ArrayBuffer): Streamlines {
  const view = new DataView(buffer);
  if (buffer.byteLength < 16 || String.fromCharCode(...new Uint8Array(buffer, 0, 4)) !== 'NPST' || view.getUint32(4, true) !== 1) throw new Error('The tract data cannot be read.');
  const count = view.getUint32(8, true);
  const total = view.getUint32(12, true);
  if (buffer.byteLength !== 16 + (count + 1) * 4 + total * 12) throw new Error('The tract data is incomplete.');
  return { offsets: new Uint32Array(buffer, 16, count + 1), points: new Float32Array(buffer, 16 + (count + 1) * 4, total * 3) };
}

/**
 * The fibers of a tract, loaded when they are not in memory: for drawing, and for the analyses,
 * which must not skip a tract because no 3D view has asked for it yet. A loading that failed is
 * tried again by the next call.
 */
export function tractLines(tract: Pick<Tractogram, 'id'>): Promise<Streamlines> {
  const loaded = useTracts.getState().loaded[tract.id];
  if (loaded) return Promise.resolve(loaded);
  let loading = pending.get(tract.id);
  if (!loading) {
    // A new attempt: the list shows that it is being loaded, not the old error.
    if (useTracts.getState().errors[tract.id]) useTracts.setState((s) => ({ errors: without(s.errors, tract.id) }));
    loading = api.tractograms.geometry(tract.id).then(decodeStreamlines).then(
      (lines) => {
        if (pending.get(tract.id) !== loading) return lines; // the case was closed meanwhile
        useTracts.setState((s) => ({ loaded: { ...s.loaded, [tract.id]: lines } }));
        redrawAll();
        return lines;
      },
      (error: unknown) => {
        if (pending.get(tract.id) === loading) useTracts.setState((s) => ({ errors: { ...s.errors, [tract.id]: error instanceof Error ? error.message : 'The tract could not be loaded.' } }));
        throw error;
      },
    ).finally(() => pending.get(tract.id) === loading && pending.delete(tract.id));
    pending.set(tract.id, loading);
  }
  return loading;
}

export function loadTract(tract: Tractogram): void {
  // The error is shown where the tract is listed.
  tractLines(tract).catch(() => undefined);
}

export const tractView = (id: string): TractView => useTracts.getState().views[id] ?? DEFAULT_TRACT_VIEW;
export function setTractView(id: string, patch: Partial<TractView>): void {
  useTracts.setState((s) => ({ views: { ...s.views, [id]: { ...tractView(id), ...patch } } }));
  redrawAll();
}

/** The usual coding of fiber direction: red left-right, green front-back, blue up-down. */
const directionColor = (d: Vec3): Vec3 => {
  const length = Math.hypot(...d) || 1;
  return [Math.abs(d[0]) / length, Math.abs(d[1]) / length, Math.abs(d[2]) / length];
};

export function tractObject(tract: Tractogram): THREE.Object3D | null {
  const lines = useTracts.getState().loaded[tract.id];
  if (!lines) {
    // This runs with every picture that is drawn. After an error, the button in the list tries again.
    if (!useTracts.getState().errors[tract.id]) loadTract(tract);
    return null;
  }
  const { directional, xray } = tractView(tract.id);
  const key = `${directional}|${xray}|${tract.color}`;
  const cached = objects.get(tract.id);
  if (cached?.key === key) return cached.object;
  const { offsets, points } = lines;
  let object = cached?.object;
  if (!object) {
    const index = new Uint32Array((points.length / 3 - (offsets.length - 1)) * 2);
    const colors = new Float32Array(points.length);
    let at = 0;
    for (let s = 0; s + 1 < offsets.length; s++) {
      for (let p = offsets[s]; p < offsets[s + 1]; p++) {
        const next = Math.min(p + 1, offsets[s + 1] - 1);
        const before = Math.max(p - 1, offsets[s]);
        colors.set(directionColor([0, 1, 2].map((c) => points[next * 3 + c] - points[before * 3 + c]) as Vec3), p * 3);
        if (p + 1 < offsets[s + 1]) {
          index[at++] = p;
          index[at++] = p + 1;
        }
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(points, 3));
    geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
    geometry.setIndex(new THREE.BufferAttribute(index.subarray(0, at), 1));
    object = new THREE.LineSegments(geometry);
    object.frustumCulled = false;
  } else (object.material as THREE.Material).dispose();
  object.material = flatMaterial(tract.color, { opacity: xray ? 0.5 : 1, vertexColors: directional });
  objects.set(tract.id, { key, object });
  return object;
}

/** Points where fibers pass within `reach` mm of a plane; at most `limit` of them. */
export function tractPoints(id: string, normal: Vec3, offset: number, reach: number, limit = 6000): number[] {
  const lines = useTracts.getState().loaded[id];
  const out: number[] = [];
  if (!lines) return out;
  const { points } = lines;
  for (let i = 0; i < points.length; i += 3) {
    const d = points[i] * normal[0] + points[i + 1] * normal[1] + points[i + 2] * normal[2] - offset;
    if (d > -reach && d < reach) out.push(i);
  }
  if (out.length <= limit) return out;
  const step = out.length / limit;
  return Array.from({ length: limit }, (_, i) => out[Math.floor(i * step)]);
}

export function resetTracts(): void {
  objects.forEach(({ object }) => {
    object.geometry.dispose();
    (object.material as THREE.Material).dispose();
  });
  objects.clear();
  pending.clear();
  useTracts.setState({ loaded: {}, errors: {}, views: {} }, true);
}
