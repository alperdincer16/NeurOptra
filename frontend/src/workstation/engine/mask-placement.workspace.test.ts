import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Case, Segmentation, Series, Vec3 } from '@/lib/api/types';
import { MaskStore } from '../session';
import { useCase } from '../state/case';
import { openWorkspace } from '../state/workspace';
import type { Gpu } from './gpu';
import { gridOf, textureFromWorld } from './volume';

/**
 * The open workstation as far as it needs no browser: the real state and the real store of the masks, with stand-ins
 * for the server, for the graphics card and for the page.
 */
const stand = vi.hoisted(() => ({ session: null as unknown, loaded: null as unknown }));
vi.mock('@/lib/api/client', async (original) => {
  // The server of this test: nothing was remembered about the layout, and every other request fails.
  const answers: Partial<Record<string, () => Promise<unknown>>> = {
    'cases.workspace': () => Promise.resolve({}),
    'cases.saveWorkspace': () => Promise.resolve(),
  };
  const group = (name: string) => new Proxy({}, {
    get: (_target, call) => answers[`${name}.${String(call)}`] ?? (() => Promise.reject(new Error(`This test has no answer for ${name}.${String(call)}.`))),
  });
  return { ...(await original<typeof import('@/lib/api/client')>()), api: new Proxy({}, { get: (_target, name) => group(String(name)) }) };
});
vi.mock('../session', async (original) => ({
  ...(await original<typeof import('../session')>()),
  openSession: () => stand.session,
  closeSession: () => undefined,
  session: () => stand.session,
  hasSession: () => stand.session !== null,
}));
vi.mock('../state/case', async (original) => {
  const real = await original<typeof import('../state/case')>();
  return { ...real, loadCase: () => Promise.resolve(real.useCase.setState(stand.loaded as never)) };
});
// A page that listens to nothing; timers and the like are those of the test.
const page = { addEventListener: () => undefined, removeEventListener: () => undefined };
vi.stubGlobal('document', { ...page, visibilityState: 'visible' });
vi.stubGlobal('requestAnimationFrame', (draw: () => void) => setTimeout(draw, 16));
vi.stubGlobal('window', Object.assign(Object.create(globalThis) as object, page, { history: { state: null }, location: { href: 'https://neuroptra.test/cases/case/workstation' } }));

const I4 = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
/** An accepted registration: the server rewrites to_world, here 12 mm to the right and 5 mm up. */
const MOVED = [[1, 0, 0, 12], [0, 1, 0, 0], [0, 0, 1, 5], [0, 0, 0, 1]];
const series = (id: string, to_world = I4): Series => ({
  id, description: id, dims: [8, 8, 4] as Vec3, spacing: [1, 1, 5] as Vec3, frames: 1,
  affine: [[1, 0, 0, -4], [0, 1, 0, -4], [0, 0, 5, -10], [0, 0, 0, 1]],
  to_world, window: { center: 500, width: 1000 }, intensity: { min: 0, max: 1000, p01: 0, p50: 100, p99: 900 },
}) as unknown as Series;
/** Never painted: such a mask starts empty without asking the server. */
const empty = (id: string, seriesId: string) => ({ id, series_id: seriesId, name: id, version: 1, voxel_count: 0 }) as unknown as Segmentation;

/** A graphics context that takes every call and keeps nothing. */
function quietGpu(): Gpu {
  const gl = new Proxy({} as Record<string, unknown>, { get: (_target, key) => (typeof key === 'string' && /^[A-Z_0-9]+$/.test(key) ? key : () => undefined) });
  const renderer = { initTexture() {}, properties: { get: () => ({ __webglTexture: {} }) }, state: { bindTexture() {}, unbindTexture() {} } };
  return { gl, renderer } as unknown as Gpu;
}

let close: () => Promise<void> = () => Promise.resolve();
/** Opens a case with a T1 and a T2, each with a mask that holds a stroke. */
async function open() {
  const masks = new MaskStore(quietGpu(), new AbortController().signal);
  const forgotten: string[] = [];
  const quiet = { subscribe: () => () => undefined };
  const drop = (id: string) => forgotten.push(id);
  stand.session = { masks, images: { ...quiet, forget: drop, place: (at: Series) => drop(at.id) }, meshes: { ...quiet, release: () => undefined }, graphics: quiet };
  const all = [series('T1'), series('T2')];
  stand.loaded = {
    status: 'ready', readOnly: false, case: { id: 'case', region: 'cranial', reference_series_id: 'T1' } as unknown as Case,
    series: all, segmentations: [empty('edema', 'T1'), empty('tumor', 'T2')],
  };
  close = await openWorkspace('case', null, 'editor', new AbortController().signal);
  // Otherwise nothing below is connected, and this says why.
  expect(useCase.getState()).toMatchObject({ status: 'ready', error: null });
  for (const [mask, at] of [['edema', all[0]], ['tumor', all[1]]] as const) {
    await masks.load(empty(mask, at.id), at);
    masks.volumeFor(at).paint(mask, { min: [2, 2, 1], max: [5, 4, 3] }, true, () => true);
  }
  return { masks, forgotten, all };
}

afterEach(async () => {
  await close();
  close = () => Promise.resolve();
  stand.session = null;
});

describe('masks while the workstation is open', () => {
  it('move with a series that got another place, with the strokes that are not stored yet', async () => {
    const { masks, forgotten, all } = await open();
    const volume = masks.volumes.get('T2')!;
    const other = [...masks.volumes.get('T1')!.fromWorld.elements];
    const redrawn = vi.fn();
    masks.subscribe(redrawn);

    // What a finished job brings: the same series, placed anew.
    const moved = series('T2', MOVED);
    useCase.setState({ series: [all[0], moved] });

    // The image is loaded again, and the masks stay and lie where the image lies.
    expect(forgotten).toEqual(['T2']);
    expect(masks.volumes.get('T2')).toBe(volume);
    expect(volume.fromWorld.elements).toEqual(textureFromWorld(gridOf(moved)));
    expect(volume.count('tumor')).toBe(12);
    expect(masks.loadedVersion('tumor')).toBe(1);
    expect(redrawn).toHaveBeenCalled();
    // The series that stayed is left alone.
    expect(masks.volumes.get('T1')!.fromWorld.elements).toEqual(other);
    expect(masks.volumes.get('T1')!.count('edema')).toBe(12);
  });

  it('go with a series that was deleted', async () => {
    const { masks, forgotten, all } = await open();
    const dispose = vi.spyOn(masks.volumes.get('T2')!, 'dispose');

    useCase.setState({ series: [all[0]], segmentations: [empty('edema', 'T1')] });

    expect(forgotten).toEqual(['T2']);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(masks.volumes.has('T2')).toBe(false);
    expect(masks.loadedVersion('tumor')).toBeNull();
    expect(masks.volumes.get('T1')!.count('edema')).toBe(12);
  });

  it('stay as they are when the list of series comes again unchanged', async () => {
    const { masks, forgotten, all } = await open();
    const elements = [...masks.volumes.get('T2')!.fromWorld.elements];

    useCase.setState({ series: all.map((s) => ({ ...s })) });

    expect(forgotten).toEqual([]);
    expect(masks.volumes.get('T2')!.fromWorld.elements).toEqual(elements);
    expect(masks.volumes.get('T2')!.count('tumor')).toBe(12);
  });
});
