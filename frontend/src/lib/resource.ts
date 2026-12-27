'use client';
/**
 * Server data shared by the components of a page.
 *
 * A resource is loaded when the first component asks for it, shown again at once when another one
 * does, and refreshed while the old data stays visible. Refreshes that nobody asked for (polling,
 * returning to the tab) are sent as background requests and never extend the session.
 * Everything lives in memory only and is dropped when the user changes.
 */
import { useCallback, useEffect, useEffectEvent, useState, useSyncExternalStore } from 'react';
import { ApiError } from './api/client';
import { noteAuthError, useAuth } from './auth';

export interface Query<T> {
  key: string;
  load: (background: boolean) => Promise<T>;
}
interface Entry<T> {
  data: T | undefined;
  error: ApiError | null;
  loadedAt: number;
}
export interface Resource<T> {
  data: T | undefined;
  /** Error of the last attempt. `data` may still hold the previous answer. */
  error: ApiError | null;
  loading: boolean;
  reload: () => Promise<void>;
}

const NOTHING: Entry<never> = { data: undefined, error: null, loadedAt: 0 };
const entries = new Map<string, Entry<unknown>>();
const latest = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
const loaders = new Map<string, Query<unknown>>();
let requestCount = 0;

function put<T>(key: string, entry: Entry<T>): void {
  entries.set(key, entry);
  listeners.get(key)?.forEach((listener) => listener());
}

const toError = (cause: unknown): ApiError =>
  cause instanceof ApiError ? cause : new ApiError(0, 'client_error', cause instanceof Error ? cause.message : 'Something went wrong in the browser.');

export async function loadResource<T>(query: Query<T>, background = false): Promise<void> {
  const id = ++requestCount;
  latest.set(query.key, id);
  loaders.set(query.key, query);
  try {
    const data = await query.load(background);
    if (latest.get(query.key) === id) put(query.key, { data, error: null, loadedAt: Date.now() });
  } catch (cause) {
    noteAuthError(cause);
    if (latest.get(query.key) !== id) return;
    const previous = entries.get(query.key) as Entry<T> | undefined;
    put(query.key, { data: previous?.data, error: toError(cause), loadedAt: Date.now() });
  }
}

/** Puts a server answer (e.g. of a PATCH) in place without another round trip. */
export function setResource<T>(key: string, change: (current: T) => T): void {
  const entry = entries.get(key) as Entry<T> | undefined;
  if (entry?.data === undefined) return;
  latest.set(key, ++requestCount); // an answer already on its way would be older than this
  put(key, { ...entry, data: change(entry.data) });
}

export const peekResource = <T,>(key: string): T | undefined => entries.get(key)?.data as T | undefined;

/** Loads again what is on screen and starts with one of the prefixes; forgets the rest of it. */
export async function refreshResources(...prefixes: string[]): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const key of [...entries.keys()]) {
    if (!prefixes.some((prefix) => key.startsWith(prefix))) continue;
    const loader = loaders.get(key);
    if (listeners.get(key)?.size && loader) pending.push(loadResource(loader, true));
    else dropResources(key);
  }
  await Promise.all(pending);
}

/** Forgets everything that starts with the prefix, e.g. after a case was deleted. */
export function dropResources(prefix: string): void {
  for (const key of [...entries.keys()]) {
    if (!key.startsWith(prefix)) continue;
    entries.delete(key);
    latest.delete(key);
    loaders.delete(key);
  }
}

if (typeof window !== 'undefined') {
  let user: string | undefined;
  useAuth.subscribe(({ auth }) => {
    const next = auth?.user?.id;
    if (user && next !== user) {
      entries.clear();
      latest.clear();
      loaders.clear();
    }
    user = next;
  });
}

const STALE_AFTER_FOCUS_MS = 20_000;

export interface ResourceOptions<T> {
  /** Interval for background refreshes, possibly depending on what is known, e.g. fast while a job runs */
  pollMs?: number | false | ((data: T | undefined) => number | false);
}

export function useResource<T>(query: Query<T> | null, options: ResourceOptions<T> = {}): Resource<T> {
  const key = query?.key ?? null;

  const subscribe = useCallback((onChange: () => void) => {
    if (key === null) return () => undefined;
    const set = listeners.get(key) ?? new Set();
    listeners.set(key, set);
    set.add(onChange);
    return () => {
      set.delete(onChange);
      if (!set.size) listeners.delete(key);
    };
  }, [key]);
  const read = useCallback(() => (key === null ? NOTHING : ((entries.get(key) ?? NOTHING) as Entry<T>)), [key]);
  const entry = useSyncExternalStore(subscribe, read, () => NOTHING as Entry<T>);
  const pollMs = (typeof options.pollMs === 'function' ? options.pollMs(entry.data) : options.pollMs) || 0;

  const run = useEffectEvent((background: boolean) => (query ? loadResource(query, background) : Promise.resolve()));

  useEffect(() => {
    if (key === null) return;
    // Shown from memory first when there is something, but always checked again.
    void run(entries.has(key));
  }, [key]);

  useEffect(() => {
    if (key === null || !pollMs) return;
    let timer = 0;
    let stopped = false;
    const next = () => {
      timer = window.setTimeout(async () => {
        if (document.visibilityState === 'visible') await run(true);
        if (!stopped) next();
      }, pollMs);
    };
    next();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [key, pollMs]);

  useEffect(() => {
    if (key === null) return;
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - (entries.get(key)?.loadedAt ?? 0) > STALE_AFTER_FOCUS_MS) void run(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [key]);

  // Not inside an effect here, so the query of this render is the current one.
  const reload = () => (query ? loadResource(query) : Promise.resolve());
  return { data: entry.data, error: entry.error, loading: key !== null && entry.loadedAt === 0, reload };
}

/** Keeps showing the previous answer while the next one loads, e.g. after a filter changed. */
export function useLatest<T>(data: T | undefined): T | undefined {
  const [shown, setShown] = useState(data);
  if (data !== undefined && data !== shown) setShown(data);
  return data ?? shown;
}
