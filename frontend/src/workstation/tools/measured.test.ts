import { describe, expect, it } from 'vitest';
import type { Mesh } from '@/lib/api/types';
import { measuredOn } from './measured';

const mesh = (id: string, name: string, current = `${id}-v1`): Mesh => ({ id, name, current_version: { id: current }, original_version: { id: `${id}-v1` } }) as unknown as Mesh;
const MESHES = [mesh('brain', 'Brain'), mesh('skull', 'Skull'), mesh('tumor', 'Tumor', 'tumor-v2')];
/** What the step shows of each structure. */
const step = (versions: Record<string, string>) => (meshId: string) => versions[meshId];

describe('what a measurement was taken on', () => {
  it('names every structure and is unchanged while the step shows all of them as measured', () => {
    const shown = step({ brain: 'brain-v1', skull: 'skull-opened', tumor: 'tumor-v2' });
    expect(measuredOn(['brain-v1', 'skull-opened'], MESHES, shown)).toEqual({ names: ['Brain', 'Skull'], changed: false });
    expect(measuredOn(['tumor-v2'], MESHES, shown)).toEqual({ names: ['Tumor'], changed: false });
  });

  it('notices when one of several structures was changed afterwards', () => {
    // The opening of the skull was computed again: its shape as measured belongs to nothing that is shown.
    expect(measuredOn(['brain-v1', 'skull-opened'], MESHES, step({ brain: 'brain-v1', skull: 'skull-opened-again' }))).toEqual({ names: ['Brain'], changed: true });
  });

  it('notices a simulated step on a structure that was measured as reconstructed', () => {
    expect(measuredOn(['brain-v1', 'skull-opened'], MESHES, step({ brain: 'brain-resected', skull: 'skull-opened' }))).toEqual({ names: ['Brain', 'Skull'], changed: true });
    expect(measuredOn(['skull-v1'], MESHES, step({ skull: 'skull-opened' }))).toEqual({ names: ['Skull'], changed: true });
  });

  it('notices a correction of the reconstruction, and a structure that left the step', () => {
    expect(measuredOn(['tumor-v1'], MESHES, step({ tumor: 'tumor-v2' }))).toEqual({ names: ['Tumor'], changed: true });
    expect(measuredOn(['tumor-v2'], MESHES, step({}))).toEqual({ names: ['Tumor'], changed: true });
  });

  it('names a structure once and says nothing about measurements on the images', () => {
    expect(measuredOn(['brain-v1', 'brain-v1'], MESHES, step({ brain: 'brain-v1' }))).toEqual({ names: ['Brain'], changed: false });
    expect(measuredOn([], MESHES, step({ brain: 'brain-v1' }))).toEqual({ names: [], changed: false });
  });
});
