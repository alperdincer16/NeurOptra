/**
 * What tools show before their result is part of the plan: flaps being turned, a surface being
 * sculpted, bone disappearing under the drill. Cleared when the tool commits or is left.
 */
import type * as THREE from 'three';
import type { CameraState, StageObject } from '@/lib/api/types';
import { redrawScenes } from '../views/panes';
import type { Capsule, GpuMesh, LiveSurface } from './scene-renderer';

export interface LiveObject {
  mesh?: GpuMesh;
  matrix?: number[];
  surface?: LiveSurface;
  carve?: Capsule[];
  opacity?: number;
}

/** Deviation or thickness shown as colors on one surface version. */
export interface HeatMap { versionId: string; values: Float32Array; range: [number, number]; title: string }

export const live = {
  objects: new Map<string, LiveObject>(),
  solids: new Map<string, THREE.Object3D>(),
  glass: new Map<string, THREE.Object3D>(),
  heat: null as HeatMap | null,
  /** Replaces the active step while the timeline plays or a video is recorded */
  playback: null as { objects: StageObject[]; camera: CameraState | null; meshes: Map<string, GpuMesh> } | null,
};

export function setLive(meshId: string, object: LiveObject | null): void {
  if (object) live.objects.set(meshId, { ...live.objects.get(meshId), ...object });
  else live.objects.delete(meshId);
  redrawScenes();
}
export function setGhost(kind: 'solids' | 'glass', key: string, object: THREE.Object3D | null): void {
  const before = live[kind].get(key);
  if (before && before !== object) dispose(before);
  if (object) live[kind].set(key, object);
  else live[kind].delete(key);
  redrawScenes();
}
export function dispose(object: THREE.Object3D): void {
  object.traverse((child) => {
    const mesh = child as THREE.Mesh;
    mesh.geometry?.dispose();
    for (const material of Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : []) material.dispose();
  });
}
export function clearLive(): void {
  live.objects.clear();
  for (const map of [live.solids, live.glass]) {
    map.forEach(dispose);
    map.clear();
  }
  live.heat = null;
  live.playback = null;
}
