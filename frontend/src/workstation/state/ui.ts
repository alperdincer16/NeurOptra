/** Panels and dialogs of the workstation. */
import { useSyncExternalStore } from 'react';
import { create } from 'zustand';

export type PanelKey = 'left' | 'right' | 'bottom';
export type DialogKey = 'export' | 'help' | 'conflict' | null;
interface UiState {
  panels: Record<PanelKey, boolean>;
  /** Bars and panels are put away for now, so that only the views and the line at the bottom are left */
  panesOnly: boolean;
  dialog: DialogKey;
  bottomTab: 'timeline' | 'plans' | 'viewpoints' | 'history' | 'comments';
  /** Each kind of surgical work starts a new step */
  autoSteps: boolean;
  /** Opens or closes a panel. While only the views are shown, the controls come back with that panel open. */
  toggle: (panel: PanelKey) => void;
  show: (panel: PanelKey) => void;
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

/** On a tablet or in a small window the panels at the sides lie over the views and not beside them, which would leave little of them. */
const small = typeof window === 'undefined' ? null : (window.matchMedia?.('(max-width: 1099px)') ?? null);
const isSmall = (): boolean => !!small?.matches;
export const useSmallWindow = (): boolean => useSyncExternalStore(
  (changed) => {
    small?.addEventListener('change', changed);
    return () => small?.removeEventListener('change', changed);
  },
  isSmall,
  () => false,
);
/** A small window starts with the views alone; a large one as it was left. */
const firstPanels = (): UiState['panels'] => {
  const { left, right, bottom } = stored();
  return isSmall() ? { left: false, right: false, bottom: false } : { left, right, bottom };
};

/** Where the focus went last in a panel, or in something that was opened from it, like a dialog */
let entered: { panel: PanelKey; at: Element } | null = null;
export const enterPanel = (panel: PanelKey, at: Element): void => void (entered = { panel, at });
/** The panel that somebody is typing in, or that an open dialog belongs to */
const panelInUse = (): PanelKey | null =>
  entered && (document.activeElement === entered.at || entered.at.closest('[role=dialog]')?.isConnected) ? entered.panel : null;

export const useUi = create<UiState>((set, get) => {
  small?.addEventListener('change', () => {
    const { panels } = get();
    const used = panelInUse();
    set({ panels: { ...firstPanels(), ...(used && panels[used] ? { [used]: true } : {}) } });
  });
  const put = (panel: PanelKey, open: boolean): void => {
    const { panels } = get();
    // A small window shows one side at a time, and what is open there is not remembered: that is for large windows.
    const others = isSmall() && open && panel !== 'bottom' ? { left: false, right: false } : {};
    if (!isSmall()) store({ [panel]: open });
    set({ panels: { ...panels, ...others, [panel]: open }, panesOnly: false });
  };
  return {
    panels: firstPanels(),
    panesOnly: false,
    dialog: null,
    bottomTab: 'timeline',
    autoSteps: stored().autoSteps,
    toggle: (panel) => put(panel, get().panesOnly || !get().panels[panel]),
    show: (panel) => put(panel, true),
    setAutoSteps(on) {
      set({ autoSteps: on });
      store({ autoSteps: on });
    },
  };
});
/** The workstation is left. The next case opens with all its controls, and in a small window with the views alone. */
export function resetUi(): void {
  entered = null;
  useUi.setState(({ panels }) => ({ dialog: null, panesOnly: false, panels: isSmall() ? firstPanels() : panels }));
}
