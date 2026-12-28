import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatMeasure, formatVolume } from '@/lib/format';
import { LIGHT } from '../engine/shading';
import { scenePanes, slicePanes } from '../views/panes';
import type { ScenePane } from '../views/scene-pane';
import type { SlicePane } from '../views/slice-pane';
import './appearance';
import { useUi } from './ui';
import { resetView, restoreView, savedView, setView, view } from './view';

const pane = () => ({ invalidate: vi.fn(), invalidateOverlay: vi.fn() });

afterEach(() => {
  resetView();
  scenePanes.clear();
  slicePanes.clear();
});

describe('the unit of volumes', () => {
  it('is mL unless cm³ is chosen, and the number is the same either way', () => {
    expect(view().volumeUnit).toBe('mL');
    expect([formatMeasure(26.04, 'mL'), formatMeasure(3.456, 'mL'), formatVolume(19_800), formatVolume(null)]).toEqual(['26.0 mL', '3.46 mL', '19.8 mL', 'open surface']);
    setView({ volumeUnit: 'cm³' });
    expect([formatMeasure(26.04, 'mL'), formatMeasure(3.456, 'mL'), formatVolume(19_800), formatVolume(null)]).toEqual(['26.0 cm³', '3.46 cm³', '19.8 cm³', 'open surface']);
    // Nothing else is written differently.
    expect([formatMeasure(12.34, 'mm'), formatMeasure(4.2, 'cm²'), formatMeasure(40, 'HU'), formatMeasure(Number.NaN, 'mL')]).toEqual(['12.3 mm', '4.20 cm²', '40 HU', '–']);
    setView({ volumeUnit: 'mL' });
    expect(formatMeasure(26.04, 'mL')).toBe('26.0 mL');
  });

  it('is remembered with the view and goes back to mL when the case is closed', () => {
    setView({ volumeUnit: 'cm³' });
    const saved = JSON.parse(JSON.stringify(savedView())) as unknown;
    expect(saved).toMatchObject({ volumeUnit: 'cm³' });
    resetView();
    expect(formatMeasure(5, 'mL')).toBe('5.00 mL');
    restoreView(saved);
    expect(view().volumeUnit).toBe('cm³');
    expect(formatMeasure(5, 'mL')).toBe('5.00 cm³');
  });

  it('has the labels in the panes and every panel drawn again when it changes', () => {
    const [scene, slice] = [pane(), pane()];
    scenePanes.add(scene as unknown as ScenePane);
    slicePanes.add(slice as unknown as SlicePane);
    const desk = useUi.getState().panels;
    setView({ cursor: [1, 2, 3] });
    expect(useUi.getState().panels).toBe(desk);
    setView({ volumeUnit: 'cm³' });
    expect(scene.invalidateOverlay).toHaveBeenCalledTimes(1);
    expect(slice.invalidateOverlay).toHaveBeenCalledTimes(1);
    // A new object makes the desk render again; what it says about the panels is unchanged.
    expect(useUi.getState().panels).not.toBe(desk);
    expect(useUi.getState().panels).toEqual(desk);
  });

  it('stays mL for a remembered unit that does not exist', () => {
    restoreView({ volumeUnit: 'gallons' });
    expect(formatMeasure(5, 'mL')).toBe('5.00 mL');
  });
});

describe('the light chosen for the 3D scene', () => {
  it('reaches the shaders and has the scenes drawn again', () => {
    const scene = pane();
    scenePanes.add(scene as unknown as ScenePane);
    expect(view().light).toEqual({ brightness: 1, from: 'camera' });
    expect(LIGHT.value).toEqual([0, 0]);
    setView({ light: { brightness: 1.25, from: 'above' } });
    expect(LIGHT.value).toEqual([0.25, 1]);
    expect(scene.invalidate).toHaveBeenCalledTimes(1);
    // Other changes of the view leave the light alone.
    setView({ labels: false });
    expect(scene.invalidate).toHaveBeenCalledTimes(1);
  });

  it('is remembered with the view, and a broken entry is the usual light', () => {
    setView({ light: { brightness: 0.75, from: 'above' } });
    const saved = JSON.parse(JSON.stringify(savedView())) as unknown;
    expect(saved).toMatchObject({ light: { brightness: 0.75, from: 'above' } });
    resetView();
    expect(LIGHT.value).toEqual([0, 0]);
    restoreView(saved);
    expect(LIGHT.value).toEqual([-0.25, 1]);
    restoreView({ light: null });
    expect(LIGHT.value).toEqual([0, 0]);
    restoreView({ light: { brightness: 'dazzling', from: 'below' } });
    expect(LIGHT.value).toEqual([0, 0]);
  });
});
