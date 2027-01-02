import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Vec3 } from '@/lib/api/types';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { openBench, scenePane } from '../state/edit.fixtures';
import { outlineDraft, placeShape, setDraft } from '../state/outline';
import { DEFAULTS, setOptions } from '../state/tool-options';
import { setView, view } from '../state/view';
import { recordingContext } from '../views/canvas.fixtures';
import './outline';
import { toolById } from './types';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

describe('a line drawn on the muscle', () => {
  const tool = toolById('muscle')!;
  const ARC: Vec3[] = [[-20, 0, 3], [-10, 10, 3], [0, 14, 3], [10, 10, 3], [20, 0, 3]];
  let pane: ReturnType<typeof scenePane>;
  const drag = (points: Vec3[]) => {
    expect(tool.down!(pane.at(points[0]))).toBeUndefined();
    for (const point of points.slice(1)) tool.move!(pane.at(point), 1, 1);
    tool.up!(pane.at(points.at(-1)!));
  };
  const highest = () => Math.max(...outlineDraft()!.line.map((p) => p[1]));

  beforeEach(async () => {
    await openBench({ muscle: box([60, 60, 6], 12) });
    setView({ mode: 'surgery', tool: 'muscle' });
    pane = scenePane([0, 0, 300], [0, 0, 0]);
    setOptions('muscle', DEFAULTS.muscle);
    setDraft(null);
  });

  it('is the base of a flap between its two ends', () => {
    tool.activate!();
    expect(view().hint).toContain('Everything above it is detached');
    drag(ARC);
    expect(outlineDraft()!.controls).toHaveLength(2);
    expect(highest()).toBeLessThan(1);
  });

  it('keeps its whole course when it is cut, and goes on with every click', () => {
    setOptions('muscle', { action: 'cut' });
    tool.activate!();
    expect(view().hint).toBe('Draw the line on the muscle, or click its points one by one. Enter cuts.');
    drag(ARC);
    expect(outlineDraft()!.controls.length).toBeGreaterThan(3);
    expect(highest()).toBeCloseTo(14, 0);
    // It is there: dragging turns the view now, and a click adds a point.
    expect(tool.down!(pane.at([0, -20, 3]))).toBe(false);
    tool.click!(pane.at([20, -15, 3]));
    expect(outlineDraft()!.controls.at(-1)![1]).toBeCloseTo(-15, 0);
    tool.key!({ key: 'Backspace' } as KeyboardEvent);
    expect(outlineDraft()!.controls.at(-1)![1]).toBeCloseTo(0, 0);
  });

  it('runs out over the edge only when it ends beside it', () => {
    setOptions('muscle', { action: 'cut' });
    drag([[-28, 5, 3], [0, 5, 3], [15, 5, 3]]);
    const { line } = outlineDraft()!;
    expect(line[0][0]).toBeLessThan(-30);
    expect(line[0][0]).toBeGreaterThan(-32);
    expect(line.at(-1)![0]).toBeCloseTo(15, 0);
  });
});

describe('a cross on the dura', () => {
  it('carries the length of its arms together', async () => {
    await openBench({ dura: icosphere(75, 24) });
    setOptions('dura', { ...DEFAULTS.dura, shape: 'cruciate', sizeMm: 40 });
    setView({ mode: 'surgery', tool: 'dura' });
    placeShape('dura', 'dura', [0, 0, 75], [0, 0, 1]);
    const { ctx, texts } = recordingContext();
    toolById('dura')!.drawScene!(ctx, scenePane([0, 0, 400], [0, 0, 0]).pane);
    expect(texts).toContain('8.0 cm');
  });
});
