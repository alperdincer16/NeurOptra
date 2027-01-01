'use client';
/** Keyboard control. The help dialog lists exactly these entries. */
import { useEffect } from 'react';
import { STANDARD_VIEWS, setProjection, type StandardView } from './engine/camera';
import { currentStage, changeStage, planData } from './state/plan';
import { redoStep, undoStep } from './state/history';
import { useUi } from './state/ui';
import { frameOf, isOtherActive, setFrame, setView, toggleSingle, view, type SliceKind } from './state/view';
import { toolsFor } from './tools/catalog';
import { chooseMode, chooseTool } from './tools/choose';
import { toolById } from './tools/types';
import { saveAll, toggleFullscreen } from './panels/top-bar';
import { shownScene, slicePanes } from './views/panes';
import { compareSeries } from './views/slice-pane';
import { isPlaying, player } from './timeline/player';
import { removeTrajectory, setObject, setVisible, toggleIsolate } from './state/objects';
import { findSeries, useCase } from './state/case';

export interface Shortcut { keys: string; label: string; group: string; match: (e: KeyboardEvent) => boolean; run: () => void }
const key = (k: string, options: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) => (e: KeyboardEvent) =>
  e.key.toLowerCase() === k.toLowerCase() && (e.ctrlKey || e.metaKey) === (options.ctrl ?? false) && e.altKey === (options.alt ?? false) && (options.shift === undefined || e.shiftKey === options.shift);

/** The pane that the keys for slices and volumes act on. Of two in the same plane, it is the one with the series that is looked at. */
const activeSlice = () => {
  const { activePane, layout, comparePlane, seriesId } = view();
  const kind: SliceKind = layout === 'images' ? comparePlane : activePane !== '3d' ? activePane : 'axial';
  const series = isOtherActive() ? compareSeries() : findSeries(seriesId);
  const panes = [...slicePanes].filter((p) => p.kind === kind);
  return panes.find((p) => p.series === series) ?? panes[0] ?? [...slicePanes][0] ?? null;
};
export function stepStage(by: number): void {
  const data = planData();
  const at = data.stages.findIndex((s) => s.id === data.active_stage_id) + by;
  if (at >= 0 && at < data.stages.length) player.show(data.stages[at].id);
}

export const SHORTCUTS: Shortcut[] = [
  { keys: 'Ctrl+Z', label: 'Undo', group: 'General', match: key('z', { ctrl: true, shift: false }), run: undoStep },
  { keys: 'Ctrl+Shift+Z', label: 'Redo', group: 'General', match: (e) => key('z', { ctrl: true, shift: true })(e) || key('y', { ctrl: true })(e), run: redoStep },
  { keys: 'Ctrl+S', label: 'Save now', group: 'General', match: key('s', { ctrl: true }), run: () => void saveAll() },
  { keys: '?', label: 'Help and shortcuts', group: 'General', match: (e) => e.key === '?', run: () => useUi.setState({ dialog: 'help' }) },
  ...(['review', 'segment', 'edit', 'surgery'] as const).map((mode, i) => ({ keys: `Alt+${i + 1}`, label: `${{ review: 'Review', segment: 'Segment', edit: 'Edit model', surgery: 'Surgery' }[mode]} mode`, group: 'General', match: (e: KeyboardEvent) => e.altKey && e.code === `Digit${i + 1}`, run: () => chooseMode(mode) })),

  { keys: 'Z', label: 'Enlarge the active pane, or show all panes again', group: 'Layout', match: key('z', { shift: false }), run: () => toggleSingle(view().activePane, isOtherActive()) },
  { keys: 'Shift+Z', label: 'Only the views, or all controls again', group: 'Layout', match: key('z', { shift: true }), run: () => useUi.setState((s) => ({ panesOnly: !s.panesOnly })) },
  { keys: '[', label: 'Anatomy panel', group: 'Layout', match: key('['), run: () => useUi.getState().toggle('left') },
  { keys: ']', label: 'Properties panel', group: 'Layout', match: key(']'), run: () => useUi.getState().toggle('right') },
  { keys: '\\', label: 'Timeline', group: 'Layout', match: key('\\'), run: () => useUi.getState().toggle('bottom') },
  { keys: 'Shift+F', label: 'Full screen', group: 'Layout', match: key('f', { shift: true }), run: toggleFullscreen },

  ...(Object.keys(STANDARD_VIEWS) as StandardView[]).map((name) => ({ keys: STANDARD_VIEWS[name].shortcut, label: `${STANDARD_VIEWS[name].label} view`, group: '3D view', match: key(STANDARD_VIEWS[name].shortcut), run: () => shownScene()?.lookFrom(name) })),
  { keys: 'F', label: 'Show everything', group: '3D view', match: key('f', { shift: false }), run: () => shownScene()?.frame() },
  { keys: 'P', label: 'Parallel or perspective projection', group: '3D view', match: key('p'), run: () => {
    const pane = shownScene();
    if (pane) pane.move(setProjection(pane.camera(), !pane.camera().orthographic));
  } },
  { keys: 'L', label: 'Labels on or off', group: '3D view', match: key('l', { shift: false }), run: () => setView({ labels: !view().labels }) },
  { keys: 'Shift+L', label: 'Names of all structures in view, or only of the selected one', group: '3D view', match: key('l', { shift: true }), run: () => setView({ labels: true, names: view().labels && view().names === 'all' ? 'selected' : 'all' }) },

  { keys: '↑ ↓', label: 'Next or previous slice in the active pane', group: 'Slices', match: (e) => ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key) && !e.ctrlKey && !e.altKey, run: () => undefined },
  { keys: 'Shift+↑ ↓', label: 'Next or previous volume, for a series with several', group: 'Slices', match: () => false, run: () => undefined },
  { keys: 'O', label: 'Mask overlays on or off', group: 'Slices', match: key('o'), run: () => setView({ masks: { ...view().masks, visible: !view().masks.visible } }) },
  { keys: 'U', label: 'Surface outlines: off, selected, all', group: 'Slices', match: key('u'), run: () => setView({ contours: ({ off: 'selected', selected: 'all', all: 'off' } as const)[view().contours] }) },
  { keys: '.', label: 'Crosshair on or off', group: 'Slices', match: key('.'), run: () => setView({ crosshair: !view().crosshair }) },

  { keys: 'Q', label: 'Isolate the selected structure', group: 'Structures', match: key('q'), run: () => view().selectedMesh && toggleIsolate(view().selectedMesh!) },
  { keys: 'Y', label: 'Hide or show the selected structure', group: 'Structures', match: key('y'), run: () => {
    const { selectedMesh } = view();
    const object = currentStage().objects.find((o) => o.mesh_id === selectedMesh);
    if (object) setVisible([object.mesh_id], !object.visible);
  } },
  { keys: 'J', label: 'Selected structure: solid or transparent', group: 'Structures', match: key('j'), run: () => {
    const object = currentStage().objects.find((o) => o.mesh_id === view().selectedMesh);
    if (object) setObject(object.mesh_id, { opacity: object.opacity > 0.9 ? 0.3 : 1 }, 'Change opacity');
  } },
  { keys: 'Delete', label: 'Delete the selected trajectory or measurement', group: 'Structures', match: key('Delete'), run: () => {
    const { selectedTrajectory, selectedMeasurement } = view();
    if (useCase.getState().readOnly || (!selectedTrajectory && !selectedMeasurement)) return;
    // The margins that were kept from a path go with it, also one that is selected.
    if (selectedTrajectory) removeTrajectory(selectedTrajectory);
    const { selectedMeasurement: left } = view();
    if (left) changeStage('Delete measurement', (s) => ({ ...s, measurements: s.measurements.filter((m) => m.id !== left) }));
    setView({ selectedTrajectory: null, selectedMeasurement: null });
  } },

  { keys: '← →', label: 'Previous or next step', group: 'Timeline', match: (e) => (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !e.ctrlKey && !e.altKey, run: () => undefined },
  { keys: 'Space', label: 'Play or pause', group: 'Timeline', match: key(' '), run: () => player.toggle() },
];

