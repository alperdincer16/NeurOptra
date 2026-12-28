import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Measurement, Mesh, StageObject, Vec3 } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { useCase } from '../state/case';
import { noteFinalIds, remapIds } from '../state/ids';
import { changeStage, currentStage, openPlan, undo } from '../state/plan';
import { cancelDraft } from './basic';
import { SURFACE_PATHS } from './surface-path';
import { toolById, type ToolPointer } from './types';

const mesh = (id: string, structure: string): Mesh =>
  ({ id, name: structure[0].toUpperCase() + structure.slice(1), structure, plan_id: null, origin: 'imaging', color: '#ffffff', opacity: 1, parent_mesh_id: null, current_version: { id: `${id}-v1` }, original_version: { id: `${id}-v1` } }) as unknown as Mesh;
const MESHES = [mesh('brain', 'brain'), mesh('skull', 'skull'), mesh('tumor', 'tumor')];

const pane = { projection: () => ({ mmPerPixel: () => 0.5 }), plane: () => ({ mmPerPixel: 0.5 }) };
const on3d = (id: string, point: Vec3, clicks = 1): ToolPointer => ({ on: '3d', pane, hit: { id, point, normal: [0, 0, 1], face: 0, distance: 100, back: false }, x: 0, y: 0, button: 0, buttons: 1, shift: false, alt: false, ctrl: false, clicks, touch: false }) as unknown as ToolPointer;
const onSlice = (world: Vec3): ToolPointer => ({ on: 'slice', pane, world, x: 0, y: 0, button: 0, buttons: 1, shift: false, alt: false, ctrl: false, clicks: 1, touch: false }) as unknown as ToolPointer;
const tool = (id: string) => toolById(id)!;
const last = (): Measurement => currentStage().measurements.at(-1)!;

/** A step in which the skull was opened by a simulated craniotomy; brain and tumor are as reconstructed. */
beforeEach(() => {
  cancelDraft();
  useCase.setState({ meshes: MESHES });
  openPlan(null, MESHES);
  changeStage('Craniotomy', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, version_id: 'skull-opened' } : o)) }));
});

