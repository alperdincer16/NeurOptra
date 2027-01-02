import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Matrix4Elements, Mesh, SegmentationMethod, StageObject } from '@/lib/api/types';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { IDENTITY, translation } from '@/lib/vec';
import { openBench, resetBench, showAs } from './analysis.fixtures';
import { useCase } from './case';
import { beganWith, isEstimated, keptLabel, methodBehind, onSameSurfaces } from './kept';
import { currentStage, localVersions } from './plan';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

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

describe('how the voxels of a structure were found', () => {
  const version = (id: string, method: SegmentationMethod) => ({ id, triangle_count: 20, quality: { built_from: { method } } });
  /** The skull was estimated, corrected on the slices and built again. The plan began with the estimate. */
  const skull = (source_method: SegmentationMethod, more: Partial<Mesh> = {}) =>
    ({ origin: 'imaging', source_method, original_version: version('skull-v1', 'estimated'), current_version: version('skull-v3', source_method), left_behind_ids: [], reconstruction_ids: ['skull-v1', 'skull-v2', 'skull-v3'], ...more }) as unknown as Partial<Mesh>;
  const open = (meshes: Record<string, Partial<Mesh>>) => openBench(Object.fromEntries(Object.keys(meshes).map((id) => [id, icosphere(10, 1)])), { meshes });
  const shown = (id: string) => currentStage().objects.find((o) => o.mesh_id === id)!;
  beforeEach(resetBench);
  afterEach(() => localVersions.clear());

  it('is what is known of the version that is shown, not of the newest one', async () => {
    await open({ skull: skull('edited') });
    expect([shown('skull').version_id, methodBehind(useCase.getState().meshes[0]), isEstimated('skull', shown('skull'))]).toEqual(['skull-v3', 'edited', false]);
    showAs('skull', { version_id: 'skull-v1' });
    expect([beganWith(useCase.getState().meshes[0]), methodBehind(useCase.getState().meshes[0]), isEstimated('skull'), isEstimated('skull', shown('skull'))]).toEqual(['skull-v1', 'estimated', true, true]);
    // A version between the two of which nothing is told
    showAs('skull', { version_id: 'skull-v2' });
    expect(isEstimated('skull')).toBe(true);
  });

  it('holds for what a step has changed or made of it, and for a correction that is not stored yet', async () => {
    const flap = { origin: 'simulation', source_method: null, parent_mesh_id: 'skull', left_behind_ids: [], reconstruction_ids: [] } as Partial<Mesh>;
    await open({ skull: skull('edited'), flap });
    expect(isEstimated('flap', shown('flap'))).toBe(false);
    localVersions.set('local-1', { mesh_id: 'skull', kind: 'edited', label: 'Smoothed', parent: 'skull-v3' } as never);
    showAs('skull', { version_id: 'local-1' });
    expect(isEstimated('skull')).toBe(false);
    localVersions.set('local-1', { mesh_id: 'skull', kind: 'edited', label: 'Smoothed', parent: 'skull-v1' } as never);
    expect([isEstimated('skull'), isEstimated('flap', shown('flap'))]).toEqual([true, true]);
  });

  it('is unknown for an imported model and for what is not in the case', async () => {
    await open({ plate: { origin: 'imported', source_method: null } });
    expect(methodBehind(useCase.getState().meshes[0], shown('plate'))).toBeNull();
    expect([isEstimated('plate'), isEstimated('nobody')]).toEqual([false, false]);
  });
});
