/**
 * Client data layer (Phase 8, INV-23): one shared request mechanism for the
 * whole app — no per-component fetch variants.
 *
 * - Request ownership: every request is tagged with a per-path generation;
 *   only the newest generation writes the cache and paints. A response
 *   from an older request (reload race, network reordering) is rejected,
 *   never applied (INV-23).
 * - Abort on supersession: a forced reload aborts the request it
 *   supersedes; switching paths releases the old request (shared requests
 *   are reference-counted, so a deduplicated request dies only when its
 *   last owner leaves).
 * - Deduplication: identical in-flight GETs share one request (mount
 *   overlap, Strict Mode double-mount, prefetch racing a real fetch).
 * - Auth: 401s funnel to one onUnauthorized callback registered by the App;
 *   resource data is dropped, never painted as an error.
 * - Delayed pending: `pending` flips true only after LOADING_DELAY_MS with
 *   nothing to paint, so a fast network never flashes a loading state
 *   (docs/RESPECTIVE.md).
 * - Cache with intent prefetch (Phase 7): last good data per path paints
 *   instantly on remount while a background refetch validates it.
 */

import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.js';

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

/** Drops every cached entry. Test isolation and auth transitions. */
export function clearResourceCache(): void {
  cache.clear();
}

/* ---------- unauthorized funnel ---------- */

let onUnauthorized: (() => void) | null = null;

/** The App registers one handler; any 401 reaches it exactly once per event. */
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  onUnauthorized = fn;
}

/* ---------- request layer ---------- */

const LOADING_DELAY_MS = 200;

interface InFlight {
  promise: Promise<void>;
  controller: AbortController;
  owners: number;
  gen: number;
}

/** In-flight GETs by path (deduplication). Mutations never dedup. */
const inFlight = new Map<string, InFlight>();

/** Per-path generation: a response older than the current one is stale. */
const generations = new Map<string, number>();

function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/** Marks a superseded/abandoned read so consumers ignore it silently. */
function superseded(): Error {
  const e = new Error('superseded');
  e.name = 'AbortError';
  return e;
}

function releaseOwner(path: string): void {
  const e = inFlight.get(path);
  if (!e) return;
  e.owners -= 1;
  if (e.owners <= 0) {
    e.controller.abort();
    inFlight.delete(path);
  }
}

/** Starts (or joins) the request for `path`; resolves with painted data. */
function request<T>(path: string, opts: { force?: boolean } = {}): Promise<T> {
  const existing = inFlight.get(path);
  if (existing && !opts.force) {
    // Join the current-generation request; no new generation is minted.
    existing.owners += 1;
    return existing.promise.then(() => {
      const data = readCache<T>(path);
      if (data === undefined) throw superseded();
      return data;
    });
  }

  // A genuinely new request supersedes any older one for this path.
  if (existing) existing.controller.abort();
  const gen = (generations.get(path) ?? 0) + 1;
  generations.set(path, gen);
  const controller = new AbortController();
  const entry: InFlight = {
    controller,
    owners: 1,
    gen,
    promise: (async () => {
      try {
        const data = await api<T>(path, { signal: controller.signal });
        if ((generations.get(path) ?? 0) !== gen) return; // superseded: no write
        cache.set(path, { data, at: Date.now() });
      } catch (err) {
        if (err instanceof ApiError && err.isUnauthenticated) {
          onUnauthorized?.();
          return; // auth transition, not an error state
        }
        if (isAbort(err)) return;
        throw err;
      }
    })(),
  };
  inFlight.set(path, entry);
  return entry.promise.then(() => {
    const data = readCache<T>(path);
    if (data === undefined) throw superseded();
    return data;
  });
}

/**
 * useResource: serves cached data instantly, refetches in the background.
 * `pending` is true only while there is nothing to paint AND the request
 * has been outstanding for over LOADING_DELAY_MS.
 */
export function useResource<T>(path: string | null): {
  data: T | undefined;
  pending: boolean;
  error: string | null;
  reload: () => void;
} {
  const [data, setData] = useState<T | undefined>(() =>
    path !== null ? readCache<T>(path) : undefined,
  );
  const [pending, setPending] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const pendingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (path === null) {
      // Dropped (e.g. unauthenticated): painted data must not survive.
      setData(undefined);
      setPending(false);
      setError(null);
      return;
    }
    let stale = false;
    const cached = readCache<T>(path);
    if (cached !== undefined) {
      setData(cached);
      setPending(false);
    } else {
      // Nothing to paint yet: show nothing for LOADING_DELAY_MS, then a
      // quiet pending state — fast networks never flash it.
      setData(undefined);
      setPending(false);
      pendingTimer.current = setTimeout(() => {
        if (!stale) setPending(true);
      }, LOADING_DELAY_MS);
    }
    request<T>(path, { force: tick > 0 })
      .then((fresh) => {
        if (stale) return; // a newer request owns this hook now (INV-23)
        setData(fresh);
        setError(null);
      })
      .catch((err: unknown) => {
        if (stale || isAbort(err)) return;
        if (err instanceof ApiError && err.isUnauthenticated) return; // global
        setError(err instanceof Error ? err.message : 'Request failed');
      })
      .finally(() => {
        if (pendingTimer.current) {
          clearTimeout(pendingTimer.current);
          pendingTimer.current = null;
        }
        if (!stale) setPending(false);
      });
    return () => {
      stale = true;
      if (pendingTimer.current) {
        clearTimeout(pendingTimer.current);
        pendingTimer.current = null;
      }
      releaseOwner(path);
    };
  }, [path, tick]);

  return { data, pending, error, reload: () => setTick((t) => t + 1) };
}

/* ---------- Intent prefetch ---------- */

const MAX_PREFETCH = 2;
const PREFETCH_DELAY_MS = 120;
const prefetchInFlight = new Set<Promise<unknown>>();
const timers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

/**
 * Starts a prefetch after `PREFETCH_DELAY_MS` of pointer rest. Cancel by
 * pointer leave. At most MAX_PREFETCH requests run at once; cached paths
 * are skipped.
 */
export function prefetch(path: string): void {
  if (cache.has(path) || inFlight.has(path)) return;
  if (prefetchInFlight.size >= MAX_PREFETCH) return;
  const p = request(path)
    .catch(() => {
      /* prefetch failures are silent; the real fetch reports */
    })
    .finally(() => {
      prefetchInFlight.delete(p);
    });
  prefetchInFlight.add(p);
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
