/** Undo and redo act on what the user is working on: masks while segmenting, the plan otherwise. */
import { create } from 'zustand';
import { pending } from './operations';
import { redo, undo, usePlan } from './plan';
import { useView, view } from './view';

/** Mask edits keep their own history; the mask editor fills this in. */
export const useMaskHistory = create<{ undo: string | null; redo: string | null }>(() => ({ undo: null, redo: null }));
export const maskHistory = { undo: (): void => undefined, redo: (): void => undefined };

const onMasks = () => view().mode === 'segment';
export function undoStep(): void {
  if (onMasks()) return maskHistory.undo();
  // Strokes that are not stored yet are the latest thing the user did.
  if (pending.current) pending.current.drop();
  else undo();
}
export function redoStep(): void {
  if (onMasks()) maskHistory.redo();
  else redo();
}
export function useUndo(): { undo: string | null; redo: string | null } {
  const masks = useView((s) => s.mode === 'segment');
  const mask = useMaskHistory();
  const undoLabel = usePlan((s) => s.past.at(-1)?.label ?? null);
  const redoLabel = usePlan((s) => s.future[0]?.label ?? null);
  return masks ? mask : { undo: undoLabel, redo: redoLabel };
}