/** Listens while the workstation is open. Typing in a field never triggers a tool. */
export function useShortcuts(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.defaultPrevented || target?.closest('input:not([type=range]):not([type=checkbox]), textarea, select, [contenteditable], [role=dialog], [role=menu], [role=listbox]')) return;
      const { tool, mode } = view();
      // What the tool works on is not on the screen while the steps play.
      const playing = isPlaying();
      if (!playing && toolById(tool)?.key?.(event)) return event.preventDefault();
      if (event.key === 'Escape') {
        if (playing) player.stop();
        else if (tool !== 'navigate') chooseTool('navigate');
        else if (useUi.getState().panesOnly) useUi.setState({ panesOnly: false });
        else setView({ isolated: null, selectedTrajectory: null, selectedMeasurement: null });
        return;
      }
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(event.key) && !event.ctrlKey && !event.altKey && !target?.closest('[role=slider], [role=tablist], input')) {
        event.preventDefault();
        const series = event.shiftKey && !event.key.startsWith('Page') ? activeSlice()?.series : null;
        if (series && series.frames > 1) return setFrame(series, frameOf(series) + (event.key === 'ArrowUp' ? 1 : -1));
        return activeSlice()?.scroll((event.key === 'ArrowUp' || event.key === 'PageUp' ? 1 : -1) * (event.key.startsWith('Page') ? 5 : 1));
      }
      if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !event.ctrlKey && !event.altKey && !target?.closest('[role=slider], [role=tablist], [role=radiogroup], [role=group], input')) {
        event.preventDefault();
        return stepStage(event.key === 'ArrowRight' ? 1 : -1);
      }
      // A focused button reacts to the space bar itself.
      if (event.key === ' ' && target?.closest('button, a, input, [role=slider], [role=separator], [tabindex]')) return;
      const shortcut = SHORTCUTS.find((s) => s.match(event) && !s.keys.includes('↑') && !s.keys.includes('←'));
      if (shortcut) {
        event.preventDefault();
        return shortcut.run();
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const chosen = toolsFor(mode).find((t) => t.shortcut?.toLowerCase() === event.key.toLowerCase());
      if (chosen && !(useCase.getState().readOnly && chosen.edits && chosen.group !== 'measure')) {
        event.preventDefault();
        chooseTool(chosen.id);
      }
    };
    // After a mouse click the keys belong to the workspace again, not to the button. Keyboard users keep their focus.
    const onClick = (event: MouseEvent) => {
      const button = (event.target as HTMLElement | null)?.closest<HTMLElement>('button');
      if (event.detail > 0 && button && !button.closest('[role=dialog]') && !button.getAttribute('aria-haspopup')) button.blur();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('click', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('click', onClick);
    };
  }, []);
}
