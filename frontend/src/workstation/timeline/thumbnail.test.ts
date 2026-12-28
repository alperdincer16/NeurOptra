import { beforeEach, describe, expect, it } from 'vitest';
import type { CameraState } from '@/lib/api/types';
import { createStage } from '../state/plan-data';
import { resetView, setView, view } from '../state/view';
import { lookOf } from './thumbnail';

describe('the small picture of a step', () => {
  beforeEach(resetView);
  const step = createStage('Anatomy', 'initial', null);
  const camera: CameraState = { position: [0, -300, 0], target: [0, 0, 0], up: [0, 0, 1], fov: 30, orthographic: false, orthoHeight: 200 };
  /** Whether it is drawn again after this change */
  const drawnAgain = (change: () => void, next = step, from: CameraState | null = camera): boolean => {
    const before = lookOf(step, camera, view().light);
    change();
    return lookOf(next, from, view().light).some((part, i) => part !== before[i]);
  };

  it('is drawn again in another light', () => {
    expect(drawnAgain(() => setView({ light: { ...view().light, brightness: 1.4 } }))).toBe(true);
    expect(drawnAgain(() => setView({ light: { ...view().light, from: 'above' } }))).toBe(true);
  });

  it('is drawn again when the step looks different, and not for anything else', () => {
    expect(drawnAgain(() => undefined, { ...step, objects: [] })).toBe(true);
    expect(drawnAgain(() => undefined, step, { ...camera, fov: 20 })).toBe(true);
    expect(drawnAgain(() => setView({ cursor: [1, 2, 3], tool: 'measure' }), { ...step, notes: 'Checked' })).toBe(false);
  });
});
