import { describe, expect, it, vi } from 'vitest';
import { GeometryError, type GeometryApi } from './contract';
import { createGeometryEngine } from './engine';
import { connect, detachable, serve, type WorkerLike } from './rpc';
import { solidProblems } from './testing/inspect';
import { box, icosphere } from './testing/shapes';

type Listener = (event: { data: unknown }) => void;

/** Both ends of a worker in one thread, with the same copying and moving of messages */
class Loopback implements WorkerLike {
  terminated = false;
  private readonly client = new Map<string, Listener[]>();
  private server: Listener | null = null;

  constructor(api: Parameters<typeof serve>[1]) {
    serve(
      {
        postMessage: (message, transfer) => {
          const data: unknown = structuredClone(message, { transfer });
          setTimeout(() => this.emit('message', data), 0);
        },
        addEventListener: (_type, listener) => {
          this.server = listener;
        },
      },
      api,
    );
  }
  postMessage(message: unknown): void {
    const data: unknown = structuredClone(message);
    setTimeout(() => !this.terminated && this.server?.({ data }), 0);
  }
  terminate(): void {
    this.terminated = true;
  }
  addEventListener(type: string, listener: Listener): void {
    this.client.set(type, [...(this.client.get(type) ?? []), listener]);
  }
  emit(type: string, data?: unknown): void {
    if (!this.terminated) for (const listener of this.client.get(type) ?? []) listener({ data });
  }
}

const caught = async (promise: Promise<unknown>): Promise<GeometryError> =>
  promise.then(
    () => { throw new Error('expected a rejection'); },
    (error: unknown) => error as GeometryError,
  );

describe('worker client', () => {
  it('runs the engine behind the wire and leaves the arguments usable', async () => {
    const client = connect<GeometryApi>(() => new Loopback({ ...createGeometryEngine() }));
    const a = box([4, 4, 4]);
    const b = icosphere(2, 4, [2, 2, 2]);
    const result = await client.boolean(a, b, 'subtract');
    expect(solidProblems(result)).toEqual([]);
    expect(a.positions.length).toBe(24);
    expect(b.indices.length).toBe(960);
    const bytes = await client.encode(result);
    expect(await client.decode(bytes.buffer as ArrayBuffer)).toEqual(result);
    client.dispose();
  });

  it('delivers GeometryErrors with their code and wraps everything else', async () => {
    const client = connect<GeometryApi & { broken(): void; huge(): void }>(
      () => new Loopback({
        ...createGeometryEngine(),
        broken: () => { throw new TypeError('x is undefined'); },
        huge: () => { throw new RangeError('Array buffer allocation failed'); },
      }),
    );
    const open = icosphere(3, 3);
    const error = await caught(client.boolean({ ...open, indices: open.indices.slice(3) }, open, 'union'));
    expect(error).toBeInstanceOf(GeometryError);
    expect(error).toMatchObject({ code: 'not_solid', message: 'The first object has 1 hole. Use Repair > Fill holes first.' });
    expect(await caught(client.broken())).toMatchObject({ code: 'internal', message: expect.stringContaining('x is undefined') });
    expect(await caught(client.huge())).toMatchObject({ code: 'too_large', message: expect.stringContaining('memory') });
    expect(await caught((client as unknown as { nothing(): Promise<void> }).nothing())).toMatchObject({ code: 'internal' });
    client.dispose();
  });

  it('answers in the order of the calls, also when some have to wait', async () => {
    const running: string[] = [];
    const task = async (name: string, ms: number): Promise<string> => {
      running.push(`${name} starts`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      running.push(`${name} ends`);
      return name;
    };
    const client = connect<{ task: typeof task }>(() => new Loopback({ task }));
    const answered: string[] = [];
    await Promise.all([['a', 20], ['b', 0], ['c', 5]].map(async ([name, ms]) => answered.push(await client.task(name as string, ms as number))));
    expect(answered).toEqual(['a', 'b', 'c']);
    expect(running).toEqual(['a starts', 'a ends', 'b starts', 'b ends', 'c starts', 'c ends']);
  });
  it('answers even when a result cannot be sent', async () => {
    const kept = new Float32Array(4);
    const client = connect<{ again(): Float32Array; odd(): unknown }>(() => new Loopback({ again: () => kept, odd: () => ({ run: () => 1 }) }));
    expect(await client.again()).toHaveLength(4);
    // the first call moved the array out of the worker
    await expect(client.again()).rejects.toMatchObject({ code: 'internal' });
    await expect(client.odd()).rejects.toMatchObject({ code: 'internal' });
  });
  it('starts a fresh worker after a crash', async () => {
    const workers: Loopback[] = [];
    const client = connect<{ echo(x: number): number; hang(): Promise<void> }>(() => {
      const worker = new Loopback({ echo: (x: number) => x, hang: () => new Promise<void>(() => undefined) });
      workers.push(worker);
      return worker;
    });
    expect(workers).toHaveLength(0); // nothing starts before the first call
    expect(await client.echo(1)).toBe(1);
    const [first, second] = [caught(client.hang()), caught(client.hang())];
    workers[0].emit('error');
    for (const error of [await first, await second]) expect(error).toMatchObject({ code: 'internal', message: expect.stringContaining('restarted') });
    expect(workers[0].terminated).toBe(true);
    expect(await client.echo(2)).toBe(2);
    expect(workers).toHaveLength(2);
    workers[0].emit('error'); // late events of the old worker change nothing
    expect(await client.echo(3)).toBe(3);
    client.dispose();
  });

  it('rejects open and later calls when disposed', async () => {
    const worker = new Loopback({ hang: () => new Promise<void>(() => undefined) });
    const client = connect<{ hang(): Promise<void> }>(() => worker);
    const open = caught(client.hang());
    client.dispose();
    expect(await open).toMatchObject({ code: 'internal', message: expect.stringContaining('closed') });
    expect(await caught(client.hang())).toMatchObject({ message: expect.stringContaining('closed') });
    expect(worker.terminated).toBe(true);
  });

  it('reports a worker that cannot be created', async () => {
    const client = connect<{ x(): void }>(() => { throw new Error('blocked'); });
    expect(await caught(client.x())).toMatchObject({ code: 'internal', message: expect.stringContaining('blocked') });
  });

  it('can be awaited and compared without calling the worker', async () => {
    const spawn = vi.fn(() => new Loopback({}));
    const client = connect<{ x(): void }>(spawn);
    expect(await Promise.resolve(client)).toBe(client);
    expect(client.x).toBe(client.x);
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('detachable', () => {
  it('moves whole buffers once and copies partial views', () => {
    const pool = Float32Array.of(1, 2, 3, 4);
    const whole = Uint32Array.of(5, 6);
    const { value, transfer } = detachable({ part: pool.subarray(1, 3), list: [whole, whole], text: 'x', nested: { whole } });
    const result = value as { part: Float32Array; list: Uint32Array[]; nested: { whole: Uint32Array } };
    expect([...result.part]).toEqual([2, 3]);
    expect(result.part.buffer.byteLength).toBe(8);
    expect(result.nested.whole).toBe(whole);
    expect(transfer).toHaveLength(2);
    structuredClone(value, { transfer });
    expect(pool.length).toBe(4);
    expect(whole.length).toBe(0);
  });
  it('handles cycles, nulls and plain values', () => {
    const loop: { self?: unknown; date: Date; none: null } = { date: new Date(0), none: null };
    loop.self = loop;
    const { value } = detachable(loop);
    expect((value as { self: unknown }).self).toBe(value);
    expect(detachable(undefined)).toEqual({ value: undefined, transfer: [] });
  });
});
