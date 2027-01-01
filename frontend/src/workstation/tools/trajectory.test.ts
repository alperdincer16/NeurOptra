import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Measurement, Series, Trajectory, Vec3 } from '@/lib/api/types';
import { dist } from '@/lib/vec';
import { ViewProjection } from '../engine/camera';
import { resetCase, useCase } from '../state/case';
import { corridorPath } from '../state/access';
import { addTrajectory, findTrajectory, removeTrajectory } from '../state/objects';
import { changeStage, currentStage, resetPlan, usePlan } from '../state/plan';
import { resetView, setView, tiltSlices, type SliceKind } from '../state/view';
import { SlicePane } from '../views/slice-pane';
import { implantFor, movePoint } from './trajectory';
import { toolById, type ScenePointer, type SlicePointer } from './types';

vi.mock('../session', async (original) => ({ ...(await original<typeof import('../session')>()), session: () => ({}), hasSession: () => true }));

/** 240 × 240 × 160 mm around the middle of the head */
const image = {
  id: 'T1', dims: [240, 240, 160], spacing: [1, 1, 1], frames: 1,
  affine: [[1, 0, 0, -119.5], [0, 1, 0, -119.5], [0, 0, 1, -79.5], [0, 0, 0, 1]],
  to_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]],
} as unknown as Series;

/** A pane without a page around it: the constructor needs a document, its geometry does not. */
const slice = (kind: SliceKind): SlicePane => Object.assign(Object.create(SlicePane.prototype) as object, { kind, compare: false, width: 512, height: 512 }) as unknown as SlicePane;
const pointer = (pane: SlicePane, x: number, y: number): SlicePointer => ({ x, y, button: 0, buttons: 1, shift: false, alt: false, ctrl: false, clicks: 1, touch: false, on: 'slice', pane, world: pane.toWorld(x, y) });

const ENTRY: Vec3 = [0, -10, 90];
const TARGET: Vec3 = [5, -10, 10];
const near = (a: Vec3, b: Vec3) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 6));

describe('the name of a new path', () => {
  let row = 0;
  /** Each a little below the one before: a click on the end of a path would move that. */
  const place = (tool: 'trajectory' | 'electrode') => {
    const axial = slice('axial');
    row += 60;
    for (const x of [100, 300]) toolById(tool)!.down!(pointer(axial, x, row));
    return currentStage().trajectories.at(-1)!;
  };
  beforeEach(() => {
    resetCase();
    resetPlan();
    resetView();
    useCase.setState({ series: [image], readOnly: false });
    setView({ seriesId: 'T1', tool: 'trajectory' });
  });

  it('is never one that another path has, or that a kept margin speaks of', () => {
    const [first, second] = [place('trajectory'), place('trajectory')];
    expect([first.name, second.name, place('electrode').name]).toEqual(['Trajectory 1', 'Trajectory 2', 'Electrode 1']);
    removeTrajectory(first.id);
    expect(place('trajectory').name).toBe('Trajectory 3');
    // The last one goes as well, and its margins with it. A plan from before they did that still has one.
    const last = currentStage().trajectories.at(-1)!;
    const margin = { id: 'm1', type: 'clearance', label: 'Margin of Trajectory 3 to Arteries', trajectory_id: last.id, points: [], value: 2, unit: 'mm' } as unknown as Measurement;
    removeTrajectory(last.id);
    changeStage('Keep', (stage) => ({ ...stage, measurements: [margin] }));
    expect(place('trajectory').name).toBe('Trajectory 4');
  });
});

describe('the path of a corridor', () => {
  it('is an approach, also while an electrode is selected', () => {
    resetCase();
    resetPlan();
    resetView();
    addTrajectory({ points: [ENTRY, TARGET], purpose: 'electrode' });
    expect(corridorPath()).toBeUndefined();
    const [first, second] = [addTrajectory({ points: [ENTRY, TARGET] }), addTrajectory({ points: [TARGET, ENTRY] })];
    expect(corridorPath()?.id).toBe(second.id);
    setView({ selectedTrajectory: currentStage().trajectories[0].id });
    expect(corridorPath()?.id).toBe(first.id);
  });
});

