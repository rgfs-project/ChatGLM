/**
 * Resource cache with intent prefetch (Phase 7, docs/RESPECTIVE.md).
 *
 * useResource keeps the last good data per path, paints it immediately on
 * remount, and refetches in the background — a conversation switch back is
 * never blank. prefetch(path) implements hover-intent: 120 ms pointer rest,
 * at most 2 in flight, canceled when the pointer leaves.
 */

import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';

interface CacheEntry {
  data: unknown;
  at: number;
}

const cache = new Map<string, CacheEntry>();

/** Reads the cached value for a path, if any. */
export function readCache<T>(path: string): T | undefined {
  return cache.get(path)?.data as T | undefined;
}

/** Manual cache fill (e.g. after a mutation, or an eager warm). */
export function setCache(path: string, data: unknown): void {
  cache.set(path, { data, at: Date.now() });
}

/** Drops every cached entry. Test isolation between renders. */
export function clearResourceCache(): void {
  cache.clear();
}

async function fetchInto<T>(path: string): Promise<T> {
  const data = await api<T>(path);
  cache.set(path, { data, at: Date.now() });
  return data;
}

/**
 * useResource: serves cached data instantly, refetches in the background.
 * `loading` is only true when there is nothing to paint yet (callers gate
 * loading UI with a 200 ms delay per docs/RESPECTIVE.md).
 */
export function useResource<T>(path: string | null): {
  data: T | undefined;
  loading: boolean;
  error: string | null;
  reload: () => void;
} {
  const [data, setData] = useState<T | undefined>(() =>
    path !== null ? readCache<T>(path) : undefined,
  );
  const [loading, setLoading] = useState<boolean>(
    () => path !== null && readCache<T>(path) === undefined,
  );
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (path === null) return;
    let stale = false;
    const cached = readCache<T>(path);
    if (cached !== undefined) {
      setData(cached);
      setLoading(false);
    } else {
      setLoading(true);
    }
    fetchInto<T>(path)
      .then((fresh) => {
        if (!stale && mounted.current) {
          setData(fresh);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (!stale && mounted.current) {
          setError(err instanceof Error ? err.message : 'Request failed');
        }
      })
      .finally(() => {
        if (!stale && mounted.current) setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [path, tick]);

  return { data, loading, error, reload: () => setTick((t) => t + 1) };
}

/* ---------- Intent prefetch ---------- */

const MAX_IN_FLIGHT = 2;
const PREFETCH_DELAY_MS = 120;
const inFlight = new Set<Promise<unknown>>();
const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/**
 * Starts a prefetch after `PREFETCH_DELAY_MS` of pointer rest. Cancel by
 * pointer leave. At most MAX_IN_FLIGHT requests run at once; cached paths
 * are skipped.
 */
export function prefetch(path: string): void {
  if (cache.has(path)) return;
  if (inFlight.size >= MAX_IN_FLIGHT) return;
  const p = fetchInto(path)
    .catch(() => {
      /* prefetch failures are silent; the real fetch reports */
    })
    .finally(() => {
      inFlight.delete(p);
    });
  inFlight.add(p);
}

/** Attach to onPointerEnter: starts intent after a rest. */
export function scheduleIntentPrefetch(el: HTMLElement, path: string): void {
  cancelIntentPrefetch(el);
  timers.set(
    el,
    setTimeout(() => {
      timers.delete(el);
      prefetch(path);
    }, PREFETCH_DELAY_MS),
  );
}

/** Attach to onPointerLeave / onBlur: cancels the pending intent. */
export function cancelIntentPrefetch(el: HTMLElement): void {
  const t = timers.get(el);
  if (t) {
    clearTimeout(t);
    timers.delete(el);
  }
}
