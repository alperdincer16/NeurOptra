import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GeometryClient } from '@/lib/geometry/client';
import { CallStopped, connect, type WorkerLike } from '@/lib/geometry/rpc';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { onCalculating, stopCalculation, timesStopped, uncounted, watchCalls } from './calculations';
import { Session } from './session';

// Without a graphics card
vi.mock('./engine/gpu', () => ({ Gpu: class { onContextChange() { /* never lost */ } }, FrameScheduler: class { /* draws nothing */ } }));
vi.mock('./engine/slice-renderer', () => ({ SliceRenderer: class { /* draws nothing */ } }));

type Answer = { ok: true; result: unknown } | { ok: false; code: string; message: string };
/** A worker that answers its oldest call when the test says so */
class SlowWorker implements WorkerLike {
  static readonly calls: { method: string; answer: (with_: Answer) => void }[] = [];
  private hear = (_event: { data: unknown }): void => undefined;
  postMessage(message: unknown): void {
    const { id, method } = message as { id: number; method: string };
    SlowWorker.calls.push({ method, answer: (with_) => this.hear({ data: { id, ...with_ } }) });
  }
  terminate(): void { SlowWorker.calls.length = 0; }
  addEventListener(type: string, listener: SlowWorker['hear']): void { if (type === 'message') this.hear = listener; }
}
const answer = (with_: Answer = { ok: true, result: null }): void => SlowWorker.calls.shift()!.answer(with_);
const engine = () => connect<GeometryClient>(() => new SlowWorker());
const ball = icosphere(5, 2);

beforeEach(() => {
  SlowWorker.calls.length = 0;
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('an engine whose calls are counted', () => {
  it('is calculating from its first call until shortly after the last one has ended', async () => {
    const client = watchCalls(engine());
    const told: boolean[] = [];
    const end = onCalculating(client, (calculating) => told.push(calculating));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(told).toEqual([]);
    const calls = [client.quality(ball), client.measure(ball)];
    expect(told).toEqual([true]);
    answer();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(told).toEqual([true]);
    answer();
    await Promise.all(calls);
    expect(told).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(told).toEqual([true, false]);

    // The calls of a task follow each other without a break in what is told, also after one that failed.
    const failed = expect(client.quality(ball)).rejects.toThrow('It is open.');
    answer({ ok: false, code: 'not_solid', message: 'It is open.' });
    await failed;
    await vi.advanceTimersByTimeAsync(100);
    const next = client.quality(ball);
    await vi.advanceTimersByTimeAsync(1000);
    expect(told).toEqual([true, false, true]);
    end();
    answer();
    await next;
    await vi.advanceTimersByTimeAsync(1000);
    expect(told).toEqual([true, false, true]);
  });

  it('is told at once when it calculates already', () => {
    const client = watchCalls(engine());
    void client.quality(ball);
    const tell = vi.fn();
    onCalculating(client, tell);
    expect(tell.mock.calls).toEqual([[true]]);
  });

  it('is not calculating for a task while it only works on the strokes of a drill', async () => {
    const client = watchCalls(engine());
    const tell = vi.fn();
    onCalculating(client, tell);
    const stroke = client.carverStep(1, []);
    expect(tell).not.toHaveBeenCalled();
    expect(stopCalculation(client)).toBe(false);
    answer({ ok: true, result: 'the stroke' });
    expect(await stroke).toBe('the stroke');
  });

  it('is not calculating for a task while it stores the strokes, and a task that is stopped takes that along', async () => {
    const client = watchCalls(engine());
    const tell = vi.fn();
    onCalculating(client, tell);
    const stored = expect(uncounted(client).measure(ball)).rejects.toThrow(CallStopped);
    expect(tell).not.toHaveBeenCalled();
    expect([stopCalculation(client), timesStopped(client)]).toEqual([false, 0]);
    const stopped = expect(client.quality(ball)).rejects.toThrow(CallStopped);
    expect([stopCalculation(client), timesStopped(client)]).toEqual([true, 1]);
    await Promise.all([stored, stopped]);
  });

  it('can be stopped, and works on afterwards', async () => {
    const client = watchCalls(engine());
    expect(stopCalculation(client)).toBe(false);
    const stopped = expect(client.quality(ball)).rejects.toThrow(CallStopped);
    expect(stopCalculation(client)).toBe(true);
    await stopped;
    expect(stopCalculation(client)).toBe(false);
    const next = client.quality(ball);
    answer({ ok: true, result: 'the quality' });
    expect(await next).toBe('the quality');
  });

  it('is the same engine otherwise', async () => {
    const client = watchCalls(engine());
    expect(client.quality).toBe(client.quality);
    // Waiting for the engine itself is no call.
    expect(await client).toBe(client);
    expect(SlowWorker.calls).toEqual([]);
    client.dispose();
    await expect(client.quality(ball)).rejects.toThrow('has been closed');
  });
});

it('an engine whose calls nobody counts could be calculating at any time', async () => {
  const client = engine();
  const tell = vi.fn();
  onCalculating(client, tell);
  expect(tell.mock.calls).toEqual([[true]]);
  expect(stopCalculation(client)).toBe(false);
  const stopped = expect(client.quality(ball)).rejects.toThrow(CallStopped);
  expect(stopCalculation(client)).toBe(true);
  await stopped;
});

it('the workstation counts the calls of the engine that answers its tools', () => {
  vi.stubGlobal('Worker', SlowWorker);
  const { geometry } = new Session();
  const tell = vi.fn();
  onCalculating(geometry, tell);
  expect(tell).not.toHaveBeenCalled();
  void geometry.quality(ball);
  expect(tell.mock.calls).toEqual([[true]]);
});
