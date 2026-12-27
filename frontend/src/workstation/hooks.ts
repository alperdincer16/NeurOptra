'use client';
import { useSyncExternalStore } from 'react';
import { session, type ImageStore, type MaskStore, type MeshStore } from './session';

/** Re-renders when images, masks or surfaces were loaded or changed. */
export function useImages(): ImageStore {
  const { images } = session();
  useSyncExternalStore(images.subscribe, () => images.revision);
  return images;
}
export function useMasks(): MaskStore {
  const { masks } = session();
  useSyncExternalStore(masks.subscribe, () => masks.revision);
  return masks;
}
export function useMeshes(): MeshStore {
  const { meshes } = session();
  useSyncExternalStore(meshes.subscribe, () => meshes.revision);
  return meshes;
}
export function useGraphicsLost(): boolean {
  const current = session();
  return useSyncExternalStore(current.graphics.subscribe, () => current.graphicsLost);
}
