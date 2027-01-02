import * as THREE from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Matrix4Elements, Mesh, Vec3 } from '@/lib/api/types';
import { enclosedVolume } from '@/lib/geometry/measure';
import { boundsOf, transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { dist, dot, IDENTITY, normalize, sub, translation } from '@/lib/vec';
import { live } from '../engine/live';
import { session } from '../session';
import { useCase } from '../state/case';
import { cancelCut, previewCut, useCut } from '../state/cut';
import { editable, setSelection, useEdit } from '../state/edit';
import { addStep, openBench, place, scenePane, shownIn, showStep, structure } from '../state/edit.fixtures';
import { setLocked } from '../state/objects';
import { useBusy } from '../state/operations';
import { applyIds, changeStage, currentStage, planData, redo, undo, usePlan } from '../state/plan';
import { setOptions } from '../state/tool-options';
import { setView } from '../state/view';
import { depthRange, moveShape, showShape, transformBy, transformFrame, worldCopy } from './edit';
import { toolById } from './types';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

/** Chooses a tool, as the toolbar does: the pane makes its pointers for that tool. */
const choose = (id: string) => {
  setView({ tool: id });
  return toolById(id)!;
};
const vertex = ({ positions }: MeshData, v: number): Vec3 => [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
const vertices = (mesh: MeshData): number[] => Array.from({ length: mesh.positions.length / 3 }, (_, v) => v);
/** Vertices that do not lie where they did. */
const movedVertices = (before: MeshData, after: MeshData): number[] => vertices(before).filter((v) => dist(vertex(before, v), vertex(after, v)) > 1e-5);
const nearestVertex = (mesh: MeshData, point: Vec3): number => vertices(mesh).reduce((best, v) => (dist(vertex(mesh, v), point) < dist(vertex(mesh, best), point) ? v : best), 0);
const middles = (mesh: MeshData): Vec3[] => Array.from({ length: mesh.indices.length / 3 }, (_, t): Vec3 => {
  const [a, b, c] = [0, 1, 2].map((k) => vertex(mesh, mesh.indices[t * 3 + k]));
  return [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
});
const idle = () => vi.waitFor(() => expect(useBusy.getState().label).toBeNull());
/** Three times as long along x */
const STRETCHED: Matrix4Elements = [3, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});

describe('sculpting a structure that was moved or scaled by hand', () => {
  it('leaves it where it was moved to when the second stroke begins before the first one is stored', async () => {
    const sphere = icosphere(10, 12);
    const { meshes } = await openBench({ tumor: sphere });
    const stage = addStep('Surgery');
    place(stage.id, 'tumor', { transform: translation([20, 0, 0]) });
    const sculpt = choose('sculpt');
    const view = scenePane([20, 0, 300], [20, 0, 0]);
    setOptions('sculpt', { tool: 'draw', radiusMm: 4, strength: 1 });
    // Two strokes on the side that faces the camera, one right after the other.
    for (const [from, to] of [[[18, 3, 9.3], [20, 3, 9.5]], [[20, -4, 9.1], [22, -4, 9]]] as [Vec3, Vec3][]) {
      // Anything but false: the stroke was begun, the view is not turned instead.
      expect(sculpt.down!(view.at(from))).toBeUndefined();
      sculpt.move!(view.at(to), 0, 0);
      sculpt.up!(view.at(to));
    }
    await vi.waitFor(() => expect(currentStage().operations).toHaveLength(2));
    expect(toast.error).not.toHaveBeenCalled();

    const object = shownIn(stage.id, 'tumor')!;
    expect(object.transform).toEqual(IDENTITY);
    const stored = meshes.exact(object.version_id)!;
    const { min, max } = boundsOf(stored);
    expect((min[0] + max[0]) / 2).toBeCloseTo(20, 0);
    // Both strokes are in it: the first one above the middle, the second one below.
    const changed = movedVertices(transformMesh(sphere, translation([20, 0, 0])), stored).map((v) => vertex(stored, v)[1]);
    expect(Math.max(...changed)).toBeGreaterThan(4);
    expect(Math.min(...changed)).toBeLessThan(-5);
  });

  it('keeps both strokes when saving gave the structure its final ids between them', async () => {
    // A structure that was made in this plan and is not stored yet, as a part that was cut off.
    const sphere = icosphere(10, 12);
    const { meshes } = await openBench({ 'local-part': sphere }, [structure('local-part', { origin: 'simulation' })]);
    const stage = addStep('Surgery');
    const sculpt = choose('sculpt');
    const view = scenePane([0, 0, 300], [0, 0, 0]);
    setOptions('sculpt', { tool: 'draw', radiusMm: 4, strength: 1 });
    const stroke = (from: Vec3, to: Vec3) => {
      expect(sculpt.down!(view.at(from))).toBeUndefined();
      sculpt.move!(view.at(to), 0, 0);
      sculpt.up!(view.at(to));
    };
    stroke([-2, 3, 9.3], [0, 3, 9.5]);
    // Saving ends while the first stroke is on its way into the plan.
    useCase.setState({ meshes: [{ ...structure('part-9', { origin: 'simulation' }), current_version: { id: 'surface-9', triangle_count: 0 }, original_version: { id: 'surface-9' } } as unknown as Mesh] });
    applyIds(new Map([['local-part', 'part-9'], ['local-part-v1', 'surface-9']]));
    stroke([0, -4, 9.1], [2, -4, 9]);
    await vi.waitFor(() => expect(currentStage().operations).toHaveLength(2));
    expect(toast.error).not.toHaveBeenCalled();

    const stored = meshes.exact(shownIn(stage.id, 'part-9')!.version_id)!;
    const changed = movedVertices(sphere, stored).map((v) => vertex(stored, v)[1]);
    expect(Math.max(...changed)).toBeGreaterThan(4);
    expect(Math.min(...changed)).toBeLessThan(-5);
  });

  it('begins a stroke only on the structure as the screen shows it', async () => {
    await openBench({ tumor: icosphere(10, 12) });
    place(currentStage().id, 'tumor', { transform: translation([20, 0, 0]) });
    const sculpt = choose('sculpt');
    const view = scenePane([20, 0, 300], [20, 0, 0]);
    setOptions('sculpt', { tool: 'draw', radiusMm: 4, strength: 1 });
    sculpt.down!(view.at([20, 3, 9.5]));
    sculpt.up!(view.at([20, 3, 9.5]));
    // While that stroke is being stored: beside the structure the view is turned, also where it lay before it was moved.
    expect(sculpt.down!(view.at([40, 0, 0]))).toBe(false);
    expect(sculpt.down!(view.at([0, 0, 9.5]))).toBe(false);
    expect(sculpt.cursor!(view.at([0, 0, 9.5]))).toBe('grab');
    expect(sculpt.cursor!(view.at([20, -4, 9]))).toBe('none');
    await vi.waitFor(() => expect(currentStage().operations).toHaveLength(1));
    expect(sculpt.down!(view.at([40, 0, 0]))).toBe(false);
  });

  it('gives the brush its radius in the world when the structure was scaled along one axis', async () => {
    const sphere = icosphere(10, 12);
    const { meshes } = await openBench({ tumor: sphere });
    const stage = addStep('Surgery');
    place(stage.id, 'tumor', { transform: STRETCHED });
    const shown = transformMesh(sphere, STRETCHED);
    const sculpt = choose('sculpt');
    const view = scenePane([0, 0, 300], [0, 0, 0]);
    setOptions('sculpt', { tool: 'draw', radiusMm: 5, strength: 1 });
    const center: Vec3 = [0, 0, 10];
    sculpt.down!(view.at(center));
    sculpt.up!(view.at(center));
    await vi.waitFor(() => expect(currentStage().operations).toHaveLength(1));

    const reached = movedVertices(shown, meshes.exact(shownIn(stage.id, 'tumor')!.version_id)!).map((v) => dist(vertex(shown, v), center));
    expect(reached.length).toBeGreaterThan(3);
    expect(Math.max(...reached)).toBeLessThanOrEqual(5);
    // Not narrower than asked for either: it reaches the vertices 3.9 mm away along the stretched axis.
    expect(Math.max(...reached)).toBeGreaterThan(3.5);
  });
});

describe('working on a structure that a clip plane cuts', () => {
  /** Takes away what lies in front of z = 4 of a ball of 10 mm, seen from the front. */
  async function cutBall() {
    const sphere = icosphere(10, 12);
    const { meshes } = await openBench({ tumor: sphere });
    const stage = currentStage();
    changeStage('Clip', (s) => ({ ...s, clips: [{ id: 'c', name: 'Clip', normal: [0, 0, -1], constant: 4, enabled: true, scope: null }] }));
    return { sphere, stage, shown: () => meshes.exact(shownIn(stage.id, 'tumor')!.version_id)!, view: scenePane([0, 0, 300], [0, 0, 0]) };
  }

  it('sculpts nothing that is hidden, and nothing behind the face of the cut', async () => {
    const { shown, stage, view, sphere } = await cutBall();
    const sculpt = choose('sculpt');
    setOptions('sculpt', { tool: 'draw', radiusMm: 3, strength: 1 });
    expect(view.at([0, 0, 4]).hit).toBeNull();
    // Not begun: the view is turned instead.
    expect(sculpt.down!(view.at([0, 0, 4]))).toBe(false);
    expect(useBusy.getState().label).toBeNull();
    // What is left of the ball beside the cut is worked on as always.
    const beside = view.at([9.4, 0, 2]);
    expect(beside.hit!.point[2]).toBeLessThan(4);
    expect(sculpt.down!(beside)).toBeUndefined();
    sculpt.move!(view.at([9.4, 2, 2]), 0, 0);
    sculpt.up!(view.at([9.4, 2, 2]));
    await vi.waitFor(() => expect(shownIn(stage.id, 'tumor')!.version_id).not.toBe('tumor-v1'));
    const moved = movedVertices(sphere, shown());
    expect(moved.length).toBeGreaterThan(3);
    // The brush reaches 3 mm around the place, so nothing in the middle of the hidden cap has moved.
    expect(moved.every((v) => Math.hypot(vertex(sphere, v)[0], vertex(sphere, v)[1]) > 6)).toBe(true);
  });

  it('selects by a rectangle what is seen: not the hidden cap, nor what the face of the cut covers', async () => {
    const { view, sphere } = await cutBall();
    const select = choose('select');
    const drag = () => {
      const [from, to] = [view.project([-12, 12, 0]), view.project([12, -12, 0])];
      select.down!(view.pixel(Math.min(from.x, to.x), Math.min(from.y, to.y)));
      select.move!(view.pixel(Math.max(from.x, to.x), Math.max(from.y, to.y)), 0, 0);
      select.up!(view.pixel(Math.max(from.x, to.x), Math.max(from.y, to.y)));
      return [...(useEdit.getState().selection?.elements ?? [])].map((v) => vertex(sphere, v));
    };
    setOptions('select', { mode: 'vertex', method: 'box', visibleOnly: true });
    const seen = drag();
    // Seen from the front, a ring between the cut and the widest part of the ball is left.
    expect(seen.length).toBeGreaterThan(10);
    expect(seen.every(([, , z]) => z <= 4 && z > -1)).toBe(true);
    setOptions('select', { visibleOnly: false });
    expect(drag().length).toBe(sphere.positions.length / 3);
  });
});

describe('the copy of a surface that a tool changes where the step shows it', () => {
  const normalOf = (shading: Int16Array, v: number): Vec3 => [shading[v * 4] / 32767, shading[v * 4 + 1] / 32767, shading[v * 4 + 2] / 32767];

  it('has its vertices in the world and its shading turned with them', async () => {
    const sphere = icosphere(10, 12);
    const { meshes } = await openBench({ tumor: sphere });
    const { shading } = meshes.peek('tumor-v1')!.gpu.prepared;
    // Three times as long along x, then moved: an ellipsoid around (5, -2, 7).
    const matrix: Matrix4Elements = [3, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, -2, 7, 1];
    const copy = worldCopy(sphere, shading, matrix);
    expect(copy.data.positions).toEqual(transformMesh(sphere, matrix).positions);
    expect(copy.data.indices).toEqual(sphere.indices);
    for (const v of vertices(sphere)) {
      const [x, y, z] = sub(vertex(copy.data, v), [5, -2, 7]);
      const outward = normalize([x / 9, y, z]);
      expect(dist(normalOf(copy.shading, v), outward), `vertex ${v}`).toBeLessThan(0.02);
      expect(copy.shading[v * 4 + 3]).toBe(shading[v * 4 + 3]);
    }
    // The stored surface and its shading stay as they are.
    expect(sphere.positions).toEqual(icosphere(10, 12).positions);
    expect(meshes.peek('tumor-v1')!.gpu.prepared.shading).toBe(shading);
    expect(normalOf(shading, 0)).not.toEqual(normalOf(copy.shading, 0));
  });

  it('faces outwards also when the structure was mirrored', async () => {
    const sphere = icosphere(10, 12);
    const { meshes } = await openBench({ tumor: sphere });
    const mirrored: Matrix4Elements = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const copy = worldCopy(sphere, meshes.peek('tumor-v1')!.gpu.prepared.shading, mirrored);
    expect(enclosedVolume(copy.data)).toBeCloseTo(enclosedVolume(sphere)!, 3);
    expect((await session().geometry.checkSolid(copy.data)).solid).toBe(true);
    for (const v of vertices(sphere)) expect(dot(normalOf(copy.shading, v), normalize(vertex(copy.data, v)))).toBeGreaterThan(0.98);
  });

  it('is the surface itself when the structure lies where it was made', async () => {
    const sphere = icosphere(10, 8);
    const { meshes } = await openBench({ tumor: sphere });
    const { shading } = meshes.peek('tumor-v1')!.gpu.prepared;
    const copy = worldCopy(sphere, shading, IDENTITY);
    expect(copy.data).toBe(sphere);
    expect(copy.shading).toEqual(shading);
    expect(copy.shading).not.toBe(shading);
  });
});

describe('the brushes on a structure that was scaled along one axis', () => {
  it('select what lies within their radius in the world', async () => {
    const sphere = icosphere(10, 12);
    await openBench({ tumor: sphere });
    place(currentStage().id, 'tumor', { transform: STRETCHED });
    const shown = transformMesh(sphere, STRETCHED);
    setOptions('select', { mode: 'vertex', method: 'brush', radiusMm: 5 });
    const select = choose('select');
    const pointer = scenePane([0, 0, 300], [0, 0, 0]).at([0, 0, 10]);
    select.down!(pointer);
    select.up!(pointer);
    const within = vertices(shown).filter((v) => dist(vertex(shown, v), pointer.hit!.point) <= 5);
    expect(within.length).toBeGreaterThan(5);
    expect([...useEdit.getState().selection!.elements]).toEqual(within);
  });

  it('let a moved region fade out over the distance that was asked for', async () => {
    const sphere = icosphere(10, 12);
    const { meshes } = await openBench({ tumor: sphere });
    const stage = addStep('Surgery');
    place(stage.id, 'tumor', { transform: STRETCHED });
    const shown = transformMesh(sphere, STRETCHED);
    const top = nearestVertex(shown, [0, 0, 10]);
    setOptions('transform', { target: 'selection', falloffMm: 4 });
    setSelection(shownIn(stage.id, 'tumor')!, { mode: 'vertex', elements: Uint32Array.of(top) });
    await transformBy(translation([0, 0, 2]), 'Move');

    const after = meshes.exact(shownIn(stage.id, 'tumor')!.version_id)!;
    expect(vertex(after, top)[2]).toBeCloseTo(vertex(shown, top)[2] + 2, 4);
    const reached = movedVertices(shown, after).map((v) => dist(vertex(shown, v), vertex(shown, top)));
    expect(reached.length).toBeGreaterThan(3);
    expect(Math.max(...reached)).toBeLessThan(4);
    setOptions('transform', { target: 'object', falloffMm: 0 });
  });
});

describe('a lock that is pressed while something is being stored', () => {
  const SPHERE = icosphere(10, 12);
  const labels = () => usePlan.getState().past.map((entry) => entry.label);
  /** How far each step has the structure from where it was made, and whether it is locked there */
  const steps = () => planData().stages.map((stage) => {
    const object = shownIn(stage.id, 'tumor')!;
    return [movedVertices(SPHERE, session().meshes.exact(object.version_id)!).length, object.locked];
  });
  function sculptor() {
    const sculpt = choose('sculpt');
    const view = scenePane([0, 0, 300], [0, 0, 0]);
    setOptions('sculpt', { tool: 'draw', radiusMm: 2, strength: 1 });
    return (at: Vec3) => {
      sculpt.down!(view.at(at));
      sculpt.up!(view.at(at));
    };
  }

  it('comes after every stroke that was sculpted before it', async () => {
    const places: Vec3[] = [[0, 5, 8.6], [0, -5, 8.6], [5, 0, 8.6]];
    for (const step of [null, 'Surgery']) {
      for (const strokes of [places.slice(0, 1), places]) {
        await openBench({ tumor: SPHERE });
        // A correction of the reconstruction, and a change in a step that has its own surface
        if (step) {
          await session().meshes.put('cut', SPHERE);
          place(addStep(step).id, 'tumor', { version_id: 'cut' });
        }
        const before = labels();
        const stroke = sculptor();
        strokes.forEach(stroke);
        const locked = setLocked('tumor', true);
        expect(shownIn(currentStage().id, 'tumor')!.locked).toBe(false);
        await locked;
        expect(labels().slice(before.length)).toEqual([...strokes.map(() => 'Push and pull Tumor'), 'Lock']);
        const [changed, isLocked] = steps().at(-1)!;
        expect(isLocked).toBe(true);
        for (const at of strokes) expect(Math.hypot(...vertex(session().meshes.exact(shownIn(currentStage().id, 'tumor')!.version_id)!, nearestVertex(SPHERE, at)))).toBeGreaterThan(10.1);
        expect(changed).toBeGreaterThan(0);
        // Nothing waits any more: it opens at once, and closes at once.
        void setLocked('tumor', false);
        void setLocked('tumor', true);
        expect(labels().slice(-2)).toEqual(['Unlock', 'Lock']);
      }
    }
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('refuses a stroke that is sculpted after it', async () => {
    await openBench({ tumor: SPHERE });
    const stroke = sculptor();
    stroke([0, 5, 8.6]);
    const locked = setLocked('tumor', true);
    stroke([0, -5, 8.6]);
    await locked;
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.error).toHaveBeenCalledWith('The stroke was not kept', expect.objectContaining({ message: expect.stringContaining('is locked') }));
    expect(labels()).toEqual(['Push and pull Tumor', 'Lock']);
    // From now on none begins.
    stroke([5, 0, 8.6]);
    expect(toast.info).toHaveBeenCalledWith('“Tumor” is locked', expect.anything());
  });

  it('comes after a region that was moved, in the step that this opens', async () => {
    await openBench({ tumor: SPHERE });
    setOptions('transform', { target: 'selection', falloffMm: 0 });
    setSelection(currentStage().objects[0], { mode: 'vertex', elements: Uint32Array.of(0) });
    const moved = transformBy(translation([0, 0, 2]), 'Move');
    await setLocked('tumor', true);
    await moved;
    setOptions('transform', { target: 'object' });
    expect(steps()).toEqual([[0, false], [1, true]]);
    expect(labels()).toEqual(['Move region of Tumor', 'Lock']);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('comes after a stroke that erased', async () => {
    await openBench({ tumor: SPHERE });
    const erase = choose('erase');
    const view = scenePane([0, 0, 300], [0, 0, 0]);
    setOptions('erase', { radiusMm: 2 });
    erase.down!(view.at([0, 4, 9.17]));
    erase.up!(view.at([0, 4, 9.17]));
    await setLocked('tumor', true);
    expect(labels()).toEqual(['Erase surface of Tumor', 'Lock']);
    expect(session().meshes.exact(currentStage().objects[0].version_id)!.indices.length).toBeLessThan(SPHERE.indices.length);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe('erasing', () => {
  const [upper, lower]: Vec3[] = [[0, 4, 9.17], [0, -4, 9.17]];

  it('does not begin a stroke on a surface that the stroke before it is about to replace', async () => {
    const sphere = icosphere(10, 12);
    const { meshes } = await openBench({ tumor: sphere });
    const erase = choose('erase');
    const view = scenePane([0, 0, 300], [0, 0, 0]);
    setOptions('erase', { radiusMm: 2 });
    erase.down!(view.at(upper));
    erase.up!(view.at(upper));
    expect(useBusy.getState().label).toBe('Erasing');
    // The second stroke begins while the first one is being stored, and is released after that.
    erase.down!(view.at(lower));
    await idle();
    erase.up!(view.at(lower));
    await idle();

    expect(toast.info).toHaveBeenCalledWith('Please wait', { description: '“Erasing” is still running.' });
    const after = meshes.exact(currentStage().objects[0].version_id)!;
    // What the first stroke erased stays erased, and the stroke that was not begun erased nothing.
    expect(middles(after).filter((m) => dist(m, upper) < 1.2)).toHaveLength(0);
    expect(middles(after).filter((m) => dist(m, lower) < 1.2).length).toBeGreaterThan(0);
    expect(after.indices.length).toBeLessThan(sphere.indices.length);
  });

  it('refuses a stroke when the surface changed under it', async () => {
    const { meshes } = await openBench({ tumor: icosphere(10, 12) });
    const stage = currentStage();
    const erase = choose('erase');
    const view = scenePane([0, 0, 300], [0, 0, 0]);
    setOptions('erase', { radiusMm: 2 });
    const pointer = view.at(upper);
    erase.down!(pointer);
    // Something else replaced the surface during the stroke, as undo or redo would.
    await meshes.put('tumor-other', icosphere(9, 12));
    place(stage.id, 'tumor', { version_id: 'tumor-other' });
    erase.up!(pointer);
    await idle();
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-other');
    expect(toast.error).toHaveBeenCalledWith('Erasing did not work', expect.objectContaining({ message: 'The structure was changed while the tool was running. Try again.' }));
  });
});

describe('cutting out what was drawn around', () => {
  const forward: Vec3 = [0, 0, -1];
  const cubeCorners = (center: Vec3, half: number): Vec3[] => Array.from({ length: 8 }, (_, i): Vec3 => [center[0] + (i & 1 ? half : -half), center[1] + (i & 2 ? half : -half), center[2] + (i & 4 ? half : -half)]);
  /** 450 mm from the eye, this many degrees beside the line of sight */
  const beside = (degrees: number): Vec3 => [450 * Math.sin((degrees * Math.PI) / 180), 0, -450 * Math.cos((degrees * Math.PI) / 180)];
  /** Draws around everything left of a point of the world, `reach` pixels wide and twice as high. `closed` ends where it began. */
  const cutLeftOf = async (view: ReturnType<typeof scenePane>, center: Vec3, reach: number, closed = false) => {
    const cut = choose('cut');
    setOptions('cut', { method: 'freehand', result: 'remove' });
    const c = view.project(center);
    const outline = [[c.x - reach, c.y - reach], [c.x, c.y - reach], [c.x, c.y + reach], [c.x - reach, c.y + reach]];
    if (closed) outline.push(outline[0]);
    cut.down!(view.pixel(outline[0][0], outline[0][1]));
    for (const [x, y] of outline.slice(1)) cut.move!(view.pixel(x, y), 0, 0);
    cut.up!(view.pixel(outline.at(-1)![0], outline.at(-1)![1]));
    await idle();
    const { pending } = useCut.getState();
    cut.deactivate!();
    return pending;
  };

  it('reaches from in front of the structure to behind it, measured along the view', () => {
    for (const [degrees, half] of [[0, 6], [15, 6], [25, 6], [15, 40], [30, 90]]) {
      const corners = cubeCorners(beside(degrees), half);
      const depths = corners.map((corner) => dot(sub(corner, [0, 0, 0]), forward));
      const { near, far } = depthRange([0, 0, 0], forward, corners);
      expect(near, `${degrees}°, ${half * 2} mm`).toBeLessThan(Math.min(...depths));
      expect(far, `${degrees}°, ${half * 2} mm`).toBeGreaterThan(Math.max(...depths));
      // Not much more than the structure: the prism stays a thin slab for the cut.
      expect(far - near).toBeLessThan((Math.max(...depths) - Math.min(...depths)) * 1.2 + 2.1);
    }
    // In front of the eye even when the eye is inside the box of the structure, or the structure lies behind it.
    expect(depthRange([0, 0, 0], forward, cubeCorners([0, 0, 0], 50))).toEqual({ near: 1, far: 55 });
    expect(depthRange([0, 0, 0], forward, cubeCorners([0, 0, 100], 6))).toEqual({ near: 1, far: 2 });
  });

  it('divides a structure near the edge of a wide perspective view', async () => {
    const center = beside(25);
    await openBench({ tumor: box([12, 12, 12], 1, center) });
    const pending = await cutLeftOf(scenePane([0, 0, 0], [0, 0, -100], 1600, 600), center, 60);

    expect(toast.info).not.toHaveBeenCalledWith('The cut does not divide the structure.');
    expect(pending).not.toBeNull();
    // The cut goes through the middle of the cube, so each part is half of it.
    expect(enclosedVolume(pending!.a)! / 12 ** 3).toBeCloseTo(0.5, 2);
    expect(enclosedVolume(pending!.b)! / 12 ** 3).toBeCloseTo(0.5, 2);
  });

  it('takes an outline that ends where it began, and says so when it is too small', async () => {
    const center: Vec3 = [0, 0, -450];
    await openBench({ tumor: box([12, 12, 12], 1, center) });
    const view = scenePane([0, 0, 0], [0, 0, -100]);
    const pending = await cutLeftOf(view, center, 60, true);
    expect(pending).not.toBeNull();
    for (const part of [pending!.a, pending!.b]) expect(enclosedVolume(part)! / 12 ** 3).toBeCloseTo(0.5, 2);

    expect(await cutLeftOf(view, center, 0.5, true)).toBeNull();
    expect(toast.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: 'The outline is too small or crosses itself. Draw it again.' }));
  });

  it('begins nothing with a click, nor with a line that has no length', async () => {
    const center: Vec3 = [0, 0, -450];
    await openBench({ tumor: box([12, 12, 12], 1, center) });
    const split = vi.spyOn(session().geometry, 'splitByPlane');
    const view = scenePane([0, 0, 0], [0, 0, -100]);
    const c = view.project(center);
    for (const method of ['freehand', 'plane'] as const) {
      const cut = choose('cut');
      setOptions('cut', { method });
      cut.down!(view.pixel(c.x, c.y));
      cut.move!(view.pixel(c.x + 4, c.y), 0, 0);
      if (method === 'plane') for (const x of [c.x + 30, c.x + 4]) cut.move!(view.pixel(x, c.y), 0, 0);
      cut.up!(view.pixel(c.x + 4, c.y));
      await idle();
      expect(useCut.getState().pending).toBeNull();
      cut.deactivate!();
    }
    expect(split).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('also when the structure was scaled up by hand', async () => {
    // A cube of 12 mm shown four times as large, straight ahead.
    const center: Vec3 = [0, 0, -450];
    await openBench({ tumor: box([12, 12, 12], 1, [0, 0, 0]) });
    place(currentStage().id, 'tumor', { transform: [4, 0, 0, 0, 0, 4, 0, 0, 0, 0, 4, 0, ...center, 1] });
    const pending = await cutLeftOf(scenePane([0, 0, 0], [0, 0, -100]), center, 200);

    expect(pending).not.toBeNull();
    // The parts are in the coordinates of the structure: half of the cube as it was made.
    expect(enclosedVolume(pending!.a)! / 12 ** 3).toBeCloseTo(0.5, 2);
    expect(enclosedVolume(pending!.b)! / 12 ** 3).toBeCloseTo(0.5, 2);
  });
});

describe('what is drawn beside a structure that was moved', () => {
  /** Where an object is on the screen. The renderer brings only those up to date that say that they were moved. */
  const drawnAt = (object: THREE.Object3D): number[] => {
    new THREE.Scene().add(object).updateMatrixWorld();
    return object.matrixWorld.toArray();
  };
  const aside = translation([40, 0, 0]);

  it('lies where the structure is: the selection, and both parts of a cut before it is applied', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    setView({ mode: 'edit' });
    place(currentStage().id, 'tumor', { transform: aside });
    setSelection(currentStage().objects[0], { mode: 'face', elements: Uint32Array.of(0, 1, 2) });
    expect(drawnAt(live.selection!)).toEqual(aside);

    await previewCut('tumor', { a: icosphere(9, 8), b: icosphere(4, 8) }, editable()!.start);
    const parts = [...live.solids.values(), ...live.glass.values()];
    expect(parts.map(drawnAt)).toEqual([aside, aside]);
    cancelCut();
  });

  it('lies where the shape of a cut was set, and has its size', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    const matrix: Matrix4Elements = [20, 0, 0, 0, 0, 10, 0, 0, 0, 0, 5, 0, 3, 4, 5, 1];
    useCut.setState({ shape: { meshId: 'tumor', matrix } });
    await showShape();
    expect(drawnAt(live.glass.get('cutter')!)).toEqual(matrix);
    moveShape(translation([7, 0, 0]));
    await vi.waitFor(() => expect(drawnAt(live.glass.get('cutter')!)).toEqual(translation([7, 0, 0])));
    useCut.setState({ shape: null });
    await showShape();
    expect(live.glass.get('cutter')).toBeUndefined();
  });
});

describe('moving a structure with the handles', () => {
  it('moves it in the step in which the handle was grabbed', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    const first = addStep('First');
    const other = addStep('Other');
    showStep(first.id);
    setOptions('transform', { target: 'object', pivot: 'center', space: 'anatomical', falloffMm: 0 });
    const transform = choose('transform');
    const view = scenePane([0, 0, 300], [0, 0, 0]);
    const c = view.project([0, 0, 0]);
    expect(transform.down!(view.pixel(c.x, c.y))).toBeUndefined();
    transform.move!(view.pixel(c.x + 40, c.y), 40, 0);
    showStep(other.id);
    transform.up!(view.pixel(c.x + 40, c.y));
    await Promise.resolve();
    expect(shownIn(other.id, 'tumor')!.transform).toEqual(IDENTITY);
    // 40 pixels to the right are some 10 mm at this distance.
    expect(shownIn(first.id, 'tumor')!.transform[12]).toBeGreaterThan(5);
  });
});

describe('the first step, which keeps the anatomy as it was reconstructed', () => {
  const MOVED = { description: 'The first step stays as it is. Undo takes the new step back.' };
  const along = () => planData().stages.map((stage) => stage.objects[0].transform[12]);

  it('is left as it is by the handles and the buttons of Transform, which go on in a step of their own', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    const first = currentStage();
    setOptions('transform', { target: 'object', pivot: 'center', space: 'anatomical', falloffMm: 0 });
    const transform = choose('transform');
    const view = scenePane([0, 0, 300], [0, 0, 0]);
    const c = view.project([0, 0, 0]);
    transform.down!(view.pixel(c.x, c.y));
    transform.move!(view.pixel(c.x + 40, c.y), 40, 0);
    // The picture follows while it is dragged. The plan waits until it is let go.
    expect(planData().stages).toEqual([first]);
    transform.up!(view.pixel(c.x + 40, c.y));
    await idle();
    expect(planData().stages[0]).toBe(first);
    expect(planData().stages.map(({ name, kind }) => [name, kind])).toEqual([[first.name, 'initial'], ['Move Tumor', 'custom']]);
    expect(currentStage()).toBe(planData().stages[1]);
    expect(along()).toEqual([0, expect.closeTo(10, -1)]);
    expect(vi.mocked(toast.info).mock.calls).toEqual([['New step “Move Tumor”', MOVED]]);
    // One step is enough for what follows.
    const [, by] = along();
    await transformBy(translation([3, 0, 0]), 'Move');
    expect(along()).toEqual([0, expect.closeTo(by + 3, 6)]);
    expect(toast.info).toHaveBeenCalledTimes(1);

    undo();
    undo();
    expect(planData().stages).toEqual([first]);
    expect(currentStage()).toBe(planData().stages[0]);
    redo();
    expect(along()).toEqual([0, by]);
  });

  it('is followed by the same step again after undo and redo, and what comes next goes on there', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    setOptions('transform', { target: 'object', falloffMm: 0 });
    await transformBy(translation([5, 0, 0]), 'Move');
    const second = currentStage().id;
    undo();
    expect(currentStage().id).not.toBe(second);
    redo();
    expect(currentStage().id).toBe(second);
    await transformBy(translation([7, 0, 0]), 'Move');
    expect(along()).toEqual([0, 12]);
    // Whoever looked at another step when it was undone goes on looking at that one.
    const third = addStep('Third').id;
    undo();
    undo();
    expect([currentStage().id, along()]).toEqual([second, [0, 5]]);
    redo();
    redo();
    expect(currentStage().id).toBe(third);
    showStep(second);
    changeStage('Edit notes', (stage) => ({ ...stage, notes: 'Mine' }));
    showStep(third);
    undo();
    redo();
    expect(currentStage().id).toBe(third);
  });

  it('opens no step for a movement that leads nowhere', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    const { data } = usePlan.getState().document;
    const transform = choose('transform');
    const view = scenePane([0, 0, 300], [0, 0, 0]);
    for (const target of ['object', 'selection'] as const) {
      setSelection(target === 'object' ? null : currentStage().objects[0], target === 'object' ? null : { mode: 'vertex', elements: Uint32Array.of(0) });
      setOptions('transform', { target, pivot: 'center', space: 'anatomical', falloffMm: 0 });
      // By one of the arrows: too short for a whole millimeter, and back to where it began.
      const at = view.project(transformFrame()!.pivot);
      at.x += 45;
      for (const [dx, ctrl] of [[1, true], [0, false]] as const) {
        expect(transform.down!(view.pixel(at.x, at.y))).toBeUndefined();
        transform.move!(view.pixel(at.x + 30, at.y), 30, 0);
        transform.move!({ ...view.pixel(at.x + dx, at.y), ctrl }, dx - 30, 0);
        transform.up!(view.pixel(at.x + dx, at.y));
        await idle();
        expect(live.objects.has('tumor')).toBe(false);
      }
      await transformBy(IDENTITY, 'Move');
    }
    expect(usePlan.getState().document.data).toBe(data);
    expect(usePlan.getState().past).toEqual([]);
    expect(toast.info).not.toHaveBeenCalled();
  });

  it('gets one step for movements of a region that follow each other quickly', async () => {
    const sphere = icosphere(10, 8);
    const { meshes } = await openBench({ tumor: sphere });
    const top = nearestVertex(sphere, [0, 0, 10]);
    setSelection(currentStage().objects[0], { mode: 'vertex', elements: Uint32Array.of(top) });
    const transform = choose('transform');
    setOptions('transform', { target: 'selection', pivot: 'center', space: 'anatomical', falloffMm: 0 });
    const view = scenePane([0, 0, 300], [0, 0, 10]);
    const c = view.project([0, 0, 10]);
    // Storing takes a moment, as with a large surface.
    let stored: () => void = () => undefined;
    const put = meshes.put.bind(meshes);
    vi.spyOn(meshes, 'put').mockImplementationOnce(async (...given) => {
      await new Promise<void>((resolve) => (stored = resolve));
      return put(...given);
    });
    transform.down!(view.pixel(c.x, c.y));
    transform.move!(view.pixel(c.x + 20, c.y), 20, 0);
    transform.up!(view.pixel(c.x + 20, c.y));
    await vi.waitFor(() => expect(meshes.put).toHaveBeenCalled());
    // The next one would begin with the surface from before the first.
    expect(transform.down!(view.pixel(c.x, c.y))).toBeUndefined();
    transform.move!(view.pixel(c.x, c.y - 20), 0, -20);
    setOptions('transform', { target: 'object' });
    await transformBy(translation([0, 0, 5]), 'Move');
    setOptions('transform', { target: 'selection' });
    const wait = ['Please wait', { description: '“Moving the region” is still running.' }];
    expect(vi.mocked(toast.info).mock.calls).toEqual([wait, wait]);
    stored();
    await idle();
    transform.up!(view.pixel(c.x, c.y - 20));
    await idle();
    expect(planData().stages.map((stage) => stage.operations.length)).toEqual([0, 1]);
    // Now it goes on in the step that is open.
    await transformBy(translation([0, 0, 3]), 'Move');
    expect(planData().stages.map((stage) => stage.operations.length)).toEqual([0, 2]);
    const [x, , z] = vertex(meshes.exact(currentStage().objects[0].version_id)!, top);
    expect([x > 2, z]).toEqual([true, expect.closeTo(13, 1)]);
    setOptions('transform', { target: 'object' });
  });

  it('is left as it is when a region is moved', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    const first = currentStage();
    setOptions('transform', { target: 'selection', falloffMm: 0 });
    setSelection(first.objects[0], { mode: 'vertex', elements: Uint32Array.of(0) });
    await transformBy(translation([0, 0, 2]), 'Move');
    setOptions('transform', { target: 'object' });
    expect(planData().stages.map((stage) => stage.objects[0].version_id === 'tumor-v1')).toEqual([true, false]);
    expect(planData().stages[1].name).toBe('Move region of Tumor');
    undo();
    expect(planData().stages).toEqual([first]);
  });

  it('keeps what an older plan has moved there, and strokes on it that follow each other quickly go on together in the next step', async () => {
    const sphere = icosphere(10, 12);
    const { meshes } = await openBench({ tumor: sphere });
    const first = currentStage();
    place(first.id, 'tumor', { transform: translation([20, 0, 0]) });
    const sculpt = choose('sculpt');
    const view = scenePane([20, 0, 300], [20, 0, 0]);
    setOptions('sculpt', { tool: 'draw', radiusMm: 4, strength: 1 });
    const stroke = (from: Vec3, to: Vec3, end = true) => {
      expect(sculpt.down!(view.at(from))).toBeUndefined();
      sculpt.move!(view.at(to), 0, 0);
      if (end) sculpt.up!(view.at(to));
    };
    stroke([18, 3, 9.3], [20, 3, 9.5]);
    // The second stroke is still being drawn when the first one has opened the step.
    stroke([20, -4, 9.1], [22, -4, 9], false);
    await vi.waitFor(() => expect(planData().stages).toHaveLength(2));
    sculpt.up!(view.at([22, -4, 9]));
    stroke([24, 1, 9.1], [26, 1, 8]);
    await vi.waitFor(() => expect(currentStage().operations).toHaveLength(3));
    expect(toast.error).not.toHaveBeenCalled();
    expect(planData().stages.map((stage) => stage.operations.length)).toEqual([0, 3]);
    expect(shownIn(first.id, 'tumor')).toMatchObject({ version_id: 'tumor-v1', transform: translation([20, 0, 0]) });
    const stored = meshes.exact(currentStage().objects[0].version_id)!;
    const changed = movedVertices(transformMesh(sphere, translation([20, 0, 0])), stored).map((v) => vertex(stored, v));
    expect(Math.max(...changed.map((p) => p[1]))).toBeGreaterThan(4);
    expect(Math.min(...changed.map((p) => p[1]))).toBeLessThan(-5);
    expect(Math.max(...changed.map((p) => p[0]))).toBeGreaterThan(26);
  });

  it('takes corrections, which are about the anatomy itself', async () => {
    await openBench({ tumor: icosphere(10, 12) });
    const sculpt = choose('sculpt');
    const view = scenePane([0, 0, 300], [0, 0, 0]);
    setOptions('sculpt', { tool: 'draw', radiusMm: 4, strength: 1 });
    sculpt.down!(view.at([0, 3, 9.5]));
    sculpt.up!(view.at([0, 3, 9.5]));
    await vi.waitFor(() => expect(currentStage().objects[0].version_id).not.toBe('tumor-v1'));
    expect(planData().stages).toHaveLength(1);
    expect(toast.info).not.toHaveBeenCalled();
  });
});
