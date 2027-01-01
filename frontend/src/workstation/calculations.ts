/**
 * Tells when the geometry engine of the tools is calculating. Only that can be stopped: not the
 * loading of a surface, not the wait for the server, and not the storing of a result.
 */
import { stopCalls } from '@/lib/geometry/rpc';

interface Calls { client: object; open: number; stops: number; listeners: Set<() => void> }
const watched = new WeakMap<object, Calls>();

/** A drill has its strokes calculated beside a task. They are not what the user waits for. */
const STROKES = /^carver/;
/** Shorter gaps between two calls of a task are not told, so that a button to stop it stays where it is. */
const GAP_MS = 300;

/** The same client. From now on it is known how many of its calls are open. */
export function watchCalls<Client extends object>(client: Client): Client {
  const calls: Calls = { client, open: 0, stops: 0, listeners: new Set() };
  const count = (by: number): void => {
    calls.open += by;
    calls.listeners.forEach((listener) => listener());
  };
  const methods = new Map<string | symbol, unknown>();
  const same = new Proxy(client, {
    get(target, name) {
      const method: unknown = Reflect.get(target, name);
      if (typeof method !== 'function' || name === 'dispose' || STROKES.test(String(name))) return method;
      if (!methods.has(name)) {
        methods.set(name, (...args: unknown[]) => {
          const answer = (method as (...args: unknown[]) => Promise<unknown>)(...args);
          count(1);
          const ended = (): void => count(-1);
          answer.then(ended, ended);
          return answer;
        });
      }
      return methods.get(name);
    },
  });
  watched.set(same, calls);
  return same;
}

/** The same engine for work that no task waits for: its calls are not counted. */
export const uncounted = <Client extends object>(client: Client): Client => (watched.get(client)?.client ?? client) as Client;

/** How often the calculations of a client were stopped. What its engine had open until then is gone. */
export const timesStopped = (client: object): number => watched.get(client)?.stops ?? 0;

/**
 * Tells when a client starts to calculate, at once when it already does, and when it has nothing
 * to calculate any more. The function it returns ends that. A client that is not watched could be
 * calculating at any time.
 */
export function onCalculating(client: object, tell: (calculating: boolean) => void): () => void {
  const calls = watched.get(client);
  if (!calls) {
    tell(true);
    return () => undefined;
  }
  let told = false;
  let gap: ReturnType<typeof setTimeout> | undefined;
  const say = (calculating: boolean): void => {
    if (told === calculating) return;
    told = calculating;
    tell(calculating);
  };
  const changed = (): void => {
    clearTimeout(gap);
    if (calls.open) say(true);
    else gap = setTimeout(() => say(false), GAP_MS);
  };
  calls.listeners.add(changed);
  if (calls.open) say(true);
  return () => {
    clearTimeout(gap);
    calls.listeners.delete(changed);
  };
}

/** Stops what a client is calculating, see `stopCalls`. False when there is nothing to stop. */
export function stopCalculation(client: object): boolean {
  const calls = watched.get(client);
  if (!calls) return stopCalls(client);
  if (!calls.open || !stopCalls(calls.client)) return false;
  calls.stops += 1;
  return true;
}