describe('dragging a point of a path on a slice', () => {
  const tool = toolById('trajectory')!;
  let id = '';
  const points = (): Vec3[] => findTrajectory(id)!.points;
  const add = (more: Partial<Trajectory> = {}) => {
    ({ id } = addTrajectory({ points: [ENTRY, TARGET], ...more }));
  };
  /** Presses next to where the slice shows the point, moves the pointer and releases it. */
  const drag = (pane: SlicePane, point: Vec3, dx: number, dy: number, beside = 0) => {
    const { x, y } = pane.toPane(point);
    expect(tool.cursor!(pointer(pane, x + beside, y))).toBe('move');
    expect(tool.down!(pointer(pane, x + beside, y))).not.toBe(false);
    // In small steps, as the pointer arrives
    for (const part of [0.25, 0.5, 1]) tool.move!(pointer(pane, x + beside + dx * part, y + dy * part), 0, 0);
    tool.up!(pointer(pane, x + beside + dx, y + dy));
  };

  beforeEach(() => {
    resetCase();
    resetPlan();
    resetView();
    useCase.setState({ series: [image], readOnly: false });
    setView({ seriesId: 'T1', tool: 'trajectory' });
  });

  it('moves it as far as the pointer, and never towards the slice', () => {
    add();
    setView({ cursor: [0, 0, 40] });
    const axial = slice('axial');
    const { mmPerPixel } = axial.plane()!;
    expect(Math.abs(axial.toPane(TARGET).depth)).toBeCloseTo(30, 9);
    // The right of the picture is the patient's left.
    drag(axial, TARGET, 4, 0);
    near(points()[1], [5 - 4 * mmPerPixel, -10, 10]);
    expect(dist(points()[1], TARGET)).toBeLessThan(2);
    near(points()[0], ENTRY);
    // The entry, 70 mm behind a coronal slice
    setView({ cursor: [0, 60, 40] });
    const coronal = slice('coronal');
    expect(Math.abs(coronal.toPane(ENTRY).depth)).toBeCloseTo(70, 9);
    drag(coronal, ENTRY, 0, 2);
    near(points()[0], [0, -10, 90 - 2 * coronal.plane()!.mmPerPixel]);
  });

  it('does so on tilted slices, too', () => {
    add();
    setView({ cursor: [0, 0, 40] });
    tiltSlices([1, 0, 0], 0.4);
    const axial = slice('axial');
    const before = axial.toPane(TARGET);
    drag(axial, TARGET, 6, -9);
    const after = axial.toPane(points()[1]);
    expect(after.depth).toBeCloseTo(before.depth, 6);
    expect(after.x - before.x).toBeCloseTo(6, 6);
    expect(after.y - before.y).toBeCloseTo(-9, 6);
  });

  it('keeps a point in the slice that it lies in', () => {
    add();
    setView({ cursor: [0, 0, 10] });
    const axial = slice('axial');
    drag(axial, TARGET, 4, 3);
    const { mmPerPixel } = axial.plane()!;
    near(points()[1], [5 - 4 * mmPerPixel, -10 - 3 * mmPerPixel, 10]);
    expect(usePlan.getState().past).toHaveLength(2); // the path, and one step for the whole drag
  });

  it('is named in the history by the point that was moved, and by nothing else', () => {
    const bend: Vec3 = [0, -10, 50];
    add({ points: [ENTRY, bend, TARGET] });
    setView({ cursor: [0, 0, 10] });
    const axial = slice('axial');
    const last = () => usePlan.getState().past.at(-1)!.label;
    drag(axial, TARGET, 30, 0);
    expect(last()).toBe('Move target');
    // Each drag is a step of its own, also right after the one before.
    drag(axial, points()[2], 30, 0);
    expect(usePlan.getState().past).toHaveLength(3);
    for (const [index, label] of ['Move entry', 'Move bend', 'Move target'].entries()) {
      movePoint(findTrajectory(id)!, index, [index, 0, 0]);
      expect(last()).toBe(label);
      expect(points()[index]).toEqual([index, 0, 0]);
    }
    expect(usePlan.getState().past).toHaveLength(6);
  });

  it('does not make it jump to the pointer when it is pressed beside its middle', () => {
    add();
    setView({ cursor: [0, 0, 10] });
    const axial = slice('axial');
    // On the side away from the entry, which the slice shows 10 pixels to the right
    drag(axial, TARGET, 0, 0, -7);
    near(points()[1], TARGET);
    drag(axial, TARGET, 2, 0, -7);
    near(points()[1], [5 - 2 * axial.plane()!.mmPerPixel, -10, 10]);
  });

  it('takes the point that lies in the slice where the slice shows both in one place', () => {
    // A path at a right angle to the axial slices
    const straight: Vec3[] = [[20, -10, 80], [20, -10, 10]];
    for (const [z, index] of [[80, 0], [70, 0], [20, 1], [10, 1]]) {
      add({ points: straight });
      setView({ cursor: [0, 0, z] });
      drag(slice('axial'), straight[index], 8, 0);
      expect(points().map((point, i) => dist(point, straight[i]) > 1), `slice at ${z} mm`).toEqual([index === 0, index === 1]);
    }
    // Beside each other the pointer decides, whichever of them lies in the slice.
    const steep: Vec3[] = [[20, -10, 80], [23, -10, 10]];
    for (const z of [80, 10]) {
      for (const index of [0, 1]) {
        add({ points: steep });
        setView({ cursor: [0, 0, z] });
        drag(slice('axial'), steep[index], 0, 8);
        expect(points().map((point, i) => dist(point, steep[i]) > 1), `slice at ${z} mm`).toEqual([index === 0, index === 1]);
      }
    }
  });

  it('takes the point in front where a 3D view looks along the path', () => {
    const [entry, target]: Vec3[] = [[20, -10, 80], [20, -10, 10]];
    for (const [from, index] of [[400, 0], [-400, 1]]) {
      add({ points: [entry, target] });
      const projection = new ViewProjection({ position: [20, -10, 45 + from], target: [20, -10, 45], up: [0, 1, 0], fov: 28, orthographic: true, orthoHeight: 100 }, 512, 512, { center: [0, 0, 40], radius: 100 });
      const at = (x: number, y: number) => ({ x, y, button: 0, buttons: 1, shift: false, alt: false, ctrl: false, clicks: 1, touch: false, on: '3d', pane: { projection: () => projection }, hit: null }) as unknown as ScenePointer;
      tool.down!(at(256, 256));
      tool.move!(at(276, 256), 0, 0);
      tool.up!(at(276, 256));
      expect(points().map((point, i) => dist(point, [entry, target][i]) > 1), from > 0 ? 'from the entry' : 'from the target').toEqual([index === 0, index === 1]);
    }
  });

  it('leaves the length of a screw alone', () => {
    const implant = implantFor('screw')!;
    const length = implant.kind === 'screw' ? implant.length_mm : 0;
    add({ purpose: 'screw', implant, points: [[0, 0, 0], [0, length, 0]] });
    setView({ cursor: [0, 0, 25] });
    const axial = slice('axial');
    drag(axial, points()[1], 10, 0);
    const [entry, tip] = points();
    expect(dist(entry, tip)).toBeCloseTo(length, 6);
    expect(tip[0]).toBeLessThan(-3);
    expect(tip[2]).toBeCloseTo(0, 6);
  });
});
