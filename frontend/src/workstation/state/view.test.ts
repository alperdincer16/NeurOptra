import { beforeEach, describe, expect, it } from 'vitest';
import type { Series } from '@/lib/api/types';
import { frameOf, isOtherActive, noteWindow, releaseWindow, resetView, restoreView, savedView, setFrame, setView, setWindow, toggleSingle, useView, view, windowOf, type LayoutKey } from './view';

beforeEach(resetView);

describe('one pane alone', () => {
  it.each<LayoutKey>(['quad', 'main3d', 'slices', 'images', 'stages'])('goes back to the arrangement %s that it was enlarged from', (layout) => {
    setView({ layout });
    toggleSingle('coronal');
    expect(view()).toMatchObject({ layout: 'single', focused: 'coronal' });
    toggleSingle('axial');
    expect(view().layout).toBe(layout);
  });

  it('goes back to four panes when it was opened as one pane', () => {
    setView({ layout: 'single', focused: '3d' });
    toggleSingle('3d');
    expect(view().layout).toBe('quad');
  });

  const reload = (change: object = {}) => {
    const saved = JSON.parse(JSON.stringify(savedView()));
    resetView();
    restoreView({ ...saved, ...change });
  };
  it('goes back to the arrangement before also after the case was opened again', () => {
    // Steps and plans set the arrangement without `setView`.
    useView.setState({ layout: 'stages' });
    toggleSingle('3d', true);
    reload();
    expect(view()).toMatchObject({ layout: 'single', focused: '3d', focusedOther: true });
    toggleSingle('3d');
    expect(view().layout).toBe('stages');

    setView({ layout: 'slices' });
    toggleSingle('coronal');
    for (const several of ['single', 'unknown', 3, null, undefined]) {
      reload({ several });
      toggleSingle('coronal');
      expect(view().layout).toBe('quad');
      setView({ layout: 'slices' });
      toggleSingle('coronal');
    }
  });

  it('is the other one of a comparison only as long as there are two', () => {
    setView({ layout: 'images', activePane: 'axial', activeOther: true });
    expect(isOtherActive()).toBe(true);
    toggleSingle('axial', isOtherActive());
    expect(view()).toMatchObject({ layout: 'single', focused: 'axial', focusedOther: true });
    toggleSingle('axial');
    expect([view().layout, isOtherActive()]).toEqual(['images', true]);
    setView({ layout: 'quad' });
    expect(isOtherActive()).toBe(false);
    toggleSingle('axial', isOtherActive());
    expect(view().focusedOther).toBe(false);
  });
});

describe('a series with several volumes', () => {
  const dwi = { id: 'dwi', frames: 2, sequence: 'DWI', metadata: { b_values: [0, 1000] }, window: { center: 600, width: 1200 } } as unknown as Series;
  const bold = { id: 'bold', frames: 20, sequence: 'FMRI', metadata: { frame_spacing_s: 2 }, window: { center: 500, width: 1000 } } as unknown as Series;
  const weighted = Float32Array.from({ length: 10_000 }, (_, i) => (i % 2 ? 200 : 1));

  it('keeps the volume that was chosen for it, whichever image is shown meanwhile', () => {
    expect([frameOf(dwi), frameOf(bold)]).toEqual([1, 0]);
    setFrame(dwi, 0);
    setFrame(bold, 7);
    setView({ seriesId: 'other' });
    expect([frameOf(dwi), frameOf(bold)]).toEqual([0, 7]);
    const saved = JSON.parse(JSON.stringify(savedView()));
    resetView();
    restoreView(saved);
    expect([frameOf(dwi), frameOf(bold)]).toEqual([0, 7]);
  });

  it('never leaves its volumes', () => {
    setFrame(bold, 25);
    expect(frameOf(bold)).toBe(19);
    setFrame(bold, -3);
    expect(frameOf(bold)).toBe(0);
    restoreView({ frames: { bold: 'x', dwi: 9 } });
    expect([frameOf(dwi), frameOf(bold)]).toEqual([1, 0]);
  });

  it('is shown in the window of each volume until somebody sets one', () => {
    noteWindow(dwi, 1, weighted);
    expect(windowOf(dwi)).toEqual({ center: 299.5, width: 597 });
    setFrame(dwi, 0);
    expect(windowOf(dwi)).toEqual(dwi.window);
    setFrame(dwi, 1);
    setWindow('dwi', { center: 300, width: 100 });
    expect(windowOf(dwi)).toEqual({ center: 300, width: 100 });
    releaseWindow('dwi');
    expect(windowOf(dwi)).toEqual({ center: 299.5, width: 597 });
  });
});
