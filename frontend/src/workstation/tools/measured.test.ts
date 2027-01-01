import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Matrix4Elements, Measurement, Mesh, PlanStage, Trajectory } from '@/lib/api/types';
import { resetCase, useCase } from '../state/case';
import { measuredOn, takenOn } from './measured';

const mesh = (id: string, name: string, current = `${id}-v1`): Mesh => ({ id, name, current_version: { id: current }, original_version: { id: `${id}-v1` } }) as unknown as Mesh;
const MESHES = [mesh('brain', 'Brain'), mesh('skull', 'Skull'), mesh('tumor', 'Tumor', 'tumor-v2')];
const at = (x = 0): Matrix4Elements => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1];
/** What the step shows of each structure, and where: in its own place unless `moved` says how far to the right. */
const step = (versions: Record<string, string>, moved: Record<string, number> = {}, ...trajectories: Trajectory[]): PlanStage =>
  ({ objects: Object.entries(versions).map(([mesh_id, version_id]) => ({ mesh_id, version_id, visible: true, transform: at(moved[mesh_id]) })), trajectories }) as unknown as PlanStage;
/** A measurement of reconstructed anatomy, from before the places were stored */
const on = (...mesh_version_ids: string[]): Measurement => ({ type: 'distance', basis: 'original', source: 'model', mesh_version_ids }) as unknown as Measurement;
const said = (m: Measurement, now: PlanStage) => measuredOn(m, now, MESHES);

beforeEach(() => useCase.setState({ meshes: MESHES }));
afterEach(resetCase);

