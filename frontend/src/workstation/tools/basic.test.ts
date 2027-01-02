import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Measurement, Mesh, Plan, StageObject, Vec3 } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { useCase } from '../state/case';
import { noteFinalIds, remapIds } from '../state/ids';
import { changeData, changeStage, currentStage, openPlan, planData, undo } from '../state/plan';
import { insertStage, removeStage } from '../state/plan-data';
import { cancelDraft } from './basic';
import { measuredOn } from './measured';
import { SURFACE_PATHS } from './surface-path';
import { recordingContext } from '../views/canvas.fixtures';
import { setView, view } from '../state/view';
import { toolById, type ToolPointer } from './types';

const mesh = (id: string, structure: string): Mesh =>
  ({ id, name: structure[0].toUpperCase() + structure.slice(1), structure, plan_id: null, origin: 'imaging', color: '#ffffff', opacity: 1, parent_mesh_id: null, current_version: { id: `${id}-v1` }, original_version: { id: `${id}-v1` }, left_behind_ids: [], reconstruction_ids: [`${id}-v1`] }) as unknown as Mesh;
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

describe('the pointer in the 3D view', () => {
  const navigate = () => tool('navigate');
  /** A pane that finds `id` under every place, and in which the volume gets dense at a point */
  const seeing = (id: string | null, dense: Vec3 | null = null) => ({ ...pane, width: 900, height: 600, pick: () => (id ? { id } : null), inVolume: () => dense });
  const over = (shown: ReturnType<typeof seeing>, id: string | null, at: Vec3 = [1, 2, 3]) => ({ ...on3d(id ?? '', at), pane: shown, ...(id ? {} : { hit: null }), x: 200, y: 150 }) as unknown as ToolPointer;
  const texts = (shown: ReturnType<typeof seeing>): string[] => {
    const { ctx, texts: said } = recordingContext();
    navigate().drawScene!(ctx, shown as never);
    return said;
  };

  it('sets the crosshair on what is clicked: a structure, or the images drawn in the scene', () => {
    setView({ cursor: [0, 0, 0], selectedMesh: null });
    navigate().click!(over(seeing('brain'), 'brain', [4, 5, 6]) as never);
    expect(view()).toMatchObject({ cursor: [4, 5, 6], selectedMesh: 'brain' });
    navigate().click!(over(seeing(null, [7, 8, 9]), null) as never);
    expect(view()).toMatchObject({ cursor: [7, 8, 9], selectedMesh: null });
    navigate().click!(over(seeing(null), null) as never);
    expect(view().cursor).toEqual([7, 8, 9]);
  });

  it('names what is under it now, also when the model has changed since it came to rest', () => {
    setView({ names: 'selected', labels: true });
    const shown = seeing('skull');
    navigate().hover!(over(shown, 'skull'));
    expect(texts(shown)).toEqual(['Skull, simulated']);
    shown.pick = () => ({ id: 'tumor' });
    expect(texts(shown)).toEqual(['Tumor']);
    shown.pick = () => null;
    expect(texts(shown)).toEqual([]);
    navigate().leave!();
    shown.pick = () => ({ id: 'tumor' });
    expect(texts(shown)).toEqual([]);
  });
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

  it('keeps where the structures stood, so that moving one afterwards is noticed', () => {
    const aside = IDENTITY.with(12, 25);
    changeStage('Move', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, transform: aside } : o)) }));
    tool('distance').down!(on3d('brain', [0, 0, 0]));
    tool('distance').down!(on3d('tumor', [3, 4, 0]));
    expect(last()).toMatchObject({ mesh_version_ids: ['brain-v1', 'tumor-v1'], mesh_transforms: [[...IDENTITY], [...aside]] });
    expect(measuredOn(last(), currentStage(), MESHES)).toEqual({ names: ['Brain', 'Tumor'], doubt: null });
    changeStage('Move', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'brain' ? { ...o, transform: aside } : o)) }));
    expect(measuredOn(last(), currentStage(), MESHES)).toEqual({ names: ['Brain', 'Tumor'], doubt: 'Out of date: a structure (Brain) has been moved since.' });
    undo();
    expect(measuredOn(last(), currentStage(), MESHES)).toMatchObject({ doubt: null });
  });

  it('counts the structure under the point where a dragged distance is released', () => {
    const distance = tool('distance');
    distance.down!(on3d('brain', [0, 0, 0]));
    distance.move!(on3d('skull', [0, 30, 40]), 5, 5);
    distance.up!(on3d('skull', [0, 30, 40]));
    expect(last()).toMatchObject({ value: 50, basis: 'simulated', mesh_version_ids: ['brain-v1', 'skull-opened'] });
  });

  it('starts no path and no outline on the face that a clip plane cuts, where no surface leads on', () => {
    const info = vi.spyOn(toast, 'info').mockImplementation(() => undefined);
    const cut = on3d('brain', [0, 0, 0]) as unknown as { hit: { face: number } };
    cut.hit.face = -1;
    for (const id of ['path', 'area']) {
      const before = currentStage().measurements.length;
      expect(tool(id).down!(cut as unknown as ToolPointer)).toBe(true);
      expect(tool(id).key!({ key: 'Enter' } as KeyboardEvent)).toBe(true);
      expect(currentStage().measurements).toHaveLength(before);
    }
    expect(info).toHaveBeenCalledWith('This follows the surface of a structure', expect.anything());
    // The ends of a straight line may lie there.
    tool('distance').down!(cut as unknown as ToolPointer);
    tool('distance').down!(on3d('tumor', [3, 4, 0]));
    expect(last().value).toBe(5);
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

  it('closes an area by itself when it was drawn in one go, and leaves one of many clicks to the user', () => {
    const ring = (n: number): Vec3[] => Array.from({ length: n }, (_, i) => [20 * Math.cos((2 * Math.PI * i) / n), 20 * Math.sin((2 * Math.PI * i) / n), 0]);
    const area = tool('area');
    for (const point of ring(24)) {
      area.down!(onSlice(point));
      // The hand is not quite still while the button is down.
      area.move!(onSlice([point[0] * 1.15, point[1] * 1.15, 0]), 1, 1);
      area.up!(onSlice(point));
    }
    expect(currentStage().measurements).toEqual([]);
    for (let i = 0; i < 48; i++) area.key!({ key: 'Backspace' } as KeyboardEvent);
    for (const point of ring(24)) {
      area.down!(onSlice(point));
      area.up!(onSlice(point));
    }
    area.key!({ key: 'Enter' } as KeyboardEvent);
    expect(currentStage().measurements).toHaveLength(1);
    expect(last().value).toBeCloseTo(12.42, 2);
    const [first, ...rest] = ring(24);
    area.down!(onSlice(first));
    for (const point of rest) area.move!(onSlice(point), 5, 5);
    area.up!(onSlice(rest.at(-1)!));
    expect(currentStage().measurements).toHaveLength(2);
    expect(last().value).toBeCloseTo(12.42, 2);
  });

  describe('an outline on a surface', () => {
    const OUTLINE: Vec3[] = [[0, 0, 0], [30, 0, 0], [30, 20, 0], [0, 20, 5]];
    const draw = (): boolean | undefined => {
      for (const point of OUTLINE) tool('area').down!(on3d('brain', point));
      return tool('area').key!({ key: 'Enter' } as KeyboardEvent) as boolean | undefined;
    };
    it('gives the area of the surface inside it', () => {
      const info = vi.spyOn(toast, 'info').mockImplementation(() => undefined);
      const patch = vi.spyOn(SURFACE_PATHS, 'outlined').mockReturnValue(() => ({ areaMm2: 798, outline: OUTLINE }));
      draw();
      expect(last()).toMatchObject({ type: 'surface_area', value: 7.98, label: '', points: OUTLINE });
      expect(info).not.toHaveBeenCalled();
      patch.mockRestore();
    });

    describe('whose area depends on a surface that is still being read', () => {
      const read: ((isOpen: boolean) => void)[] = [];
      beforeEach(() => {
        read.length = 0;
        vi.spyOn(toast, 'info').mockImplementation(() => undefined);
        vi.spyOn(SURFACE_PATHS, 'outlined').mockImplementation((_mesh, points) => () => ({ areaMm2: points.length * 100, outline: points }));
        vi.spyOn(SURFACE_PATHS, 'prepareOutline').mockImplementation(() => new Promise((resolve) => void read.push(resolve)));
      });
      afterEach(() => vi.restoreAllMocks());
      const answer = async (isOpen = true) => { read.splice(0).forEach((arrived) => arrived(isOpen)); await new Promise((resolve) => setTimeout(resolve)); };
      const areas = () => planData().stages.map((stage) => stage.measurements.map((m) => m.value));
      const press = (key: string) => tool('area').key!({ key } as KeyboardEvent);

      it('is measured as soon as that is there, and the next one can be drawn meanwhile', async () => {
        draw();
        for (const point of OUTLINE.slice(1)) tool('area').down!(on3d('skull', point));
        press('Enter');
        // Choosing the next tool gives up only what is not closed yet.
        tool('area').down!(on3d('brain', OUTLINE[0]));
        tool('area').deactivate!();
        expect(areas()).toEqual([[]]);
        await answer();
        expect(areas()).toEqual([[4, 3]]);
        expect(toast.info).not.toHaveBeenCalled();
      });

      it('has nothing to wait for when that is there before it is closed', async () => {
        for (const point of OUTLINE) tool('area').down!(on3d('brain', point));
        await answer();
        press('Enter');
        expect(areas()).toEqual([[4]]);
      });

      it('is given up with Escape, or when the case is left', async () => {
        draw();
        expect(press('Escape')).toBe(true);
        await answer();
        draw();
        await answer(false);
        expect(areas()).toEqual([[]]);
        expect(toast.info).not.toHaveBeenCalled();
        expect(press('Escape')).toBe(false);
      });

      it('belongs to the step in which it was drawn, whichever one is shown by then', async () => {
        const { id } = currentStage();
        draw();
        changeData('Add step', (data) => insertStage(data, id, 'Resection', 'custom'));
        changeStage('Resection', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'brain' ? { ...o, version_id: 'brain-resected' } : o)) }));
        await answer();
        expect(areas()).toEqual([[4], []]);
        expect(planData().stages[0].measurements[0]).toMatchObject({ type: 'surface_area', mesh_version_ids: ['brain-v1'] });
        expect(toast.info).toHaveBeenCalledExactlyOnceWith(`The change was made in “${planData().stages[0].name}”`, { description: 'That is the step the tool was started in.' });
      });

      it('goes into no other plan, also into none with the same steps, and into no step that is gone', async () => {
        const plan = (id: string, data = planData()) => openPlan({ id, name: id, description: null, approach: null, revision: 1, is_preferred: false, data: structuredClone(data), updated_at: '' } as unknown as Plan, MESHES);
        plan('first');
        draw();
        plan('copy');
        await answer();
        expect(areas()).toEqual([[]]);
        const { id } = currentStage();
        changeData('Add step', (data) => insertStage(data, id, 'Resection', 'custom'));
        draw();
        changeData('Delete step', (data) => removeStage(data, currentStage().id));
        await answer();
        expect(areas()).toEqual([[]]);
        expect(vi.mocked(toast.info).mock.calls.map(([title]) => title)).toEqual(['Nothing was measured', 'Nothing was measured']);
      });
    });

    it('gives the area straight across it where that of the surface cannot be told, under its own name and with the reason', () => {
      const info = vi.spyOn(toast, 'info').mockImplementation(() => undefined);
      const patch = vi.spyOn(SURFACE_PATHS, 'outlined');
      for (const [across, why] of [
        ['open', 'The surface inside this outline has an opening or an edge, or it goes on beside the outline'],
        ['deep', 'The surface inside this outline goes deeper than 60 mm'],
        ['folded', 'The surface inside this outline folds back beneath itself'],
        ['ring', 'This outline runs around the structure like a ring, or across the rim of a cavity'],
      ] as const) {
        patch.mockReturnValue(() => ({ outline: OUTLINE, across }));
        draw();
        expect(last()).toMatchObject({ type: 'image_area', label: 'Area straight across', unit: 'cm²', points: OUTLINE, source: 'model' });
        expect(last().value).toBeCloseTo(Math.hypot(600, 50, 75) / 100, 5);
        expect(info).toHaveBeenLastCalledWith('Area straight across', { description: `${why}, so this is the area straight across it.` });
      }
      patch.mockRestore();
    });

    it('measures nothing where it encloses nothing of the surface, or crosses itself', () => {
      const info = vi.spyOn(toast, 'info').mockImplementation(() => undefined);
      const patch = vi.spyOn(SURFACE_PATHS, 'outlined');
      for (const [found, why] of [[null, 'encloses no part of the surface. Draw it again.'], ['crosses', 'crosses itself. Draw it again, with points closer together across furrows.']] as const) {
        patch.mockReturnValue(() => found);
        expect(draw()).toBe(true);
        expect(currentStage().measurements).toEqual([]);
        expect(info).toHaveBeenLastCalledWith('Nothing was measured', { description: `The outline ${why}` });
      }
      patch.mockRestore();
    });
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
