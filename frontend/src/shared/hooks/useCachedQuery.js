import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { sessionIdentity } from '../utils/sessionIdentity'

/**
 * useCachedQuery — the app's small, dependency-free server-state cache.
 *
 * Several surfaces read the same endpoint (the layout header wallet, the
 * upgrade page, the recommendations hook) and each used to keep its own copy,
 * so a mutation on one surface left the others stale — the header wallet could
 * show a spent balance for up to a poll interval. This module keeps one
 * in-memory entry per key so every consumer of a key renders the same value,
 * and `invalidate(key)` lets a mutation refresh all of them at once.
 *
 * Deliberately not a data-fetching framework: one entry per key, process-local
 * (nothing is persisted), no retries, no refocus polling of its own. Callers
 * opt into freshness with `invalidate(key)` after a mutation, and `ttlMs`
 * bounds how old a cached read may be when a consumer mounts. A fetcher must
 * resolve a defined value (an object or null): `undefined` is the cache's
 * "never loaded" marker and keeps `loading` true.
 *
 * The cache crosses account boundaries through `endSession()`:
 * `clearQueryCache()` drops every entry, moves to a fresh namespace and makes
 * any read still in flight at that moment non-current, so its response is
 * discarded rather than cached. As a second line of defence the namespace is
 * also derived from the authenticated identity, so even a missed clear cannot
 * serve one account's entry to another. Keys and TTLs come from `CACHE_KEYS` so
 * no surface can re-declare them.
 *
 * Entry shape:
 *   data       last successful value, or undefined before the first success
 *   error      the last failed read, cleared when a new read starts
 *   updatedAt  when `data` was written (0 = never / invalidated)
 *   promise    the in-flight read, shared by every consumer of the key
 *   token      bumped by invalidate(); consumers re-run their read when it
 *              changes, without data updates scheduling further reads
 */

const EMPTY_ENTRY = Object.freeze({
  data: undefined,
  error: null,
  updatedAt: 0,
  promise: null,
  token: 0,
})

const entries = new Map()
const listeners = new Map()

/**
 * The shared keys and the freshness bound each one uses. Every consumer imports
 * these instead of re-declaring `'user'` / `'credits'` / `'applications'` and
 * their TTLs, so a key can only be renamed or a TTL changed in one place. Each
 * entry is `{ key, ttlMs }` and may be passed wherever a key string is accepted:
 *
 *   useCachedQuery(CACHE_KEYS.user, loadUser)   // ttl comes from the registry
 *   invalidate(CACHE_KEYS.credits)
 *
 * `applications` is the student's tracked-application list. Only the student's
 * own writes change it (apply, status change) and each one invalidates the key,
 * so the TTL is a backstop for a change made in another tab or device rather
 * than the mechanism that keeps the board honest. A minute is long enough that
 * moving between the job board, My Applications and the dashboard reuses the
 * entry instead of re-reading it five times.
 */
export const CACHE_KEYS = Object.freeze({
  user: Object.freeze({ key: 'user', ttlMs: 5 * 60_000 }),
  credits: Object.freeze({ key: 'credits', ttlMs: 30_000 }),
  applications: Object.freeze({ key: 'applications', ttlMs: 60_000 }),
  studentApplicant: Object.freeze({ key: 'studentApplicant', ttlMs: 2 * 60_000 }),
  studentProfile: Object.freeze({ key: 'studentProfile', ttlMs: 2 * 60_000 }),
  studentResumes: Object.freeze({ key: 'studentResumes', ttlMs: 2 * 60_000 }),
  resumeScorecard: Object.freeze({ key: 'resumeScorecard', ttlMs: 2 * 60_000 }),
  dashboardRecommendations: Object.freeze({ key: 'dashboardRecommendations', ttlMs: 60_000 }),
  liveInterviewHistory: Object.freeze({ key: 'liveInterviewHistory', ttlMs: 60_000 }),
  notifications: Object.freeze({ key: 'notifications', ttlMs: 30_000 }),
})

