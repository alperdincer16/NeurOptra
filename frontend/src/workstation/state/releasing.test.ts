import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GeometryClient } from '@/lib/geometry/client';
import { decodeMesh, encodeMesh } from '@/lib/geometry/codec';
import { prepareMesh } from '../engine/mesh-prep';
import { sphereMesh } from '../engine/shapes';
import { MeshStore } from '../session';
import { startReleasing } from './plan';

const cleaner = vi.hoisted(() => ({ release: vi.fn() }));
vi.mock('../session', async (original) => ({ ...(await original<typeof import('../session')>()), session: () => ({ meshes: cleaner }) }));

/** The worker's functions, called directly. */
const background = {
  prepareMesh: async (mesh: Parameters<typeof prepareMesh>[0]) => prepareMesh(mesh),
  encode: async (mesh: Parameters<typeof encodeMesh>[0]) => encodeMesh(mesh),
  decode: async (bytes: ArrayBuffer) => decodeMesh(bytes),
} as unknown as GeometryClient;
const IDLE_MS = 5 * 60_000;

describe('surfaces that nothing refers to yet', () => {
  let now = 0;
  beforeEach(() => {
    now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
  });
  afterEach(() => vi.restoreAllMocks());

  /** A store so small that the first surface is packed away as soon as a second one arrives. */
  async function packed(): Promise<{ store: MeshStore; first: ReturnType<typeof sphereMesh> }> {
    const store = new MeshStore(background, new AbortController().signal, 1);
    const first = sphereMesh([1, 2, 3], 10);
    await store.put('local-a', first);
    now = 60_000;
    await store.put('local-b', sphereMesh([0, 0, 0], 5));
    // Packing runs in the background and takes as long as the machine needs.
    await vi.waitFor(() => expect(store.exact('local-a')).toBeNull(), { timeout: 10_000 });
    return { store, first };
  }

  it('stay for a while also when they are packed away: a computation may still hold them', async () => {
    const { store, first } = await packed();
    // The clean-up comes by a minute later. The step that will show the surface is not written yet.
    now = 120_000;
    store.release(() => true, IDLE_MS);
    const data = await store.data('local-a');
    expect(data.positions).toEqual(first.positions);
    expect(data.indices).toEqual(first.indices);
  });

  it('go once they have rested long enough', async () => {
    const { store } = await packed();
    now = IDLE_MS + 1;
    store.release(() => true, IDLE_MS);
    await expect(store.data('local-a')).rejects.toThrow(/no longer in memory/);
    // The other one was used later.
    expect(store.exact('local-b')).not.toBeNull();
  });

  it('stay as long as something refers to them', async () => {
    const { store, first } = await packed();
    now = 10 * IDLE_MS;
    store.release((id) => id !== 'local-a', IDLE_MS);
    expect((await store.data('local-a')).positions).toEqual(first.positions);
  });
});

describe('the clean-up of surfaces', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    cleaner.release.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('waits while a computation is running', () => {
    let working = true;
    const stop = startReleasing(() => working);
    vi.advanceTimersByTime(3 * 60_000);
    expect(cleaner.release).not.toHaveBeenCalled();
    working = false;
    vi.advanceTimersByTime(60_000);
    expect(cleaner.release).toHaveBeenCalledTimes(1);
    expect(cleaner.release.mock.calls[0][1]).toBe(IDLE_MS);
    stop();
    vi.advanceTimersByTime(10 * 60_000);
    expect(cleaner.release).toHaveBeenCalledTimes(1);
  });

  it('comes by every minute otherwise', () => {
    const stop = startReleasing();
    vi.advanceTimersByTime(3 * 60_000);
    expect(cleaner.release).toHaveBeenCalledTimes(3);
    stop();
  });
});
