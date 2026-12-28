import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GeometryClient } from '@/lib/geometry/client';
import { decodeMesh, encodeMesh } from '@/lib/geometry/codec';
import { prepareMesh } from './engine/mesh-prep';
import { sphereMesh } from './engine/shapes';
import { MeshStore } from './session';

/** The worker's functions, called directly. */
const background = {
  prepareMesh: async (mesh: Parameters<typeof prepareMesh>[0]) => prepareMesh(mesh),
  encode: async (mesh: Parameters<typeof encodeMesh>[0]) => encodeMesh(mesh),
  decode: async (bytes: ArrayBuffer) => decodeMesh(bytes),
} as unknown as GeometryClient;

describe('surfaces in memory', () => {
  let now = 0;
  beforeEach(() => {
    now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
  });
  afterEach(() => vi.restoreAllMocks());
  const settled = () => new Promise((resolve) => setTimeout(resolve, 60));

  it('packs local versions that are not shown and brings them back unchanged', async () => {
    const store = new MeshStore(background, new AbortController().signal, 1);
    const first = sphereMesh([1, 2, 3], 10);
    await store.put('local-a', first);
    now = 60_000;
    await store.put('local-b', sphereMesh([0, 0, 0], 5));
    // Packing runs in the background and takes as long as the machine needs.
    await vi.waitFor(() => expect(store.exact('local-a')).toBeNull(), { timeout: 10_000 });
    expect(store.exact('local-b')).not.toBeNull();
    // Both ways to ask for it work, also at the same time.
    const [data, again] = await Promise.all([store.data('local-a'), store.load({ id: 'local-a', triangle_count: 0 })]);
    expect(again).toBe(data);
    expect(data.positions).toEqual(first.positions);
    expect(data.indices).toEqual(first.indices);
    expect(store.peek('local-a')).not.toBeNull();
  });

  it('keeps what was shown again while it was being packed', async () => {
    const store = new MeshStore(background, new AbortController().signal, 1);
    await store.put('local-a', sphereMesh([0, 0, 0], 10));
    now = 60_000;
    await store.put('local-b', sphereMesh([0, 0, 0], 5));
    now = 60_010;
    store.peek('local-a');
    await settled();
    expect(store.exact('local-a')).not.toBeNull();
  });

  it('releases only local versions that nothing refers to and that rested long enough', async () => {
    const store = new MeshStore(background, new AbortController().signal);
    for (const id of ['local-old', 'local-used', 'stored']) await store.put(id, sphereMesh([0, 0, 0], 10));
    now = 50_000;
    await store.put('local-new', sphereMesh([0, 0, 0], 10));
    store.release((id) => id !== 'local-used', 30_000);
    expect(['local-old', 'local-used', 'stored', 'local-new'].map((id) => store.exact(id) !== null)).toEqual([false, true, true, true]);
    await expect(store.data('local-old')).rejects.toThrow(/no longer in memory/);
  });

  it('finds a stored version under its former id, too', async () => {
    const store = new MeshStore(background, new AbortController().signal);
    const mesh = sphereMesh([0, 0, 0], 5);
    await store.put('local-a', mesh);
    store.rename('local-a', 'A');
    expect(store.peek('local-a')).toBe(store.peek('A'));
    expect(await store.data('local-a')).toBe(mesh);
    expect(await store.load({ id: 'local-a', triangle_count: 0 })).toBe(mesh);
  });
});
