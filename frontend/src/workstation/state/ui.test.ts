import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A window of a given width; `resize` tells the module that the width has crossed the limit. */
function browser(width: number) {
  const kept = new Map<string, string>();
  const listeners = new Set<() => void>();
  let now = width;
  const query = { get matches() { return now <= 1099; }, addEventListener: (_: string, run: () => void) => listeners.add(run), removeEventListener: (_: string, run: () => void) => listeners.delete(run) };
  vi.stubGlobal('window', { matchMedia: () => query });
  vi.stubGlobal('localStorage', { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) });
  return { kept, resize(to: number) { now = to; listeners.forEach((run) => run()); } };
}
const load = async () => (await import('./ui')).useUi;
const NONE = { left: false, right: false, bottom: false };

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe('panels of the workstation', () => {
  it('starts with all panels in a large window and remembers which ones were closed', async () => {
    browser(1600);
    let ui = await load();
    expect(ui.getState().panels).toEqual({ left: true, right: true, bottom: true });
    ui.getState().toggle('right');
    vi.resetModules();
    ui = await load();
    expect(ui.getState().panels).toEqual({ left: true, right: false, bottom: true });
  });

  it('starts with the views alone on a tablet and shows one side at a time', async () => {
    browser(1024);
    const ui = await load();
    expect(ui.getState().panels).toEqual(NONE);
    ui.getState().toggle('left');
    expect(ui.getState().panels).toMatchObject({ left: true, right: false });
    ui.getState().toggle('right');
    expect(ui.getState().panels).toMatchObject({ left: false, right: true });
  });

  it('does not take what was open on a tablet for the choice in a large window', async () => {
    const { kept, resize } = browser(1600);
    const ui = await load();
    ui.getState().toggle('right');
    const choice = [...kept];
    resize(1024);
    expect(ui.getState().panels).toEqual(NONE);
    ui.getState().toggle('right');
    ui.getState().toggle('bottom');
    ui.getState().toggle('bottom');
    ui.getState().toggle('left');
    expect([...kept]).toEqual(choice);
    resize(1600);
    expect(ui.getState().panels).toEqual({ left: true, right: false, bottom: true });
  });

  it('leaves the panel open in which somebody types, or that a dialog belongs to, when the window crosses the limit', async () => {
    const { kept, resize } = browser(1180);
    const { enterPanel, useUi: ui } = await import('./ui');
    const field = { closest: () => null } as unknown as Element;
    const page = { activeElement: field as unknown };
    vi.stubGlobal('document', page);
    enterPanel('right', field);
    resize(820);
    expect(ui.getState().panels).toEqual({ ...NONE, right: true });
    resize(1180);
    expect(ui.getState().panels).toEqual({ left: true, right: true, bottom: true });
    // The focus is somewhere else now.
    page.activeElement = {};
    resize(820);
    expect(ui.getState().panels).toEqual(NONE);

    const dialog = { isConnected: true };
    ui.getState().show('left');
    enterPanel('left', { closest: () => dialog } as unknown as Element);
    ui.getState().toggle('bottom');
    resize(1180);
    resize(820);
    expect(ui.getState().panels).toEqual({ ...NONE, left: true });
    // Once it is closed, nothing is held any more, nor is a panel opened that was closed.
    dialog.isConnected = false;
    resize(1180);
    ui.getState().toggle('left');
    dialog.isConnected = true;
    resize(820);
    expect(ui.getState().panels).toEqual(NONE);
    expect(JSON.parse(kept.get('neuroptra.panels')!)).toEqual({ left: false, right: true, bottom: true, autoSteps: true });
  });

  it('brings the controls back with the panel that is asked for while only the views are shown', async () => {
    const { kept } = browser(1600);
    let ui = await load();
    for (const [panel, open] of [['right', true], ['right', false], ['bottom', false]] as const) {
      ui.setState({ panels: { left: true, right: true, bottom: true, [panel]: open }, panesOnly: true });
      ui.getState().toggle(panel);
      expect(ui.getState()).toMatchObject({ panesOnly: false, panels: { left: true, right: true, bottom: true } });
      // From then on the key closes it again.
      ui.getState().toggle(panel);
      expect(ui.getState().panels[panel]).toBe(false);
    }
    expect(JSON.parse(kept.get('neuroptra.panels')!)).toMatchObject({ left: true, right: false, bottom: false });

    vi.resetModules();
    browser(820);
    ui = await load();
    ui.getState().toggle('left');
    ui.setState({ panesOnly: true });
    ui.getState().show('right');
    expect(ui.getState()).toMatchObject({ panesOnly: false, panels: { ...NONE, right: true } });
  });

  it('shows the next case with its controls, and in a small window with the views alone', async () => {
    const { resize } = browser(820);
    const { resetUi, useUi: ui } = await import('./ui');
    ui.getState().toggle('right');
    ui.setState({ panesOnly: true, dialog: 'conflict' });
    resetUi();
    expect(ui.getState()).toMatchObject({ panesOnly: false, dialog: null, panels: NONE });
    resize(1600);
    ui.getState().toggle('right');
    ui.setState({ panesOnly: true });
    resetUi();
    expect(ui.getState()).toMatchObject({ panesOnly: false, panels: { left: true, right: false, bottom: true } });
  });

  it('keeps the setting for new steps apart from the panels', async () => {
    browser(1600);
    let ui = await load();
    ui.getState().setAutoSteps(false);
    ui.getState().toggle('left');
    vi.resetModules();
    ui = await load();
    expect(ui.getState()).toMatchObject({ autoSteps: false, panels: { left: false, right: true, bottom: true } });
  });
});
