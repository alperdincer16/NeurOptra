/** Panels and dialogs of the workstation. */
import { create } from 'zustand';

type PanelKey = 'left' | 'right' | 'bottom';
export type DialogKey = 'export' | 'help' | 'conflict' | 'share-video' | null;
interface UiState {
  panels: Record<PanelKey, boolean>;
  dialog: DialogKey;
  bottomTab: 'timeline' | 'history' | 'versions' | 'viewpoints' | 'plans';
  toggle: (panel: PanelKey) => void;
}
const KEY = 'neuroptra.panels';
const stored = (): Record<PanelKey, boolean> => {
  const all = { left: true, right: true, bottom: true };
  try {
    return { ...all, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as object) };
  } catch {
    return all;
  }
};
export const useUi = create<UiState>((set, get) => ({
  panels: typeof window === 'undefined' ? { left: true, right: true, bottom: true } : stored(),
  dialog: null,
  bottomTab: 'timeline',
  toggle(panel) {
    const panels = { ...get().panels, [panel]: !get().panels[panel] };
    set({ panels });
    try {
      localStorage.setItem(KEY, JSON.stringify(panels));
    } catch {
      // Private browsing: remembered for this visit only.
    }
  },
}));
