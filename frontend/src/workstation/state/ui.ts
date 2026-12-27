/** Panels and dialogs of the workstation. */
import { create } from 'zustand';

type PanelKey = 'left' | 'right' | 'bottom';
export type DialogKey = 'export' | 'help' | 'conflict' | null;
interface UiState {
  panels: Record<PanelKey, boolean>;
  dialog: DialogKey;
  bottomTab: 'timeline' | 'plans' | 'viewpoints' | 'history' | 'comments';
  /** Each kind of surgical work starts a new step */
  autoSteps: boolean;
  toggle: (panel: PanelKey) => void;
  setAutoSteps: (on: boolean) => void;
}
const KEY = 'neuroptra.panels';
interface Stored { left: boolean; right: boolean; bottom: boolean; autoSteps: boolean }
const DEFAULTS: Stored = { left: true, right: true, bottom: true, autoSteps: true };
/** Only how the window is arranged; nothing about cases. */
const stored = (): Stored => {
  if (typeof window === 'undefined') return DEFAULTS;
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as object) };
  } catch {
    return DEFAULTS;
  }
};
function store(change: Partial<Stored>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...stored(), ...change }));
  } catch {
    // Private browsing: remembered for this visit only.
  }
}
export const useUi = create<UiState>((set, get) => {
  const { autoSteps, ...panels } = stored();
  return {
    panels,
    dialog: null,
    bottomTab: 'timeline',
    autoSteps,
    toggle(panel) {
      const next = { ...get().panels, [panel]: !get().panels[panel] };
      set({ panels: next });
      store(next);
    },
    setAutoSteps(on) {
      set({ autoSteps: on });
      store({ autoSteps: on });
    },
  };
});