describe('what a measurement was taken on', () => {
  it('names every structure and has no doubt while the step shows all of them as measured', () => {
    const now = step({ brain: 'brain-v1', skull: 'skull-opened', tumor: 'tumor-v2' });
    expect(said(on('brain-v1', 'skull-opened'), now)).toEqual({ names: ['Brain', 'Skull'], doubt: null });
    expect(said(on('tumor-v2'), now)).toEqual({ names: ['Tumor'], doubt: null });
  });

  it('notices when one of several structures was changed afterwards', () => {
    // The opening of the skull was computed again: its shape as measured belongs to nothing that is shown.
    expect(said(on('brain-v1', 'skull-opened'), step({ brain: 'brain-v1', skull: 'skull-opened-again' }))).toEqual({ names: ['Brain'], doubt: 'Out of date: a structure has changed since.' });
  });

  it('notices a simulated step on a structure that was measured as reconstructed', () => {
    expect(said(on('brain-v1', 'skull-opened'), step({ brain: 'brain-resected', skull: 'skull-opened' }))).toEqual({ names: ['Brain', 'Skull'], doubt: 'Out of date: a structure (Brain) has changed since.' });
    expect(said(on('skull-v1'), step({ skull: 'skull-opened' }))).toEqual({ names: ['Skull'], doubt: 'Out of date: the structure has changed since.' });
  });

  it('notices a correction of the reconstruction, and a structure that left the step', () => {
    expect(said(on('tumor-v1'), step({ tumor: 'tumor-v2' }))).toEqual({ names: ['Tumor'], doubt: 'Out of date: the structure has changed since.' });
    expect(said(on('tumor-v2'), step({}))).toEqual({ names: ['Tumor'], doubt: 'Out of date: the structure was deleted since.' });
    expect(said(on('brain-v1', 'tumor-v2'), step({ brain: 'brain-v1' }))).toEqual({ names: ['Brain', 'Tumor'], doubt: 'Out of date: a structure (Tumor) was deleted since.' });
  });

  it('names a structure once and says nothing about measurements on the images', () => {
    expect(said(on('brain-v1', 'brain-v1'), step({ brain: 'brain-v1' }))).toEqual({ names: ['Brain'], doubt: null });
    expect(said(on(), step({ brain: 'brain-v1' }))).toEqual({ names: [], doubt: null });
  });

  it('notices that a structure was moved, and that it was moved back', () => {
    const versions = { brain: 'brain-v1', skull: 'skull-v1' };
    const taken = { ...on(), ...takenOn([{ version_id: 'brain-v1', transform: at() }, { version_id: 'skull-v1', transform: at(4) }]) };
    const moved = { names: ['Brain', 'Skull'], doubt: 'Out of date: a structure (Skull) has been moved since.' };
    expect(said(taken, step(versions, { skull: 4 }))).toEqual({ names: ['Brain', 'Skull'], doubt: null });
    expect(said(taken, step(versions, { skull: 29 }))).toEqual(moved);
    expect(said(taken, step(versions))).toEqual(moved);
    expect(said(taken, step(versions, { skull: 4 + 1e-9 })).doubt).toBeNull();
  });

  it('knows where an older measurement of the original anatomy was taken, and says of any other what nobody knows', () => {
    const versions = { brain: 'brain-v1', skull: 'skull-v1' };
    const [original, simulated] = [on('brain-v1', 'skull-v1'), { ...on('brain-v1', 'skull-v1'), basis: 'simulated' as const }];
    expect([original, simulated].map((m) => said(m, step(versions)).doubt)).toEqual([null, null]);
    expect(said(original, step(versions, { skull: 25 })).doubt).toBe('Out of date: a structure (Skull) has been moved since.');
    expect(said(simulated, step(versions, { skull: 25 })).doubt).toBe('May be out of date: a structure (Skull) has been moved.');
    expect(said({ ...on('skull-v1'), basis: 'simulated' }, step(versions, { skull: 25 })).doubt).toBe('May be out of date: the structure has been moved.');
  });

  it('says of the margin of a path that this was changed or deleted, before anything else', () => {
    const path = { id: 'path', points: [[0, 0, 60], [0, 0, 0]], corridor: { shape: 'none', entry_radius_mm: 8, target_radius_mm: 5 }, implant: null } as unknown as Trajectory;
    const margin: Measurement = { ...on('tumor-v2'), type: 'clearance', trajectory_id: 'path', structure_id: 'tumor', trajectory_shape: { points: path.points, corridor: path.corridor, implant: null }, mesh_transforms: [at()] };
    const versions = { tumor: 'tumor-v2' };
    expect(said(margin, step(versions, {}, path))).toEqual({ names: ['Tumor'], doubt: null });
    // Its name and its color say nothing about the margin
    expect(said(margin, step(versions, {}, { ...path, name: 'Other', color: '#000000' })).doubt).toBeNull();
    expect(said(margin, step(versions, {}, { ...path, corridor: { ...path.corridor, shape: 'cylinder' } })).doubt).toBe('Out of date: the path has changed since.');
    expect(said(margin, step({ tumor: 'tumor-cut' }, {}, { ...path, points: [[0, 0, 60], [0, 0, 1]] })).doubt).toBe('Out of date: the path has changed since.');
    expect(said(margin, step(versions, { tumor: 5 })).doubt).toBe('Out of date: the path was deleted since.');
    expect(said(margin, step(versions, { tumor: 5 }, path)).doubt).toBe('Out of date: the structure has been moved since.');
    expect(said(margin, step({}, {}, path)).doubt).toBe('Out of date: the structure was deleted since.');
    // One from before the shape of the path was stored
    expect(said({ ...margin, trajectory_shape: undefined }, step(versions, {}, path)).doubt).toBe('Out of date: the path has changed since.');
  });

  it('says of an exposure what became of the structures that can be in the way', () => {
    const versions = { tumor: 'tumor-v2', skull: 'skull-v1', brain: 'brain-v1' };
    const place = (version_id: string) => ({ version_id, transform: at() });
    const exposure: Measurement = { ...on(), type: 'derived', basis: 'simulated', ...takenOn([place('tumor-v2')]), in_the_way: takenOn([place('skull-v1'), place('brain-v1')]) };
    expect(said(exposure, step(versions))).toEqual({ names: ['Tumor'], doubt: null });
    expect(said(exposure, step(versions, { skull: 25 }))).toEqual({ names: ['Tumor'], doubt: 'Out of date: a structure that can be in the way (Skull) has been moved since.' });
    expect(said(exposure, step({ ...versions, brain: 'brain-resected' })).doubt).toBe('Out of date: a structure that can be in the way (Brain) has changed since.');
    expect(said(exposure, step({ tumor: 'tumor-v2', brain: 'brain-v1' })).doubt).toBe('Out of date: a structure that can be in the way (Skull) was deleted since.');
    // Hidden structures count as removed, so the figure is another one when more or less of them is shown.
    const hide = (now: PlanStage, ...ids: string[]): PlanStage => ({ ...now, objects: now.objects.map((o) => ({ ...o, visible: !ids.includes(o.mesh_id) })) });
    expect(said(exposure, hide(step(versions), 'skull')).doubt).toBe('Out of date: a structure that can be in the way (Skull) was hidden since.');
    expect(said(exposure, hide(step(versions), 'tumor')).doubt).toBeNull();
    const more = { ...versions, other: 'other-v1' };
    const saidWith = (now: PlanStage, other: Partial<Mesh>) => {
      const meshes = [...MESHES, { ...mesh('other', 'Muscle'), ...other }];
      useCase.setState({ meshes });
      return measuredOn(exposure, now, meshes).doubt;
    };
    expect(saidWith(step(more), { structure: 'muscle' })).toBe('Out of date: a structure that can be in the way (Muscle) was shown since.');
    expect(saidWith(hide(step(more), 'other'), { structure: 'muscle' })).toBeNull();
    expect(saidWith(step(more), { structure: 'cavity' })).toBeNull();
    // The target itself comes first
    expect(said(exposure, step(versions, { skull: 25, tumor: 5 })).doubt).toBe('Out of date: the structure has been moved since.');
  });

  it('keeps a structure once, with a copy of its place', () => {
    const transform = at(4);
    const taken = takenOn([{ version_id: 'skull-v1', transform }, { version_id: 'brain-v1', transform: at() }, { version_id: 'skull-v1', transform }]);
    expect(taken).toEqual({ mesh_version_ids: ['skull-v1', 'brain-v1'], mesh_transforms: [at(4), at()] });
    expect(taken.mesh_transforms[0]).not.toBe(transform);
  });
});
