import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetCase } from '../state/case';
import { resetPlan } from '../state/plan';
import { resetView } from '../state/view';
import { ScenePane } from './scene-pane';

const presented = vi.hoisted(() => [] as { target: unknown; size: number[] }[]);
const stores = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('../session', async (original) => ({ ...(await original<typeof import('../session')>()), session: () => stores.current, hasSession: () => true }));

/** A canvas that knows who drew on it */
function canvas() {
  const scales: number[][] = [];
  const made = { width: 0, height: 0, scales, getContext: () => context };
  const context = { canvas: made, setTransform: (...values: number[]) => scales.push(values) };
  return made;
}
type Drawn = { moving: boolean; picture(ratio: number): ReturnType<typeof canvas> };
/** A pane of 500 x 400 pixels that turns while the picture is made */
function turning(render: (this: Drawn) => void = () => undefined): Drawn {
  const page = canvas();
  return Object.assign(Object.create(ScenePane.prototype) as object, { width: 500, height: 400, source: null, moving: true, slow: 1, lastFrame: 0, imageContext: page.getContext(), render, drawOverlay: vi.fn() }) as unknown as Drawn;
}

beforeEach(() => {
  resetCase();
  resetPlan();
  resetView();
  presented.length = 0;
  vi.stubGlobal('document', { createElement: canvas });
  stores.current = { gpu: { software: true, present: (target: { canvas: unknown }, ...size: number[]) => presented.push({ target: target.canvas, size }) } };
});

describe('a picture of a pane for a file', () => {
  it('is drawn in the size that was asked for, on a canvas of its own', () => {
    const pane = turning();
    const picture = pane.picture(3);
    expect([picture.width, picture.height]).toEqual([1500, 1200]);
    // Not in the lower quality of a pane that moves
    expect(presented).toEqual([{ target: picture, size: [1500, 1200, 1500, 1200] }]);
    // Lines and text grow with it.
    expect(picture.scales).toEqual([[3, 0, 0, 3, 0, 0]]);
  });

  it('leaves a pane that moves as it is, also when it fails', () => {
    const pane = turning();
    pane.picture(2);
    expect(pane.moving).toBe(true);
    const failing = turning(() => {
      throw new Error('The graphics card has no memory left.');
    });
    expect(() => failing.picture(2)).toThrow('no memory left');
    expect(failing.moving).toBe(true);
  });
});
