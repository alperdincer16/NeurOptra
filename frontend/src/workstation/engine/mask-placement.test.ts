import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api/client';
import type { Segmentation, Series, Vec3 } from '@/lib/api/types';
import { ImageStore, MaskStore } from '../session';
import type { Gpu } from './gpu';
import { gridCorners, gridOf, textureFromWorld } from './volume';

const I4 = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
const series = (id: string, to_world = I4): Series => ({
  id, dims: [8, 8, 4] as Vec3, spacing: [1, 1, 5] as Vec3, frames: 1, dtype: 'int16', intensity: { min: 0, max: 100, p01: 0, p50: 10, p99: 90 },
  affine: [[1, 0, 0, -4], [0, 1, 0, -4], [0, 0, 5, -10], [0, 0, 0, 1]],
  to_world,
}) as unknown as Series;
/** Never painted: such a mask starts empty without asking the server. */
const empty = (id: string, seriesId: string) => ({ id, series_id: seriesId, version: 1, voxel_count: 0 }) as unknown as Segmentation;

/** A graphics context that takes every call and keeps nothing. */
function quietGpu(): Gpu {
  const gl = new Proxy({} as Record<string, unknown>, {
    get: (_target, key) => (typeof key === 'string' && /^[A-Z_0-9]+$/.test(key) ? key : key === 'getError' ? () => 'NO_ERROR' : () => undefined),
  });
  const renderer = { initTexture() {}, properties: { get: () => ({ __webglTexture: {} }) }, state: { bindTexture() {}, unbindTexture() {} } };
  return { gl, renderer } as unknown as Gpu;
}

/** An accepted registration: the server rewrites to_world, here 12 mm to the right and 5 mm up. */
const MOVED = [[1, 0, 0, 12], [0, 1, 0, 0], [0, 0, 1, 5], [0, 0, 0, 1]];

describe('masks of a series that gets another place in the world', () => {
  it('move with their series and keep what was painted', async () => {
    const store = new MaskStore(quietGpu(), new AbortController().signal);
    const before = series('T2');
    await store.load(empty('tumor', 'T2'), before);
    const volume = store.volumeFor(before);
    // A stroke that is not saved yet.
    volume.paint('tumor', { min: [2, 2, 1], max: [5, 4, 3] }, true, () => true);
    const painted = volume.read('tumor');
    const changes = vi.fn();
    store.subscribe(changes);

    const after = series('T2', MOVED);
    store.place(after);

    expect(store.volumeFor(after)).toBe(volume);
    expect(volume.fromWorld.elements).toEqual(textureFromWorld(gridOf(after)));
    expect(gridCorners(volume.grid)).toEqual(gridCorners(gridOf(after)));
    expect(volume.read('tumor')).toEqual(painted);
    expect(volume.count('tumor')).toBe(12);
    expect(store.loadedVersion('tumor')).toBe(1);
    // The slices are drawn again.
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('leaves the masks of other series where they are', async () => {
    const store = new MaskStore(quietGpu(), new AbortController().signal);
    await store.load(empty('edema', 'T1'), series('T1'));
    const other = store.volumeFor(series('T1'));
    const elements = [...other.fromWorld.elements];
    store.place(series('T2', MOVED)); // no masks of this series are loaded
    expect(other.fromWorld.elements).toEqual(elements);
    expect(store.volumes.has('T2')).toBe(false);
  });

  it('lets go of the masks of a series that was deleted', async () => {
    const store = new MaskStore(quietGpu(), new AbortController().signal);
    await store.load(empty('tumor', 'T2'), series('T2'));
    await store.load(empty('edema', 'T1'), series('T1'));
    const dispose = vi.spyOn(store.volumeFor(series('T2')), 'dispose');
    store.forget('T2');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(store.volumes.has('T2')).toBe(false);
    expect(store.loadedVersion('tumor')).toBeNull();
    expect(store.loadedVersion('edema')).toBe(1);
  });
});

/** An answer of the server that arrives when the test says so. */
function later<T>(value: T) {
  let arrive = () => undefined as void;
  const answer = new Promise<T>((resolve) => (arrive = () => resolve(value)));
  return { answer, arrive };
}

describe('a series that gets another place while its data is on the way', () => {
  afterEach(() => vi.restoreAllMocks());

  it('the image arrives at the new place', async () => {
    const store = new ImageStore(quietGpu(), new AbortController().signal);
    const { answer, arrive } = later(new Int16Array(8 * 8 * 4).buffer);
    vi.spyOn(api.series, 'volume').mockReturnValue(answer as never);
    const loading = store.load(series('T2'));
    store.place(series('T2', MOVED));
    arrive();
    await loading;
    const image = store.peek('T2')!;
    expect(image.volume.grid).toEqual(gridOf(series('T2', MOVED)));
    expect(image.texture.fromWorld.elements).toEqual(textureFromWorld(gridOf(series('T2', MOVED))));
  });

  it('an image that is loaded is loaded again, from the series as it is then', async () => {
    const store = new ImageStore(quietGpu(), new AbortController().signal);
    const asked = vi.spyOn(api.series, 'volume').mockImplementation((() => Promise.resolve(new Int16Array(8 * 8 * 4).buffer)) as never);
    await store.load(series('T2'));
    await store.load(series('T1'));
    store.place(series('T2', MOVED));
    expect(store.peek('T2')).toBeNull();
    expect(store.peek('T1')).not.toBeNull();
    // Later moves are not mixed up with this one.
    await store.load(series('T2', MOVED));
    store.place(series('T2'));
    await store.load(series('T2'));
    expect(store.peek('T2')!.volume.grid).toEqual(gridOf(series('T2')));
    expect(asked).toHaveBeenCalledTimes(4);
  });

  it('its first mask arrives at the new place', async () => {
    const store = new MaskStore(quietGpu(), new AbortController().signal);
    const mask = new Uint8Array(8 * 8 * 4);
    mask[100] = 1;
    const { answer, arrive } = later(mask);
    vi.spyOn(api.segmentations, 'mask').mockReturnValue(answer as never);
    const loading = store.load({ ...empty('tumor', 'T2'), voxel_count: 1 }, series('T2'));
    store.place(series('T2', MOVED));
    expect(store.volumes.has('T2')).toBe(false);
    arrive();
    await loading;
    const volume = store.volumes.get('T2')!;
    expect(volume.count('tumor')).toBe(1);
    expect(volume.fromWorld.elements).toEqual(textureFromWorld(gridOf(series('T2', MOVED))));
  });
});
