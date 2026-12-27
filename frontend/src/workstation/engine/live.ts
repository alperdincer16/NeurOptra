/**
 * What tools show before their result is part of the plan: flaps being turned, a surface being
 * sculpted, bone disappearing under the drill. Cleared when the tool commits or is left.
 */
import type * as THREE from 'three';
import type { CameraState, StageObject, Vec3 } from '@/lib/api/types';
import { redrawScenes } from '../views/panes';
import type { Capsule, GpuMesh, LiveSurface } from './scene-renderer';

export interface LiveObject {
  mesh?: GpuMesh;
  matrix?: number[];
  surface?: LiveSurface;
  carve?: Capsule[];
  opacity?: number;
  /** Part that a drill is working on, shown instead of the stored surface inside the box */
  block?: { mesh: GpuMesh; min: Vec3; max: Vec3 };
}

/** Deviation or thickness shown as colors on one surface version. */
export interface HeatMap { versionId: string; values: Float32Array; /** Full color from here on, and pale colors below */ range: [number, number]; title: string }

export const live = {
  objects: new Map<string, LiveObject>(),
  solids: new Map<string, THREE.Object3D>(),
  glass: new Map<string, THREE.Object3D>(),
  heat: null as HeatMap | null,
  /** Highlighted elements of the structure being edited; managed by state/edit.ts, survives `clearLive` */
  selection: null as THREE.Object3D | null,
  /** Structures shown translucent for the moment */
  faded: new Set<string>(),
  /** Structures the active tool works on, shown solid */
  raised: new Set<string>(),
  /** Replaces the active step while the timeline plays or a video is recorded */
  playback: null as { objects: StageObject[]; camera: CameraState | null; meshes: Map<string, GpuMesh> } | null,
};

/** Structures got their final ids. */
export function renameLive(map: ReadonlyMap<string, string>): void {
  const name = (id: string) => map.get(id) ?? id;
  live.objects = new Map([...live.objects].map(([id, object]) => [name(id), object]));
  live.faded = new Set([...live.faded].map(name));
  live.raised = new Set([...live.raised].map(name));
}
/** While a tool aims at a layer, that layer is solid and those above it are translucent. */
export function aimAt(targets: string[], above: string[]): void {
  live.raised = new Set(targets);
  live.faded = new Set(above);
  redrawScenes();
}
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