/**
 * Entries are namespaced by the authenticated session, twice over.
 *
 * `sessionEpoch` is bumped by `clearQueryCache()` — the explicit auth boundary
 * (`endSession()`), which runs on logout, token expiry and a 401. The identity
 * half (`sessionIdentity()`, from the token's `sub` or the stored user id) is
 * derived on every lookup rather than only on a clear, so a boundary a caller
 * forgets still cannot hand one account's entry to another: the new identity
 * reads a namespace that has never held a value. Within one identity the epoch
 * still separates a session from the next one (a re-login as the same user).
 */
let sessionEpoch = 0
let tokenSeq = 0

const scopedKey = (key, identity = sessionIdentity()) => `${sessionEpoch}:${identity}:${key}`

// The public API takes a key string; the registry entries above are accepted
// too and carry their own TTL.
const nameOf = (key) => (typeof key === 'string' ? key : key?.key)
const ttlOf = (key) => (typeof key === 'string' ? undefined : key?.ttlMs)

const entryFor = (key, identity = sessionIdentity()) =>
  entries.get(scopedKey(key, identity)) ?? EMPTY_ENTRY

function notify(key) {
  const subscribers = listeners.get(key)
  if (!subscribers) return
  for (const listener of subscribers) listener()
}

function setEntry(key, entry) {
  entries.set(scopedKey(key), entry)
  notify(key)
}

function subscribe(key, listener) {
  let subscribers = listeners.get(key)
  if (!subscribers) {
    subscribers = new Set()
    listeners.set(key, subscribers)
  }
  subscribers.add(listener)
  return () => {
    subscribers.delete(listener)
    if (subscribers.size === 0) listeners.delete(key)
  }
}

/**
 * Start (or join) the read for `key`. Updates the shared entry on settlement
 * and rejects on failure so imperative callers (`fetchCachedQuery`) can handle
 * errors directly, while `read()` wraps this with `.catch(() => undefined)` so
 * hook-driven background reads never become unhandled rejections.
 */
function startRead(key, fetcher, { force = false } = {}) {
  const current = entryFor(key)
  if (!force && current.promise) return current.promise

  const promise = Promise.resolve()
    .then(fetcher)
    .then(
      (data) => {
        // A newer read may have replaced this one (invalidate + refetch), or
        // clearQueryCache() may have crossed an auth boundary while this read
        // was in flight. Either way the entry under the current scope is no
        // longer ours, so the response must not be written.
        const latest = entryFor(key)
        if (latest.promise !== promise) return data
        setEntry(key, { ...latest, data, error: null, updatedAt: Date.now(), promise: null })
        return data
      },
      (error) => {
        const latest = entryFor(key)
        if (latest.promise === promise) {
          setEntry(key, { ...latest, error, promise: null })
        }
        throw error
      }
    )

  // Publish the pending read so every consumer shares it and renders the
  // loading state instead of starting a duplicate request.
  setEntry(key, { ...current, error: null, promise })
  return promise
}

/**
 * Start (or join) the read for `key`. The returned promise never rejects: a
 * failure is recorded in the entry and surfaced through `error`, so an
 * unobserved refetch cannot become an unhandled rejection.
 */
function read(key, fetcher) {
  return startRead(key, fetcher).catch(() => undefined)
}

/**
 * Imperative counterpart to `useCachedQuery`. Shares the exact same `entries`
 * map, TTL freshness check, in-flight promise deduplication, and `sessionEpoch`
 * + `sessionIdentity` scoping as the hook.
 *
 * Unlike `useCachedQuery`'s internal `read()`, this rejects when `fetcher`
 * fails so imperative callers (event handlers, modal loaders, upload polls)
 * can preserve their own error handling while still recording the error on the
 * shared entry. Passing `{ force: true }` bypasses both TTL and any in-flight
 * promise to perform a fresh read that updates the shared cache.
 */
export function fetchCachedQuery(key, fetcher, { ttlMs, force = false } = {}) {
  const name = nameOf(key)
  if (!name) return Promise.resolve(undefined)
  const freshnessMs = ttlMs ?? ttlOf(key) ?? 0
  const entry = entryFor(name)
  if (
    !force &&
    !entry.error &&
    entry.updatedAt !== 0 &&
    entry.data !== undefined &&
    Date.now() - entry.updatedAt < freshnessMs
  ) {
    return Promise.resolve(entry.data)
  }
  return startRead(name, fetcher, { force })
}

