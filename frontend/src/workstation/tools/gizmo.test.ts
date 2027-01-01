/** The handles that move, turn and scale, seen from the front with two pixels for a millimeter. */
import { describe, expect, it } from 'vitest';
import type { Vec3 } from '@/lib/api/types';
import { GizmoDrag, type GizmoFrame, type GizmoView, type Handle } from './gizmo';

const frame: GizmoFrame = { pivot: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], names: [['right', 'left'], ['up', 'down'], ['near', 'far']], scalable: false };
const view = {
  axes: { right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1] },
  mmPerPixel: () => 0.5,
  project: (p: Vec3) => ({ x: p[0] * 2, y: -p[1] * 2, visible: true, depth: 0 }),
  rayAt: (x: number, y: number) => ({ origin: [x / 2, -y / 2, 100], direction: [0, 0, -1] }),
} as unknown as GizmoView;
/** Where a drag takes the middle of the structure, and what stands beside the pointer. */
function dragged(handle: Handle, to: { x: number; y: number }, snap = false) {
  const { matrix, text } = new GizmoDrag(frame, view, handle, { x: 0, y: 0 }).update(to, snap);
  return [matrix.slice(12, 15).map((mm) => Math.round(mm * 1000) / 1000 + 0), text];
}

describe('a structure that is moved by its handles', () => {
  const along = { kind: 'move', axis: 0 } as Handle;
  const free = { kind: 'free' } as Handle;

  it('follows the pointer', () => {
    expect(dragged(along, { x: 5, y: 9 })).toEqual([[2.5, 0, 0], '2.5 mm right']);
    expect(dragged(free, { x: 5, y: -12 })).toEqual([[2.5, 6, 0], '6.5 mm']);
  });

  it('goes in whole millimeters with Ctrl, also by the handle in the middle', () => {
    expect(dragged(along, { x: -5.2, y: 0 }, true)).toEqual([[-3, 0, 0], '3.0 mm left']);
    // 3.3 and 4.4 mm are 5.5 mm in all
    expect(dragged(free, { x: 6.4, y: -8.6 }, true)).toEqual([[2.985, 4.011, 0], '5.0 mm']);
    expect(dragged(free, { x: 0.4, y: 0.4 }, true)).toEqual([[0, 0, 0], '0.0 mm']);
    expect(dragged(free, { x: 0, y: 0 }, true)).toEqual([[0, 0, 0], '0.0 mm']);
  });
});