describe('what a measurement in 3D was taken on', () => {
  it('is simulated when one end lies on a structure that a simulated step changed, whichever end is clicked first', () => {
    tool('distance').down!(on3d('brain', [0, 0, 0]));
    tool('distance').down!(on3d('skull', [0, 30, 40]));
    expect(last()).toMatchObject({ type: 'distance', value: 50, basis: 'simulated', source: 'model', mesh_version_ids: ['brain-v1', 'skull-opened'] });

    tool('distance').down!(on3d('skull', [0, 30, 40]));
    tool('distance').down!(on3d('brain', [0, 0, 0]));
    expect(last()).toMatchObject({ basis: 'simulated', mesh_version_ids: ['skull-opened', 'brain-v1'] });
    expect(currentStage().measurements).toHaveLength(2);
  });

  it('is original between two structures that no simulated step changed, and names both', () => {
    tool('distance').down!(on3d('brain', [0, 0, 0]));
    tool('distance').down!(on3d('tumor', [3, 4, 0]));
    expect(last()).toMatchObject({ value: 5, basis: 'original', source: 'model', mesh_version_ids: ['brain-v1', 'tumor-v1'] });
  });

  it('counts the structure under the point where a dragged distance is released', () => {
    const distance = tool('distance');
    distance.down!(on3d('brain', [0, 0, 0]));
    distance.move!(on3d('skull', [0, 30, 40]), 5, 5);
    distance.up!(on3d('skull', [0, 30, 40]));
    expect(last()).toMatchObject({ value: 50, basis: 'simulated', mesh_version_ids: ['brain-v1', 'skull-opened'] });
  });

  it('counts every corner of an angle', () => {
    for (const [id, point] of [['brain', [10, 0, 0]], ['tumor', [0, 0, 0]], ['skull', [0, 10, 0]]] as [string, Vec3][]) tool('angle').down!(on3d(id, point));
    expect(last()).toMatchObject({ type: 'angle', value: 90, basis: 'simulated', mesh_version_ids: ['brain-v1', 'tumor-v1', 'skull-opened'] });
  });

  it('forgets the structure of a point that was taken back', () => {
    const distance = tool('distance');
    distance.down!(on3d('skull', [0, 30, 40]));
    distance.key!({ key: 'Backspace' } as KeyboardEvent);
    distance.down!(on3d('brain', [0, 0, 0]));
    distance.down!(on3d('tumor', [3, 4, 0]));
    expect(last()).toMatchObject({ basis: 'original', mesh_version_ids: ['brain-v1', 'tumor-v1'] });
  });

  it('keeps a path on the surface it was started on, also while dragging', () => {
    const follow = vi.spyOn(SURFACE_PATHS, 'follow').mockImplementation((_mesh, points) => points);
    const path = tool('path');
    path.down!(on3d('brain', [0, 0, 0]));
    path.move!(on3d('brain', [10, 0, 0]), 5, 0);
    path.move!(on3d('skull', [20, 0, 9]), 5, 0);
    path.move!(on3d('brain', [30, 0, 0]), 5, 0);
    path.key!({ key: 'Enter' } as KeyboardEvent);
    expect(last()).toMatchObject({ type: 'path', value: 30, basis: 'original', mesh_version_ids: ['brain-v1'] });
    expect(last().points).toEqual([[0, 0, 0], [10, 0, 0], [30, 0, 0]]);
    follow.mockRestore();
  });

  it('stays original on the images', () => {
    tool('distance').down!(onSlice([0, 0, 0]));
    tool('distance').down!(onSlice([0, 6, 8]));
    expect(last()).toMatchObject({ value: 10, basis: 'original', source: 'image', mesh_version_ids: [] });
  });

  it('measures nothing when a structure changed between the points, and says so', () => {
    const said = vi.spyOn(toast, 'info').mockImplementation(() => undefined);
    // First end on the rim of the opening; then the craniotomy is undone before the second click.
    tool('distance').down!(on3d('skull', [0, 30, 40]));
    undo();
    tool('distance').down!(on3d('brain', [0, 0, 0]));
    expect(currentStage().measurements).toHaveLength(0);
    expect(said).toHaveBeenCalledWith('Nothing was measured', { description: 'A structure changed while the points were being set. Set them again.' });
    // The next two clicks are a new measurement, on what is shown now.
    tool('distance').down!(on3d('skull', [0, 30, 40]));
    tool('distance').down!(on3d('brain', [0, 0, 0]));
    expect(last()).toMatchObject({ value: 50, basis: 'original', mesh_version_ids: ['skull-v1', 'brain-v1'] });
    expect(said).toHaveBeenCalledTimes(1);
    said.mockRestore();
  });

  it('does the same for a structure that was moved or cut, but not for one that only looks different', () => {
    const said = vi.spyOn(toast, 'info').mockImplementation(() => undefined);
    const follow = vi.spyOn(SURFACE_PATHS, 'follow').mockImplementation((_mesh, points) => points);
    const change = (meshId: string, to: Partial<StageObject>) => changeStage('', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === meshId ? { ...o, ...to } : o)) }));
    // Made transparent to reach the brain below it: the same shape in the same place.
    tool('distance').down!(on3d('skull', [0, 30, 40]));
    change('skull', { opacity: 0.3 });
    tool('distance').down!(on3d('brain', [0, 0, 0]));
    expect(last()).toMatchObject({ value: 50, basis: 'simulated', mesh_version_ids: ['skull-opened', 'brain-v1'] });
    expect(said).not.toHaveBeenCalled();

    tool('distance').down!(on3d('tumor', [3, 4, 0]));
    change('tumor', { transform: IDENTITY.map((value, i) => (i === 12 ? 5 : value)) as StageObject['transform'] });
    tool('distance').down!(on3d('brain', [0, 0, 0]));
    expect(said).toHaveBeenCalledTimes(1);

    const path = tool('path');
    path.down!(on3d('brain', [0, 0, 0]));
    path.down!(on3d('brain', [10, 0, 0]));
    change('brain', { version_id: 'brain-resected' });
    path.key!({ key: 'Enter' } as KeyboardEvent);
    expect(said).toHaveBeenCalledTimes(2);
    expect(follow).not.toHaveBeenCalled();
    expect(currentStage().measurements).toHaveLength(1);
    said.mockRestore();
    follow.mockRestore();
  });

  it('sets no point on something that is not part of the step', () => {
    expect(tool('distance').down!(on3d('gone', [0, 0, 0]))).toBe(false);
    tool('distance').down!(on3d('brain', [0, 0, 0]));
    tool('distance').move!(on3d('brain', [0, 3, 4]), 5, 5);
    tool('distance').up!(on3d('gone', [0, 30, 40]));
    expect(currentStage().measurements).toHaveLength(0);
    tool('distance').down!(on3d('tumor', [3, 4, 0]));
    expect(last()).toMatchObject({ value: 5, mesh_version_ids: ['brain-v1', 'tumor-v1'] });
  });

  it('follows a new structure to the id it gets when it is stored', () => {
    const follow = vi.spyOn(SURFACE_PATHS, 'follow').mockImplementation((_mesh, points) => points);
    const piece = { ...mesh('local-piece', 'bone_flap'), origin: 'simulation' } as Mesh;
    useCase.setState({ meshes: [...MESHES, piece] });
    changeStage('Lift the flap', (stage) => ({ ...stage, objects: [...stage.objects, { ...stage.objects[0], mesh_id: 'local-piece', version_id: 'local-piece-v1' }] }));
    const path = tool('path');
    path.down!(on3d('local-piece', [0, 0, 0]));
    // Saving gives the flap and its surface their final ids, in the plan and in the scene.
    const stored = new Map([['local-piece', 'piece'], ['local-piece-v1', 'piece-v1']]);
    noteFinalIds(stored);
    useCase.setState({ meshes: [...MESHES, { ...piece, id: 'piece' }] });
    changeStage('', (stage) => remapIds(stage, stored));
    path.down!(on3d('piece', [0, 8, 0]));
    path.key!({ key: 'Enter' } as KeyboardEvent);
    expect(last()).toMatchObject({ type: 'path', value: 8, basis: 'simulated', mesh_version_ids: ['piece-v1'] });
    follow.mockRestore();
  });
});