/**
 * Write a fresh value directly into the shared cache entry for `key` (e.g.
 * when a PATCH mutation returns the updated server payload). Notifies all
 * mounted `useCachedQuery` consumers and clears any error or pending read.
 */
export function setCachedQueryData(key, valueOrUpdater) {
  const name = nameOf(key)
  if (!name) return
  const current = entryFor(name)
  const nextData =
    typeof valueOrUpdater === 'function'
      ? valueOrUpdater(current.data ?? null)
      : valueOrUpdater
  setEntry(name, {
    ...current,
    data: nextData,
    error: null,
    updatedAt: Date.now(),
    promise: null,
  })
}

/**
 * Mark `key` stale and revalidate it in the background. The last value stays
 * rendered while the refetch is in flight, so a mutation does not blank the
 * surfaces that already show it. Errors are cleared so a key whose first read
 * failed is retried.
 */
export function invalidate(key) {
  const name = nameOf(key)
  if (!name) return
  const entry = entries.get(scopedKey(name))
  if (!entry) return
  // Drop any in-flight read too: it started before the mutation that triggered
  // this invalidation, so its response may predate it. Its handler sees that it
  // is no longer the current read and discards the result.
  setEntry(name, {
    ...entry,
    updatedAt: 0,
    error: null,
    promise: null,
    token: entry.token + 1,
  })
}

/**
 * Drop every cached entry and move to a fresh namespace. Callers that cross an
 * auth boundary use this through `endSession()`: cached `user`/`credits` data
 * belongs to the session that fetched it and must not leak into the next
 * sign-in.
 *
 * The epoch bump is what makes the clear complete. A read started before this
 * call resolves against the old namespace, but its handler asks whether it is
 * still the current read under the new one — it is not (that entry is empty or
 * belongs to a newer read), so the late response is discarded instead of
 * repopulating the cache after sign-out. Mounted consumers get their entry's
 * `token` bumped so a later render re-runs the read in the new namespace rather
 * than finishing with the old value.
 */
export function clearQueryCache() {
  const subscribed = [...listeners.keys()]
  sessionEpoch += 1
  entries.clear()
  for (const name of subscribed) {
    entries.set(scopedKey(name), { ...EMPTY_ENTRY, token: (tokenSeq += 1) })
  }
}

export function useCachedQuery(key, fetcher, { ttlMs, enabled = true } = {}) {
  const name = nameOf(key)
  // `ttlMs` wins when a caller passes one; otherwise a registry entry's TTL
  // applies; a bare key string keeps the old "always revalidate" default.
  const freshnessMs = ttlMs ?? ttlOf(key) ?? 0
  // The account half of this consumer's namespace. Read here (not only inside
  // `clearQueryCache`) so a credential change re-runs the read below instead of
  // leaving the surface pointed at a namespace it will never load.
  const identity = sessionIdentity()

  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  const subscribeToKey = useCallback(
    (listener) => (name ? subscribe(name, listener) : () => {}),
    [name]
  )
  const getSnapshot = useCallback(() => (name ? entryFor(name) : EMPTY_ENTRY), [name])

  const { data, error, token } = useSyncExternalStore(subscribeToKey, getSnapshot, getSnapshot)

  useEffect(() => {
    if (!name || !enabled) return
    const entry = entryFor(name, identity)
    // A failed read waits for an explicit refetch()/invalidate() rather than
    // retrying on every render.
    if (entry.promise || entry.error) return
    if (entry.updatedAt !== 0 && Date.now() - entry.updatedAt < freshnessMs) return
    read(name, () => fetcherRef.current())
  }, [name, enabled, freshnessMs, token, identity])

  const refetch = useCallback(() => {
    if (!name) return Promise.resolve(undefined)
    return read(name, () => fetcherRef.current())
  }, [name])

  return {
    data,
    error,
    // True only before the first settled read: a background revalidation of an
    // already-rendered value is not a loading state.
    loading: data === undefined && !error,
    refetch,
  }
}
