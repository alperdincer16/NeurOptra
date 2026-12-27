'use client';
/** Keyboard control. The help dialog lists exactly these entries. */
import { useEffect } from 'react';
import { STANDARD_VIEWS, setProjection, type StandardView } from './engine/camera';
import { currentStage, changeStage, planData } from './state/plan';
import { redoStep, undoStep } from './state/history';
import { useUi } from './state/ui';
import { setView, view, type SliceKind } from './state/view';
import { TOOLS } from './tools/catalog';
import { chooseMode, chooseTool } from './tools/choose';
import { toolById } from './tools/types';
import { saveAll, toggleFullscreen } from './panels/top-bar';
import { mainScene, slicePanes } from './views/panes';
import { player } from './timeline/player';
import { setObject, setVisible, toggleIsolate } from './state/objects';
import { useCase } from './state/case';

export interface Shortcut { keys: string; label: string; group: string; match: (e: KeyboardEvent) => boolean; run: () => void }
const key = (k: string, options: { ctrl?: boolean; shift?: boolean; alt?: boolean } = {}) => (e: KeyboardEvent) =>
  e.key.toLowerCase() === k.toLowerCase() && (e.ctrlKey || e.metaKey) === (options.ctrl ?? false) && e.altKey === (options.alt ?? false) && (options.shift === undefined || e.shiftKey === options.shift);

const activeSlice = () => {
  const { activePane, layout, comparePlane } = view();
  const kind: SliceKind = activePane !== '3d' ? activePane : layout === 'images' ? comparePlane : 'axial';
  return [...slicePanes].find((p) => p.kind === kind) ?? null;
};
export function stepStage(by: number): void {
  const data = planData();
  const at = data.stages.findIndex((s) => s.id === data.active_stage_id) + by;
  if (at >= 0 && at < data.stages.length) player.show(data.stages[at].id);
}
let beforeSingle: 'quad' | 'main3d' | 'slices' = 'quad';

export const SHORTCUTS: Shortcut[] = [
  { keys: 'Ctrl+Z', label: 'Undo', group: 'General', match: key('z', { ctrl: true, shift: false }), run: undoStep },
  { keys: 'Ctrl+Shift+Z', label: 'Redo', group: 'General', match: (e) => key('z', { ctrl: true, shift: true })(e) || key('y', { ctrl: true })(e), run: redoStep },
  { keys: 'Ctrl+S', label: 'Save now', group: 'General', match: key('s', { ctrl: true }), run: () => void saveAll() },
  { keys: '?', label: 'Help and shortcuts', group: 'General', match: (e) => e.key === '?', run: () => useUi.setState({ dialog: 'help' }) },
  ...(['review', 'segment', 'edit', 'surgery'] as const).map((mode, i) => ({ keys: `Alt+${i + 1}`, label: `${{ review: 'Review', segment: 'Segment', edit: 'Edit model', surgery: 'Surgery' }[mode]} mode`, group: 'General', match: (e: KeyboardEvent) => e.altKey && e.code === `Digit${i + 1}`, run: () => chooseMode(mode) })),

  { keys: 'Z', label: 'Enlarge the active pane, or show all panes again', group: 'Layout', match: key('z'), run: () => {
    const { layout, activePane } = view();
    if (layout === 'single') setView({ layout: beforeSingle });
    else {
      if (layout === 'quad' || layout === 'main3d' || layout === 'slices') beforeSingle = layout;
      setView({ layout: 'single', focused: activePane });
    }
  } },
  { keys: '[', label: 'Anatomy panel', group: 'Layout', match: key('['), run: () => useUi.getState().toggle('left') },
  { keys: ']', label: 'Properties panel', group: 'Layout', match: key(']'), run: () => useUi.getState().toggle('right') },
  { keys: '\\', label: 'Timeline', group: 'Layout', match: key('\\'), run: () => useUi.getState().toggle('bottom') },
  { keys: 'Shift+F', label: 'Full screen', group: 'Layout', match: key('f', { shift: true }), run: toggleFullscreen },

  ...(Object.keys(STANDARD_VIEWS) as StandardView[]).map((name) => ({ keys: STANDARD_VIEWS[name].shortcut, label: `${STANDARD_VIEWS[name].label} view`, group: '3D view', match: key(STANDARD_VIEWS[name].shortcut), run: () => mainScene()?.lookFrom(name) })),
  { keys: 'F', label: 'Show everything', group: '3D view', match: key('f', { shift: false }), run: () => mainScene()?.frame() },
  { keys: 'P', label: 'Parallel or perspective projection', group: '3D view', match: key('p'), run: () => {
    const pane = mainScene();
    if (pane) pane.move(setProjection(pane.camera(), !pane.camera().orthographic));
  } },
  { keys: 'L', label: 'Labels on or off', group: '3D view', match: key('l'), run: () => setView({ labels: !view().labels }) },

  { keys: '↑ ↓', label: 'Next or previous slice in the active pane', group: 'Slices', match: (e) => ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key) && !e.ctrlKey && !e.altKey, run: () => undefined },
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
    changeStage('Delete', (s) => ({ ...s, trajectories: s.trajectories.filter((t) => t.id !== selectedTrajectory), measurements: s.measurements.filter((m) => m.id !== selectedMeasurement) }));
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
      if (toolById(tool)?.key?.(event)) return event.preventDefault();
      if (event.key === 'Escape') {
        if (tool !== 'navigate') chooseTool('navigate');
        else setView({ isolated: null, selectedTrajectory: null, selectedMeasurement: null });
        return;
      }
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(event.key) && !event.ctrlKey && !event.altKey && !target?.closest('[role=slider], [role=tablist], input')) {
        event.preventDefault();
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
      const spinal = useCase.getState().case?.region?.startsWith('spine') ?? false;
      const chosen = TOOLS.find((t) => t.shortcut?.toLowerCase() === event.key.toLowerCase() && t.modes.includes(mode) && (!t.region || (t.region === 'spinal') === spinal));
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
