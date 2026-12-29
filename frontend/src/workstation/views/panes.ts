/** The panes on screen, so that shared changes can redraw them. */
import type { ScenePane } from './scene-pane';
import type { SlicePane } from './slice-pane';

export const slicePanes = new Set<SlicePane>();
export const scenePanes = new Set<ScenePane>();

export const redrawSlices = (): void => slicePanes.forEach((pane) => pane.invalidate());
export const redrawScenes = (): void => scenePanes.forEach((pane) => pane.invalidate());
export const redrawOverlays = (): void => {
  slicePanes.forEach((pane) => pane.invalidateOverlay());
  scenePanes.forEach((pane) => pane.invalidateOverlay());
};
export const redrawAll = (): void => {
  redrawSlices();
  redrawScenes();
};
/** The 3D pane showing the active step. */
export const mainScene = (): ScenePane | null => [...scenePanes].find((pane) => pane.source === null) ?? null;
/** The 3D pane to look around in: that one, or the step to compare with while it is alone on the screen. They share one camera. */
export const shownScene = (): ScenePane | null => mainScene() ?? [...scenePanes][0] ?? null;
