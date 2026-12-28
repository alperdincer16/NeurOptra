import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Matrix4Elements, MeshVersion, Segmentation, Series } from '@/lib/api/types';
import { decodeMesh, encodeMesh } from '@/lib/geometry/codec';
import { GeometryError } from '@/lib/geometry/contract';
import { enclosedVolume } from '@/lib/geometry/measure';
import { boundsOf, transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { CallStopped } from '@/lib/geometry/rpc';
import { box, flipped, icosphere, sheet } from '@/lib/geometry/testing/shapes';
import { formatMm } from '@/lib/format';
import { IDENTITY, translation } from '@/lib/vec';
import { session } from '../session';
import { useCase } from './case';
import { setSelection } from './edit';
import { addStep, openBench, place, shownIn, showStep } from './edit.fixtures';
import { combineMeshes, extrudeRegion, mergeMeshes, smoothMesh, surfaceToMask, thickenMesh } from './mesh-tools';
import { changeStage, currentStage, usePlan } from './plan';
import { setView } from './view';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});
// Nothing is stored on a server here.
vi.mock('./sync', async (original) => ({ ...(await original<typeof import('./sync')>()), hasUnsaved: () => false, save: () => Promise.resolve() }));

const CHANGED = 'The structure was changed while the tool was running. Try again.';
const sized = (factor: number): Matrix4Elements => [factor, 0, 0, 0, 0, factor, 0, 0, 0, 0, factor, 0, 0, 0, 0, 1];
const volume = (mesh: MeshData): number => enclosedVolume(mesh)!;
const stored = (stageId: string, meshId: string): MeshData => session().meshes.exact(shownIn(stageId, meshId)!.version_id)!;
/** Holds back one function of the geometry engine until `release` is called. */
function held(name: 'smooth' | 'boolean') {
  const engine = session().geometry as unknown as Record<string, (...args: unknown[]) => Promise<MeshData>>;
  const real = engine[name];
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const spy = vi.spyOn(engine, name).mockImplementation(async (...args) => {
    await gate;
    return real(...args);
  });
  return { release, started: () => vi.waitFor(() => expect(spy).toHaveBeenCalled()) };
}

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});

