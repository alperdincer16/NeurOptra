/**
 * Two choices of the view reach further than a pane: the light on the surfaces in 3D and the unit
 * that volumes are written in. They are remembered with the rest of the view; this module hands
 * them to the shaders and to the formatting, and has everything drawn again that shows them.
 */
import { setVolumeUnit } from '@/lib/format';
import { setLight } from '../engine/shading';
import { redrawOverlays, redrawScenes } from '../views/panes';
import { useUi } from './ui';
import { useView, view, type ViewState } from './view';

function apply(state: ViewState, before?: ViewState): void {
  if (state.light !== before?.light) {
    setLight(state.light);
    redrawScenes();
  }
  if (state.volumeUnit !== before?.volumeUnit) {
    setVolumeUnit(state.volumeUnit);
    redrawOverlays();
    // The panels write volumes through formatMeasure and do not watch the unit. A new object for
    // the arrangement of the desk draws all of them once more; the arrangement itself is the same.
    if (before) useUi.setState((ui) => ({ panels: { ...ui.panels } }));
  }
}

// From the first moment on, also for a view that is restored before any panel exists.
apply(view());
useView.subscribe(apply);
