import { describe, expect, it } from 'vitest';
import type { Matrix4Elements, StageObject } from '@/lib/api/types';
import { IDENTITY, translation } from '@/lib/vec';
import { keptLabel, onSameSurfaces } from './kept';

describe('the label of a distance that is kept', () => {
  it('has what limits the figure in brackets', () => {
    expect(keptLabel('Distance from A to B', { estimated: false, open: false })).toBe('Distance from A to B');
    expect(keptLabel('Distance from A to B', { estimated: false, open: true })).toBe('Distance from A to B (open surface)');
    expect(keptLabel('Distance from A to B', { estimated: false, open: false, fibers: { total: 20_000, inFile: 40_000 } })).toBe('Distance from A to B (20,000 of 40,000 fibers analyzed)');
    expect(keptLabel('Distance from A to B', { estimated: false, open: false, fibers: { total: 500, inFile: 500 } })).toBe('Distance from A to B');
    expect(keptLabel('Margin of A to B', { estimated: true, open: true })).toBe('Margin of A to B (estimated structure; open surface)');
  });

  it('never loses that behind long names: reports and exports show 200 characters', () => {
    const label = keptLabel(`Distance from ${'a'.repeat(120)} to ${'b'.repeat(120)}`, { estimated: true, open: true });
    expect(label).toHaveLength(200);
    expect(label).toMatch(/^Distance from a{120} to b+… \(estimated structure; open surface\)$/);
  });
});

/** The same cases as in test_followup_exports.py, where a report decides whether to mark a distance. */
describe('the surfaces that a distance was kept with', () => {
  const [aside, further] = [translation([25, 0, 0]), translation([25, 0, 0.001])];
  const holds = (now: Matrix4Elements[], then?: Matrix4Elements[], versions = now.map((_, i) => `v${i}`)): boolean =>
    onSameSurfaces({ mesh_version_ids: versions, mesh_transforms: then }, { objects: now.map((transform, i) => ({ version_id: `v${i}`, transform }) as StageObject) });

  it('are the same as long as the step shows these versions where they lay', () => {
    expect(holds([IDENTITY], [IDENTITY])).toBe(true);
    expect(holds([aside], [aside])).toBe(true);
    expect(holds([aside], [aside.map((value) => value + 1e-9)])).toBe(true);
    expect(holds([IDENTITY, aside], [IDENTITY, aside])).toBe(true);
    // A fiber tract has no surface
    expect(holds([aside], [], [])).toBe(true);
  });

  it('are others once one was changed or moved, or put back', () => {
    expect(holds([aside], [IDENTITY])).toBe(false);
    expect(holds([IDENTITY], [aside])).toBe(false);
    expect(holds([further], [aside])).toBe(false);
    expect(holds([IDENTITY, further], [IDENTITY, aside])).toBe(false);
    expect(holds([IDENTITY], [IDENTITY], ['v9'])).toBe(false);
  });

  it('are sure to be the same only where none is moved, if their places were not stored', () => {
    expect(holds([IDENTITY])).toBe(true);
    expect(holds([aside])).toBe(false);
    expect(holds([IDENTITY, aside])).toBe(false);
    expect(holds([aside], [aside, aside])).toBe(false);
  });
});
