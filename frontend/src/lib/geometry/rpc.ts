/**
 * Calling functions in a worker as if they were local. Nothing here knows the functions: the
 * worker serves whatever object it is given, and the client forwards every method name.
 *
 * Arguments are copied into the worker, so the caller's arrays stay usable. Results are moved,
 * not copied: a served function must not keep using typed arrays it has returned.
 */
import { GeometryError, type GeometryErrorCode } from './contract';

interface Request { id: number; method: string; args: unknown[] }
type Response =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; code: GeometryErrorCode; message: string };

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any function can be served; `never` parameters cannot be called
type AnyFunction = (...args: any[]) => unknown;

/** The same functions seen from the other thread: always asynchronous */
export type Remote<Api> = {
  [Name in keyof Api]: Api[Name] extends (...args: infer Args) => infer Result
    ? (...args: Args) => Promise<Awaited<Result>>
    : never;
};

/** The part of a Worker the client uses */
export interface WorkerLike {
  postMessage(message: unknown): void;
  terminate(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error' | 'messageerror', listener: (event: unknown) => void): void;
}

/** The part of a worker's global scope the server uses */
export interface WorkerScopeLike {
  postMessage(message: unknown, transfer: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

const CRASHED = 'The geometry engine stopped unexpectedly and was restarted. Repeat the last step.';
const CLOSED = 'The geometry engine has been closed.';
/** Longer than any calculation that somebody would wait for: after this, the worker counts as hanging. */
const TIME_LIMIT_MS = 10 * 60_000;
const tooLong = (ms: number): string => {
  const time = ms < 90_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} minutes`;
  return `The geometry engine did not answer within ${time} and was restarted. Try again with a smaller area or coarser settings.`;
};

/** What a call ends with when the user stopped the engine while it was open */
export class CallStopped extends GeometryError {
  constructor() {
    super('internal', 'The calculation was stopped.');
    this.name = 'CallStopped';
  }
}

const stoppers = new WeakMap<object, () => boolean>();
/**
 * Stops what the worker of a client is doing: its open calls end with CallStopped, and the next
 * call starts a fresh worker. Returns false when no call was open.
 */
export function stopCalls(client: object): boolean {
  return stoppers.get(client)?.() ?? false;
}

/** Answers calls with the functions in `api`, one after the other in the order of their arrival */
export function serve(scope: WorkerScopeLike, api: Readonly<Record<string, AnyFunction>>): void {
  let last = Promise.resolve();
  scope.addEventListener('message', (event) => {
    const run = (): Promise<void> => answer(event.data as Request);
    last = last.then(run, run);
  });
  const answer = async ({ id, method, args }: Request): Promise<void> => {
    let response: Response;
    let transfer: Transferable[] = [];
    try {
      const serves = Object.prototype.hasOwnProperty.call(api, method);
      if (!serves) throw new GeometryError('internal', `The geometry engine has no function "${method}".`);
      const detached = detachable(await api[method](...args));
      transfer = detached.transfer;
      response = { id, ok: true, result: detached.value };
    } catch (error) {
      response = { id, ok: false, ...describeError(error) };
    }
    try {
      scope.postMessage(response, transfer);
    } catch (error) {
      // The result cannot be sent, for instance because its arrays were moved away before
      scope.postMessage({ id, ok: false, ...describeError(error) } satisfies Response, []);
    }
  };
}

function describeError(error: unknown): { code: GeometryErrorCode; message: string } {
  if (error instanceof GeometryError) return { code: error.code, message: error.message };
  if (error instanceof RangeError) {
    return {
      code: 'too_large',
      message: 'There is not enough memory for this operation. Simplify the objects or close other tabs, then try again.',
    };
  }
  const reason = error instanceof Error ? error.message : String(error);
  return { code: 'internal', message: `The operation failed unexpectedly (${reason}). Please report this.` };
}

/**
 * Prepares a result for moving to another thread. Views into a part of a buffer are replaced by
 * copies, because moving them would take along, and disable, the whole buffer.
 */
export function detachable(value: unknown): { value: unknown; transfer: Transferable[] } {
  const buffers = new Set<ArrayBuffer>();
  const seen = new Map<object, unknown>();
  const visit = (item: unknown): unknown => {
    if (typeof item !== 'object' || item === null) return item;
    const known = seen.get(item);
    if (known !== undefined) return known;
    if (item instanceof ArrayBuffer) {
      buffers.add(item);
      return item;
    }
    if (ArrayBuffer.isView(item)) {
      const whole = item.byteLength === item.buffer.byteLength && item.buffer instanceof ArrayBuffer;
      const view = whole || item instanceof DataView ? item : (item as Uint8Array).slice();
      seen.set(item, view);
      if (view.buffer instanceof ArrayBuffer && !(item instanceof DataView)) buffers.add(view.buffer);
      return view;
    }
    if (Array.isArray(item)) {
      const copy: unknown[] = [];
      seen.set(item, copy);
      for (const element of item) copy.push(visit(element));
      return copy;
    }
    const prototype: unknown = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) return item; // Map, Date, ...: left to structured cloning
    const copy: Record<string, unknown> = {};
    seen.set(item, copy);
    for (const [key, element] of Object.entries(item)) copy[key] = visit(element);
    return copy;
  };
  return { value: visit(value), transfer: [...buffers] };
}

interface PendingCall { resolve(value: unknown): void; reject(error: GeometryError): void }

/**
 * A stand-in for the served object. The worker starts with the first call. When it crashes, all
 * open calls are rejected and the next call starts a fresh worker. The same happens when it works
 * on one call for longer than `timeLimitMs`, and when the calls are stopped with `stopCalls`.
 */
export function connect<Api>(spawn: () => WorkerLike, { timeLimitMs = TIME_LIMIT_MS }: { timeLimitMs?: number } = {}): Remote<Api> & { dispose(): void } {
  const pending = new Map<number, PendingCall>();
  let worker: WorkerLike | null = null;
  let disposed = false;
  let lastId = 0;
  let limit: ReturnType<typeof setTimeout> | null = null;

  const rejectAll = (error: () => GeometryError): void => {
    const calls = [...pending.values()];
    pending.clear();
    for (const call of calls) call.reject(error());
    watch();
  };
  /** Ends the worker with everything it was asked to do. */
  const giveUp = (error: () => GeometryError): void => {
    worker?.terminate();
    worker = null;
    rejectAll(error);
  };
  /**
   * Calls are answered in the order they were made, so the time limit runs for the oldest open
   * one: it starts with a call to an idle worker, and anew with every answer.
   */
  const watch = (): void => {
    if (limit !== null) clearTimeout(limit);
    limit = pending.size ? setTimeout(() => giveUp(() => new GeometryError('internal', tooLong(timeLimitMs))), timeLimitMs) : null;
  };

  const start = (): WorkerLike => {
    const started = spawn();
    const crashed = (): void => {
      if (worker !== started) return;
      giveUp(() => new GeometryError('internal', CRASHED));
    };
    started.addEventListener('message', (event) => {
      const response = event.data as Response;
      const call = pending.get(response.id);
      if (!call) return;
      pending.delete(response.id);
      watch();
      if (response.ok) call.resolve(response.result);
      else call.reject(new GeometryError(response.code, response.message));
    });
    started.addEventListener('error', crashed);
    started.addEventListener('messageerror', crashed);
    return started;
  };

  const call = (method: string, args: unknown[]): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (disposed) {
        reject(new GeometryError('internal', CLOSED));
        return;
      }
      const id = ++lastId;
      pending.set(id, { resolve, reject });
      try {
        worker ??= start();
        worker.postMessage({ id, method, args } satisfies Request);
        if (pending.size === 1) watch();
      } catch (error) {
        pending.delete(id);
        if (!pending.size) watch();
        reject(new GeometryError('internal', `The geometry engine could not be reached (${String(error)}).`));
      }
    });

  const dispose = (): void => {
    disposed = true;
    giveUp(() => new GeometryError('internal', CLOSED));
  };

  const methods = new Map<string, unknown>([['dispose', dispose]]);
  const client = new Proxy(Object.create(null) as Remote<Api> & { dispose(): void }, {
    get(_target, name) {
      // `then` must not exist, or awaiting the client itself would call into the worker
      if (typeof name !== 'string' || name === 'then') return undefined;
      let method = methods.get(name);
      if (!method) {
        method = (...args: unknown[]) => call(name, args);
        methods.set(name, method);
      }
      return method;
    },
  });
  stoppers.set(client, () => {
    if (!pending.size) return false;
    giveUp(() => new CallStopped());
    return true;
  });
  return client;
}