describe('panel tools on a structure that was scaled by hand', () => {
  it('thicken by the millimeters that were asked for', async () => {
    await openBench({ flap: sheet(20, 20, 8, 8) });
    const stage = currentStage();
    place(stage.id, 'flap', { transform: sized(1.5) });
    await thickenMesh(2);

    expect(shownIn(stage.id, 'flap')!.transform).toEqual(IDENTITY);
    const { min, max } = boundsOf(stored(stage.id, 'flap'));
    expect(max[0] - min[0]).toBeCloseTo(30, 3);
    expect(max[2] - min[2]).toBeCloseTo(2, 3);
    expect(toast.success).toHaveBeenCalledWith('Thicken finished', { description: '2.0 mm thick, towards the inside.' });
  });

  it('extrude by the millimeters that were asked for', async () => {
    const cube = box([10, 10, 10], 2);
    await openBench({ bone: cube });
    const stage = currentStage();
    place(stage.id, 'bone', { transform: sized(1.5) });
    const top = Array.from({ length: cube.indices.length / 3 }, (_, t) => t).filter((t) => [0, 1, 2].every((k) => cube.positions[cube.indices[t * 3 + k] * 3 + 2] > 4.99));
    expect(top.length).toBeGreaterThan(0);
    setSelection(shownIn(stage.id, 'bone')!, { mode: 'face', elements: Uint32Array.from(top) });
    await extrudeRegion(2);

    const { min, max } = boundsOf(stored(stage.id, 'bone'));
    expect(min[2]).toBeCloseTo(-7.5, 3);
    expect(max[2]).toBeCloseTo(9.5, 3);
  });

  it('report how far the surface moved in the world', async () => {
    const cube = box([10, 10, 10], 4);
    await openBench({ tumor: cube });
    const stage = currentStage();
    place(stage.id, 'tumor', { transform: sized(2) });
    await smoothMesh('laplacian', 1, 0.5);

    const moved = (await session().geometry.deviation(stored(stage.id, 'tumor'), transformMesh(cube, sized(2)))).maxMm;
    // More than the tolerance of 1 mm in the world, less than that in the coordinates of the structure.
    expect(moved).toBeGreaterThan(1);
    expect(moved).toBeLessThan(2);
    expect(toast.warn).toHaveBeenCalledWith('Smooth: check the result', expect.objectContaining({ description: `The surface moved by up to ${formatMm(moved)}. That is more than 1 mm. Compare it with the images or undo.` }));
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('combining with a structure that is hidden and was never loaded', () => {
  const brain = icosphere(10, 12);
  const lobe = icosphere(6, 12, [8, 0, 0]);

  it('subtracts it', async () => {
    await openBench({ brain, lobe: null });
    const stage = currentStage();
    const fetch = vi.spyOn(api.meshes, 'geometry').mockImplementation(() => Promise.resolve(encodeMesh(lobe).buffer as ArrayBuffer));
    await combineMeshes('lobe', 'subtract');

    expect(toast.error).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith('lobe-v1', 0, expect.anything());
    const expected = volume(await session().geometry.boolean(brain, lobe, 'subtract'));
    expect(expected).toBeLessThan(volume(brain) - 300);
    expect(volume(stored(stage.id, 'brain'))).toBeCloseTo(expected, 3);
  });

  it('subtracts it where the step shows the two', async () => {
    await openBench({ brain, lobe: null });
    const stage = currentStage();
    place(stage.id, 'brain', { transform: sized(1.5) });
    place(stage.id, 'lobe', { transform: translation([4, 0, 0]) });
    vi.spyOn(api.meshes, 'geometry').mockImplementation(() => Promise.resolve(encodeMesh(lobe).buffer as ArrayBuffer));
    await combineMeshes('lobe', 'subtract');

    expect(toast.error).not.toHaveBeenCalled();
    const expected = volume(await session().geometry.boolean(transformMesh(brain, sized(1.5)), transformMesh(lobe, translation([4, 0, 0])), 'subtract'));
    expect(volume(stored(stage.id, 'brain'))).toBeCloseTo(expected, 2);
    expect(shownIn(stage.id, 'brain')!.transform).toEqual(IDENTITY);
  });

  it('merges it', async () => {
    const nodule = icosphere(3, 8, [20, 0, 0]);
    await openBench({ brain, nodule: null });
    const stage = currentStage();
    vi.spyOn(api.meshes, 'geometry').mockImplementation(() => Promise.resolve(encodeMesh(nodule).buffer as ArrayBuffer));
    await mergeMeshes('nodule');

    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warn).not.toHaveBeenCalled();
    expect(shownIn(stage.id, 'nodule')).toBeUndefined();
    expect(volume(stored(stage.id, 'brain'))).toBeCloseTo(volume(brain) + volume(nodule), 2);
  });
});

describe('merging two structures into one', () => {
  const tumor = icosphere(10, 12);

  it('is refused for solids that overlap, because their volume would count what they share twice', async () => {
    const core = icosphere(5, 12, [2, 0, 0]);
    await openBench({ tumor, core });
    const stage = currentStage();
    await mergeMeshes('core');

    expect(toast.warn).toHaveBeenCalledWith('Core and Tumor overlap', expect.objectContaining({
      description: expect.stringMatching(/^They share 0\.5\d mL\. Merged, that part would count twice in the volume\. Unite them instead\.$/) as string,
      action: expect.objectContaining({ label: 'Unite' }) as object,
    }));
    // Nothing was changed.
    expect(stage.operations).toHaveLength(0);
    expect(currentStage().operations).toHaveLength(0);
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-v1');
    expect(shownIn(stage.id, 'core')!.version_id).toBe('core-v1');

    // The offer unites them: the volume is that of the outer one.
    vi.mocked(toast.warn).mock.calls[0][1]!.action!.run();
    await vi.waitFor(() => expect(shownIn(stage.id, 'tumor')!.version_id).not.toBe('tumor-v1'));
    expect(toast.error).not.toHaveBeenCalled();
    expect(volume(stored(stage.id, 'tumor'))).toBeCloseTo(volume(tumor), 1);
  });

  it('says how much two solids share that overlap in part', async () => {
    await openBench({ tumor, other: icosphere(10, 12, [15, 0, 0]) });
    await mergeMeshes('other');
    // Two spheres of 10 mm, 15 mm apart, share a lens of 0.36 mL.
    expect(toast.warn).toHaveBeenCalledWith('Other and Tumor overlap', expect.objectContaining({ description: expect.stringMatching(/^They share 0\.3\d mL\./) as string }));
    expect(currentStage().operations).toHaveLength(0);
  });

  it('keeps both volumes when the solids lie apart', async () => {
    const nodule = icosphere(3, 8, [20, 0, 0]);
    await openBench({ tumor, nodule });
    const stage = currentStage();
    await mergeMeshes('nodule');
    expect(toast.warn).not.toHaveBeenCalled();
    expect(shownIn(stage.id, 'nodule')).toBeUndefined();
    expect(volume(stored(stage.id, 'tumor'))).toBeCloseTo(volume(tumor) + volume(nodule), 2);
  });

  it('takes a cavity out of the volume: a closed surface that faces inwards', async () => {
    const cavity = flipped(icosphere(4, 8));
    await openBench({ tumor, cavity });
    const stage = currentStage();
    await mergeMeshes('cavity');
    expect(toast.warn).not.toHaveBeenCalled();
    expect(volume(stored(stage.id, 'tumor'))).toBeCloseTo(volume(tumor) - volume(cavity), 2);
  });

  it('merges where the step shows the two, and looks for the overlap there', async () => {
    // Apart as they were made, but moved into each other by hand.
    const nodule = icosphere(3, 8, [20, 0, 0]);
    await openBench({ tumor, nodule });
    place(currentStage().id, 'nodule', { transform: translation([-12, 0, 0]) });
    await mergeMeshes('nodule');
    expect(toast.warn).toHaveBeenCalledWith('Nodule and Tumor overlap', expect.anything());
    expect(currentStage().operations).toHaveLength(0);
  });

  it('merges with a warning when it cannot be told whether the solids overlap', async () => {
    const nodule = icosphere(3, 8, [20, 0, 0]);
    await openBench({ tumor, nodule });
    const stage = currentStage();
    vi.spyOn(session().geometry, 'boolean').mockRejectedValue(new GeometryError('not_solid', 'The surface is not a closed solid.'));
    await mergeMeshes('nodule');
    expect(shownIn(stage.id, 'nodule')).toBeUndefined();
    expect(toast.warn).toHaveBeenCalledWith('Check the volume', expect.objectContaining({ description: 'It could not be told whether Nodule and Tumor overlap. If they do, the volume counts what they share twice.' }));
  });

  it('is refused when one of the two changed while it was computed', async () => {
    const nodule = icosphere(3, 8, [20, 0, 0]);
    const { meshes } = await openBench({ tumor, nodule });
    const stage = currentStage();
    const real = session().geometry.merge;
    vi.spyOn(session().geometry, 'merge').mockImplementation(async (parts) => {
      await meshes.put('nodule-other', icosphere(2, 8, [20, 0, 0]));
      place(stage.id, 'nodule', { version_id: 'nodule-other' });
      return real(parts);
    });
    await mergeMeshes('nodule');
    expect(toast.error).toHaveBeenCalledWith('Merging did not work', expect.objectContaining({ message: CHANGED }));
    expect(shownIn(stage.id, 'nodule')!.version_id).toBe('nodule-other');
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-v1');
  });
});

describe('a panel tool that is still computing', () => {
  const tumor = icosphere(10, 8);

  it('writes its result into the step it was started in when another step is chosen meanwhile', async () => {
    const { meshes } = await openBench({ tumor });
    const anatomy = currentStage();
    const surgery = addStep('Resection');
    // In the second step most of the tumor has been taken out.
    await meshes.put('tumor-resected', icosphere(3, 8));
    place(surgery.id, 'tumor', { version_id: 'tumor-resected' });
    showStep(anatomy.id);

    const smooth = held('smooth');
    const running = smoothMesh('taubin', 5, 0.5);
    await smooth.started();
    showStep(surgery.id);
    smooth.release();
    await running;

    expect(shownIn(surgery.id, 'tumor')!.version_id).toBe('tumor-resected');
    expect(shownIn(anatomy.id, 'tumor')!.version_id).not.toBe('tumor-v1');
    expect(toast.info).toHaveBeenCalledWith(`The change was made in “${anatomy.name}”`, { description: 'That is the step the tool was started in.' });
  });

  it('is refused when the structure was changed meanwhile, as by undo', async () => {
    const { meshes } = await openBench({ tumor });
    const stage = currentStage();
    const smooth = held('smooth');
    const running = smoothMesh('taubin', 5, 0.5);
    await smooth.started();
    await meshes.put('tumor-other', icosphere(9, 8));
    place(stage.id, 'tumor', { version_id: 'tumor-other' });
    smooth.release();
    await running;

    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-other');
    expect(toast.error).toHaveBeenCalledWith('Smoothing did not work', expect.objectContaining({ message: CHANGED }));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warn).not.toHaveBeenCalled();
  });

  it('does not report success when the structure was taken out of the step meanwhile', async () => {
    await openBench({ tumor });
    const smooth = held('smooth');
    const running = smoothMesh('taubin', 5, 0.5);
    await smooth.started();
    changeStage('Remove', (stage) => ({ ...stage, objects: stage.objects.filter((o) => o.mesh_id !== 'tumor') }));
    smooth.release();
    await running;

    expect(toast.error).toHaveBeenCalledWith('Smoothing did not work', expect.objectContaining({ message: CHANGED }));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warn).not.toHaveBeenCalled();
  });

  it('is refused when the second structure of a combination was moved meanwhile', async () => {
    await openBench({ tumor, other: icosphere(6, 8, [8, 0, 0]) });
    const stage = currentStage();
    const combine = held('boolean');
    const running = combineMeshes('other', 'subtract');
    await combine.started();
    place(stage.id, 'other', { transform: translation([0, 5, 0]) });
    combine.release();
    await running;

    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-v1');
    expect(toast.error).toHaveBeenCalledWith('Combining did not work', expect.objectContaining({ message: CHANGED }));
  });

  it('changes nothing and says so when it was stopped', async () => {
    await openBench({ tumor });
    const stage = currentStage();
    vi.spyOn(session().geometry, 'smooth').mockRejectedValue(new CallStopped());
    await smoothMesh('taubin', 5, 0.5);

    expect(toast.info).toHaveBeenCalledWith('Smoothing was stopped', { description: 'Nothing was changed.' });
    expect(toast.error).not.toHaveBeenCalled();
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-v1');
  });
});

describe('a mask from a surface', () => {
  const tumor = icosphere(10, 8);
  const open = async () => {
    await openBench({ tumor });
    useCase.setState({ series: [{ id: 'series-1', description: 'T1' } as Series] });
    setView({ seriesId: 'series-1' });
    usePlan.setState({ meta: { ...usePlan.getState().meta, id: 'plan-1' } });
    return {
      addVersion: vi.spyOn(api.meshes, 'addVersion').mockResolvedValue({ id: 'tumor-v2' } as MeshVersion),
      voxelize: vi.spyOn(api.meshes, 'voxelize').mockResolvedValue({ id: 'mask-1', name: 'Tumor (from surface)' } as Segmentation),
    };
  };

  it('is made where the step shows a structure that was moved by hand', async () => {
    const { addVersion, voxelize } = await open();
    const stage = currentStage();
    place(stage.id, 'tumor', { transform: translation([8, 0, 0]) });
    await surfaceToMask();

    // The server gets the surface at its place in the step, as a simulated version of this plan.
    expect(addVersion).toHaveBeenCalledWith('tumor', { kind: 'simulated', label: `Position in “${stage.name}”`, plan_id: 'plan-1', parent_version_id: 'tumor-v1' }, expect.anything());
    const { min, max } = boundsOf(decodeMesh(addVersion.mock.calls[0][2]));
    expect((min[0] + max[0]) / 2).toBeCloseTo(8, 3);
    expect(max[0] - min[0]).toBeCloseTo(20, 1);
    expect(voxelize).toHaveBeenCalledWith('tumor', { series_id: 'series-1', version_id: 'tumor-v2', name: 'Tumor (from surface)' });
    expect(toast.success).toHaveBeenCalledWith('Mask created', { description: '“Tumor (from surface)” on T1, where the structure was moved to. You find it in Segment mode.' });
    // The step keeps the structure and its position as they were.
    expect(shownIn(stage.id, 'tumor')).toMatchObject({ version_id: 'tumor-v1', transform: translation([8, 0, 0]) });
  });

  it('is made from the stored surface when the structure lies where it was made', async () => {
    const { addVersion, voxelize } = await open();
    await surfaceToMask();
    expect(addVersion).not.toHaveBeenCalled();
    expect(voxelize).toHaveBeenCalledWith('tumor', { series_id: 'series-1', version_id: 'tumor-v1', name: 'Tumor (from surface)' });
    expect(toast.success).toHaveBeenCalledWith('Mask created', { description: '“Tumor (from surface)” on T1. You find it in Segment mode.' });
  });

  it('is refused for a moved structure as long as the plan is not stored', async () => {
    const { addVersion, voxelize } = await open();
    usePlan.setState({ meta: { ...usePlan.getState().meta, id: null } });
    place(currentStage().id, 'tumor', { transform: translation([8, 0, 0]) });
    await surfaceToMask();
    expect(toast.error).toHaveBeenCalledWith('Creating the mask did not work', expect.objectContaining({ message: 'The plan has to be saved first. Check the connection and try again.' }));
    expect(addVersion).not.toHaveBeenCalled();
    expect(voxelize).not.toHaveBeenCalled();
  });
});
