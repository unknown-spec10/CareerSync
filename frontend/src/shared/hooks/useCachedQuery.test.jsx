import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import {
  useCachedQuery,
  fetchCachedQuery,
  setCachedQueryData,
  invalidate,
  clearQueryCache,
  CACHE_KEYS,
} from './useCachedQuery'
import { setAuthToken, clearAuthToken } from '../utils/authToken'

const KEY = 'test-credits'

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useCachedQuery — shared server-state cache (P1-24)', () => {
  beforeEach(() => {
    clearQueryCache()
  })

  afterEach(() => {
    clearQueryCache()
    clearAuthToken()
    sessionStorage.clear()
  })

  it('reads once for every consumer of a key and shares the value', async () => {
    const fetcher = vi.fn().mockResolvedValue({ current_credits: 60 })

    const first = renderHook(() => useCachedQuery(KEY, fetcher, { ttlMs: 30_000 }))
    const second = renderHook(() => useCachedQuery(KEY, fetcher, { ttlMs: 30_000 }))

    await waitFor(() => expect(first.result.current.data).toEqual({ current_credits: 60 }))
    await waitFor(() => expect(second.result.current.data).toEqual({ current_credits: 60 }))

    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('exposes a loading state until the first read settles, then the error', async () => {
    const failure = new Error('balance unavailable')
    const pending = deferred()
    const fetcher = vi.fn().mockReturnValue(pending.promise)

    const { result } = renderHook(() => useCachedQuery(KEY, fetcher))

    expect(result.current.loading).toBe(true)
    expect(result.current.data).toBeUndefined()

    await act(async () => {
      pending.reject(failure)
      await pending.promise.catch(() => {})
    })

    await waitFor(() => expect(result.current.error).toBe(failure))
    expect(result.current.loading).toBe(false)
  })

  it('keeps a cached read inside the ttl and refetches once it expires', async () => {
    const fetcher = vi.fn().mockResolvedValue({ current_credits: 60 })

    const { unmount } = renderHook(() => useCachedQuery(KEY, fetcher, { ttlMs: 30_000 }))
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
    unmount()

    // A remount inside the ttl reuses the cached value without a request.
    const fresh = renderHook(() => useCachedQuery(KEY, fetcher, { ttlMs: 30_000 }))
    await waitFor(() => expect(fresh.result.current.data).toEqual({ current_credits: 60 }))
    expect(fetcher).toHaveBeenCalledTimes(1)
    fresh.unmount()

    // ttlMs: 0 means the next consumer always revalidates.
    const stale = renderHook(() => useCachedQuery(KEY, fetcher, { ttlMs: 0 }))
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    stale.unmount()
  })

  it('revalidates every mounted consumer after invalidate(key)', async () => {
    let balance = { current_credits: 60 }
    const fetcher = vi.fn(() => Promise.resolve(balance))

    const header = renderHook(() => useCachedQuery(KEY, fetcher, { ttlMs: 30_000 }))
    const page = renderHook(() => useCachedQuery(KEY, fetcher, { ttlMs: 30_000 }))
    await waitFor(() => expect(header.result.current.data).toEqual({ current_credits: 60 }))

    // A mutation elsewhere changed the server value; the old value stays
    // rendered while the revalidation is in flight (no blank wallet).
    balance = { current_credits: 300 }
    act(() => invalidate(KEY))
    expect(header.result.current.data).toEqual({ current_credits: 60 })

    await waitFor(() => expect(header.result.current.data).toEqual({ current_credits: 300 }))
    await waitFor(() => expect(page.result.current.data).toEqual({ current_credits: 300 }))
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('keeps the last good value when a revalidation after invalidate fails', async () => {
    const failure = new Error('revalidation down')
    let fail = false
    const fetcher = vi.fn(() =>
      fail ? Promise.reject(failure) : Promise.resolve({ current_credits: 60 })
    )
    const { result } = renderHook(() => useCachedQuery(KEY, fetcher, { ttlMs: 30_000 }))
    await waitFor(() => expect(result.current.data).toEqual({ current_credits: 60 }))

    fail = true
    act(() => invalidate(KEY))
    await waitFor(() => expect(result.current.error).toBe(failure))

    // A failed re-read never blanks a value the user already had, and it is not
    // a first-load spinner: the banner can sit above the stale balance.
    expect(result.current.data).toEqual({ current_credits: 60 })
    expect(result.current.loading).toBe(false)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('discards a stale in-flight read that lands after invalidate replaces it', async () => {
    const first = deferred()
    const fetcher = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ current_credits: 300, source: 'read-2' })

    const { result } = renderHook(() => useCachedQuery(KEY, fetcher, { ttlMs: 30_000 }))
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
    expect(result.current.data).toBeUndefined()

    // The mutation invalidates while read 1 is still pending; the replacement
    // read resolves with the new value before the old one answers.
    act(() => invalidate(KEY))
    await waitFor(() =>
      expect(result.current.data).toEqual({ current_credits: 300, source: 'read-2' })
    )
    expect(fetcher).toHaveBeenCalledTimes(2)

    await act(async () => {
      first.resolve({ current_credits: 60, source: 'read-1' })
      await first.promise
    })

    expect(result.current.data).toEqual({ current_credits: 300, source: 'read-2' })
  })

  it('retries a failed key through refetch() and recovers', async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ current_credits: 60 })

    const { result } = renderHook(() => useCachedQuery(KEY, fetcher))
    await waitFor(() => expect(result.current.error).toBeTruthy())

    await act(async () => {
      await result.current.refetch()
    })

    await waitFor(() => expect(result.current.data).toEqual({ current_credits: 60 }))
    expect(result.current.error).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it('does not start a read while disabled', async () => {
    const fetcher = vi.fn().mockResolvedValue({ current_credits: 60 })

    const { result } = renderHook(() =>
      useCachedQuery(KEY, fetcher, { ttlMs: 30_000, enabled: false })
    )

    await act(async () => {
      await Promise.resolve()
    })
    expect(fetcher).not.toHaveBeenCalled()
    expect(result.current.data).toBeUndefined()
  })

  it('drops cached data on clearQueryCache so it cannot cross a session', async () => {
    const fetcher = vi.fn().mockResolvedValue({ id: 1, email: 'first@example.com' })

    const first = renderHook(() => useCachedQuery('test-user', fetcher, { ttlMs: 30_000 }))
    await waitFor(() => expect(first.result.current.data).toEqual({ id: 1, email: 'first@example.com' }))
    first.unmount()

    act(() => clearQueryCache())

    fetcher.mockResolvedValue({ id: 2, email: 'second@example.com' })
    const second = renderHook(() => useCachedQuery('test-user', fetcher, { ttlMs: 30_000 }))
    await waitFor(() => expect(second.result.current.data).toEqual({ id: 2, email: 'second@example.com' }))
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('never serves the next session an entry the previous one warmed', async () => {
    const firstUser = { id: 1, email: 'first@example.com' }
    const secondUser = { id: 2, email: 'second@example.com' }

    const first = renderHook(() =>
      useCachedQuery(CACHE_KEYS.user, vi.fn().mockResolvedValue(firstUser))
    )
    await waitFor(() => expect(first.result.current.data).toEqual(firstUser))
    first.unmount()

    // Sign-out: the auth boundary clears and re-scopes the cache.
    act(() => clearQueryCache())

    const fetcher = vi.fn().mockResolvedValue(secondUser)
    const second = renderHook(() => useCachedQuery(CACHE_KEYS.user, fetcher))

    await waitFor(() => expect(second.result.current.data).toEqual(secondUser))
    // The warm entry was not read: the new session issued its own request.
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('discards a response that arrives after clearQueryCache', async () => {
    const gate = deferred()
    const slowFetcher = vi.fn().mockReturnValueOnce(gate.promise)

    renderHook(() => useCachedQuery(CACHE_KEYS.credits, slowFetcher))
    await waitFor(() => expect(slowFetcher).toHaveBeenCalledTimes(1))
    // Sign-out lands while the read is still in flight.
    act(() => clearQueryCache())

    await act(async () => {
      gate.resolve({ current_credits: 60, session: 'previous' })
      await gate.promise
    })

    // The next session reads again and sees only its own value: the late
    // response for the pre-logout read was discarded, not cached.
    const fetcher = vi.fn().mockResolvedValue({ current_credits: 0, session: 'next' })
    const next = renderHook(() => useCachedQuery(CACHE_KEYS.credits, fetcher))

    await waitFor(() =>
      expect(next.result.current.data).toEqual({ current_credits: 0, session: 'next' })
    )
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('exports one registry for the shared keys and their TTLs', () => {
    expect(CACHE_KEYS.user).toEqual({ key: 'user', ttlMs: 5 * 60_000 })
    expect(CACHE_KEYS.credits).toEqual({ key: 'credits', ttlMs: 30_000 })
    // One entry for the student's tracked applications; writes invalidate it,
    // so the minute is a backstop for a change made in another tab/device.
    expect(CACHE_KEYS.applications).toEqual({ key: 'applications', ttlMs: 60_000 })
    expect(CACHE_KEYS.studentApplicant).toEqual({ key: 'studentApplicant', ttlMs: 2 * 60_000 })
    expect(CACHE_KEYS.studentProfile).toEqual({ key: 'studentProfile', ttlMs: 2 * 60_000 })
    expect(CACHE_KEYS.resumeScorecard).toEqual({ key: 'resumeScorecard', ttlMs: 2 * 60_000 })
    expect(CACHE_KEYS.dashboardRecommendations).toEqual({
      key: 'dashboardRecommendations',
      ttlMs: 60_000,
    })
    expect(CACHE_KEYS.liveInterviewHistory).toEqual({ key: 'liveInterviewHistory', ttlMs: 60_000 })
    for (const entry of Object.values(CACHE_KEYS)) {
      expect(entry.ttlMs).toBeGreaterThanOrEqual(30_000)
      expect(entry.ttlMs).toBeLessThanOrEqual(300_000)
    }
  })

  it('takes a registry entry as the key and applies the registry TTL', async () => {
    const fetcher = vi.fn().mockResolvedValue({ current_credits: 60 })

    const first = renderHook(() => useCachedQuery(CACHE_KEYS.credits, fetcher))
    await waitFor(() => expect(first.result.current.data).toEqual({ current_credits: 60 }))
    first.unmount()

    // CACHE_KEYS.credits carries its 30 s freshness bound; passing the entry
    // alone must be enough, with no caller-side TTL constant.
    const second = renderHook(() => useCachedQuery(CACHE_KEYS.credits, fetcher))
    await waitFor(() => expect(second.result.current.data).toEqual({ current_credits: 60 }))
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('invalidates through a registry entry as well as a key string', async () => {
    let balance = { current_credits: 60 }
    const fetcher = vi.fn(() => Promise.resolve(balance))

    const wallet = renderHook(() => useCachedQuery(CACHE_KEYS.credits, fetcher))
    await waitFor(() => expect(wallet.result.current.data).toEqual({ current_credits: 60 }))

    balance = { current_credits: 300 }
    act(() => invalidate(CACHE_KEYS.credits))

    await waitFor(() => expect(wallet.result.current.data).toEqual({ current_credits: 300 }))
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('scopes entries by the authenticated identity, so a missed clear cannot leak one', async () => {
    const firstUser = { id: 1, email: 'first@example.com' }
    const secondUser = { id: 2, email: 'second@example.com' }
    const tokenFor = (sub) => `hdr.${btoa(JSON.stringify({ sub }))}.sig`

    // Account 1 reads and warms its entry.
    setAuthToken(tokenFor('1'))
    const first = renderHook(() =>
      useCachedQuery(CACHE_KEYS.user, vi.fn().mockResolvedValue(firstUser))
    )
    await waitFor(() => expect(first.result.current.data).toEqual(firstUser))
    first.unmount()

    // The credential changes and *no* clear runs (the path a caller forgets).
    // The new identity must not be served the entry account 1 warmed.
    setAuthToken(tokenFor('2'))
    const fetcher = vi.fn().mockResolvedValue(secondUser)
    const second = renderHook(() => useCachedQuery(CACHE_KEYS.user, fetcher))

    await waitFor(() => expect(second.result.current.data).toEqual(secondUser))
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})

describe('fetchCachedQuery — imperative shared cache helper', () => {
  beforeEach(() => {
    clearQueryCache()
  })

  afterEach(() => {
    clearQueryCache()
    clearAuthToken()
    sessionStorage.clear()
  })

  it('reuses fresh cached entries within TTL and shares them with useCachedQuery', async () => {
    const fetcher = vi.fn().mockResolvedValue({ skills: ['Python'] })

    const first = await fetchCachedQuery(CACHE_KEYS.studentProfile, fetcher)
    expect(first).toEqual({ skills: ['Python'] })
    expect(fetcher).toHaveBeenCalledTimes(1)

    const second = await fetchCachedQuery(CACHE_KEYS.studentProfile, fetcher)
    expect(second).toEqual({ skills: ['Python'] })
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Mounting useCachedQuery immediately sees the warmed entry with 0 extra fetches.
    const { result } = renderHook(() => useCachedQuery(CACHE_KEYS.studentProfile, fetcher))
    expect(result.current.data).toEqual({ skills: ['Python'] })
    expect(result.current.loading).toBe(false)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('deduplicates concurrent in-flight reads between useCachedQuery and fetchCachedQuery', async () => {
    const gate = deferred()
    const fetcher = vi.fn().mockReturnValue(gate.promise)

    const { result } = renderHook(() => useCachedQuery(CACHE_KEYS.studentApplicant, fetcher))
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))

    const imperativePromise = fetchCachedQuery(CACHE_KEYS.studentApplicant, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(1)

    await act(async () => {
      gate.resolve({ id: 42 })
      await gate.promise
    })

    await expect(imperativePromise).resolves.toEqual({ id: 42 })
    await waitFor(() => expect(result.current.data).toEqual({ id: 42 }))
  })

  it('bypasses TTL when force: true and updates mounted useCachedQuery subscribers', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({ skills: ['Python'] })
      .mockResolvedValueOnce({ skills: ['Python', 'Go'] })

    const { result } = renderHook(() => useCachedQuery(CACHE_KEYS.studentProfile, fetcher))
    await waitFor(() => expect(result.current.data).toEqual({ skills: ['Python'] }))
    expect(fetcher).toHaveBeenCalledTimes(1)

    let refreshed
    await act(async () => {
      refreshed = await fetchCachedQuery(CACHE_KEYS.studentProfile, fetcher, { force: true })
    })
    expect(refreshed).toEqual({ skills: ['Python', 'Go'] })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(result.current.data).toEqual({ skills: ['Python', 'Go'] })
  })

  it('rejects on failure while recording error on the shared entry, and retries on next call', async () => {
    const failure = new Error('profile unavailable')
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ skills: ['Rust'] })

    await expect(fetchCachedQuery(CACHE_KEYS.studentProfile, fetcher)).rejects.toBe(failure)
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Subsequent call does not serve a stale/errored entry; it retries cleanly.
    await expect(fetchCachedQuery(CACHE_KEYS.studentProfile, fetcher)).resolves.toEqual({
      skills: ['Rust'],
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('respects clearQueryCache and sessionIdentity boundaries', async () => {
    const tokenFor = (sub) => `hdr.${btoa(JSON.stringify({ sub }))}.sig`
    setAuthToken(tokenFor('10'))
    const fetcherA = vi.fn().mockResolvedValue({ id: 10 })
    await expect(fetchCachedQuery(CACHE_KEYS.studentApplicant, fetcherA)).resolves.toEqual({ id: 10 })

    // Switching identity without clearing still isolates the entry.
    setAuthToken(tokenFor('20'))
    const fetcherB = vi.fn().mockResolvedValue({ id: 20 })
    await expect(fetchCachedQuery(CACHE_KEYS.studentApplicant, fetcherB)).resolves.toEqual({ id: 20 })
    expect(fetcherB).toHaveBeenCalledTimes(1)

    // In-flight response arriving after clearQueryCache is discarded from cache.
    const gate = deferred()
    const slowFetcher = vi.fn().mockReturnValueOnce(gate.promise)
    const pending = fetchCachedQuery(CACHE_KEYS.studentProfile, slowFetcher)
    clearQueryCache()
    gate.resolve({ skills: ['Stale'] })
    await pending

    const nextFetcher = vi.fn().mockResolvedValue({ skills: ['Fresh'] })
    await expect(fetchCachedQuery(CACHE_KEYS.studentProfile, nextFetcher)).resolves.toEqual({
      skills: ['Fresh'],
    })
    expect(nextFetcher).toHaveBeenCalledTimes(1)
  })

  it('updates mounted consumers immediately via setCachedQueryData', async () => {
    const fetcher = vi.fn().mockResolvedValue({ skills: ['Python'] })
    const { result } = renderHook(() => useCachedQuery(CACHE_KEYS.studentProfile, fetcher))
    await waitFor(() => expect(result.current.data).toEqual({ skills: ['Python'] }))

    act(() => {
      setCachedQueryData(CACHE_KEYS.studentProfile, { skills: ['Python', 'SQL'] })
    })
    expect(result.current.data).toEqual({ skills: ['Python', 'SQL'] })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
