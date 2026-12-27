import { clearLive } from '../engine/live';
import { setView, view, type Mode } from '../state/view';
import { toolInfo } from './catalog';
import { toolById } from './types';

export function chooseTool(id: string): void {
  const before = view().tool;
  // Choosing the active tool again puts it down.
  const next = id === before && id !== 'navigate' ? 'navigate' : id;
  if (next === before) return;
  toolById(before)?.deactivate?.();
  clearLive();
  setView({ tool: next, hint: null });
  toolById(next)?.activate?.();
}

/** After a setting that changes what the active tool does or tells. */
export const refreshTool = (): void => void toolById(view().tool)?.activate?.();

export function chooseMode(mode: Mode): void {
  if (view().mode === mode) return;
  const { tool } = view();
  if (!toolInfo(tool)?.modes.includes(mode)) chooseTool('navigate');
  setView({ mode });
}
