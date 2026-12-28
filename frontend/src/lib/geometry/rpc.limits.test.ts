import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeometryError } from './contract';
import { CallStopped, connect, serve, stopCalls, type WorkerLike } from './rpc';

type Listener = (event: { data: unknown }) => void;

/** Both ends of a worker in one thread. Messages arrive in the next turn of the timers. */
class Loopback implements WorkerLike {
  terminated = false;
  private readonly client = new Map<string, Listener[]>();
  private server: Listener | null = null;

  constructor(api: Parameters<typeof serve>[1]) {
    serve({
      postMessage: (message) => void setTimeout(() => this.emit('message', message), 0),
      addEventListener: (_type, listener) => { this.server = listener; },
    }, api);
  }
  postMessage(message: unknown): void {
    setTimeout(() => !this.terminated && this.server?.({ data: message }), 0);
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

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const api = {
  echo: (x: number) => x,
  work: async (name: string, ms: number) => { await wait(ms); return name; },
  hang: () => new Promise<void>(() => undefined),
};
/** How a call ended, without waiting for it. */
function outcome(call: Promise<unknown>): { value?: unknown; error?: GeometryError } {
  const result: { value?: unknown; error?: GeometryError } = {};
  call.then((value) => { result.value = value; }, (error: GeometryError) => { result.error = error; });
  return result;
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('a calculation that takes too long', () => {
  function client(timeLimitMs?: number) {
    const workers: Loopback[] = [];
    const remote = connect<typeof api>(() => {
      workers.push(new Loopback(api));
      return workers.at(-1)!;
    }, timeLimitMs === undefined ? undefined : { timeLimitMs });
    return { remote, workers };
  }

  it('can be stopped: open calls end, the worker is replaced, and the next call is answered', async () => {
    const { remote, workers } = client();
    expect(stopCalls(remote)).toBe(false); // nothing is running
    const [first, second] = [outcome(remote.hang()), outcome(remote.work('behind it', 5))];
    await vi.advanceTimersByTimeAsync(1000);
    expect(first).toEqual({});
    expect(stopCalls(remote)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    for (const call of [first, second]) {
      expect(call.error).toBeInstanceOf(CallStopped);
      expect(call.error).toMatchObject({ code: 'internal', message: 'The calculation was stopped.' });
    }
    expect(workers[0].terminated).toBe(true);
    const next = outcome(remote.echo(7));
    await vi.advanceTimersByTimeAsync(10);
    expect(next.value).toBe(7);
    expect(workers).toHaveLength(2);
    expect(stopCalls(remote)).toBe(false);
    expect(workers[1].terminated).toBe(false);
  });

  it('ends by itself after the time limit, with a message that says what happened', async () => {
    const { remote, workers } = client(60_000);
    const [hanging, waiting] = [outcome(remote.hang()), outcome(remote.echo(1))];
    await vi.advanceTimersByTimeAsync(59_000);
    expect(hanging).toEqual({});
    expect(workers[0].terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    for (const call of [hanging, waiting]) {
      expect(call.error).toBeInstanceOf(GeometryError);
      expect(call.error).not.toBeInstanceOf(CallStopped);
      expect(call.error!.message).toBe('The geometry engine did not answer within 60 seconds and was restarted. Try again with a smaller area or coarser settings.');
    }
    expect(workers[0].terminated).toBe(true);
    const next = outcome(remote.echo(2));
    await vi.advanceTimersByTimeAsync(10);
    expect(next.value).toBe(2);
  });

  it('has ten minutes unless the client says otherwise', async () => {
    const { remote, workers } = client();
    const hanging = outcome(remote.hang());
    await vi.advanceTimersByTimeAsync(9.9 * 60_000);
    expect(hanging).toEqual({});
    await vi.advanceTimersByTimeAsync(0.2 * 60_000);
    expect(hanging.error!.message).toContain('within 10 minutes');
    expect(workers[0].terminated).toBe(true);
  });

  it('counts the time of each call from when the worker gets to it, not from when it was asked for', async () => {
    const { remote, workers } = client(1000);
    // Three calls of 0.7 s one after the other: each is within the limit, the last one ends after 2.1 s.
    const calls = ['a', 'b', 'c'].map((name) => outcome(remote.work(name, 700)));
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls.map((call) => call.value)).toEqual(['a', 'b', 'c']);
    expect(workers[0].terminated).toBe(false);
    // No limit runs while nothing is asked.
    await vi.advanceTimersByTimeAsync(5000);
    expect(workers[0].terminated).toBe(false);
    const late = outcome(remote.work('d', 1200));
    await vi.advanceTimersByTimeAsync(1100);
    expect(late.error!.message).toContain('did not answer within 1 seconds');
  });

  it('keeps a stopped engine closed once it was disposed', async () => {
    const { remote, workers } = client();
    const open = outcome(remote.hang());
    await vi.advanceTimersByTimeAsync(10);
    remote.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(open.error!.message).toContain('closed');
    expect(stopCalls(remote)).toBe(false);
    expect(workers[0].terminated).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
