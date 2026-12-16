import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  coalesceAdapter,
  clearApiReadCache,
  __resetInFlightGetsForTests,
} from './api'
import { setAuthToken, clearAuthToken } from '../utils/authToken'

beforeEach(() => {
  __resetInFlightGetsForTests()
  clearAuthToken()
})

afterEach(() => {
  clearAuthToken()
  sessionStorage.clear()
})

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const config = (overrides = {}) => ({
  method: 'get',
  url: '/api/credits/balance',
  ...overrides,
})
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

describe('coalesceAdapter — one read per screen, never stale after a write', () => {
  it('shares one request between concurrent identical GETs', async () => {
    const gate = deferred()
    const adapter = vi.fn(() => gate.promise)
    const send = coalesceAdapter(adapter)

    const first = send(config())
    const second = send(config())
    expect(adapter).toHaveBeenCalledTimes(1)

    gate.resolve({ data: { current_credits: 60 } })
    await expect(first).resolves.toEqual({ data: { current_credits: 60 } })
    await expect(second).resolves.toEqual({ data: { current_credits: 60 } })
  })

  it('serves a staggered repeat from the short cache, then refetches after it expires', async () => {
    const adapter = vi.fn(async () => ({ data: { ok: true } }))
    const send = coalesceAdapter(adapter)

    await send(config({ cacheFor: 40 }))
    await send(config({ cacheFor: 40 }))
    expect(adapter).toHaveBeenCalledTimes(1)

    await wait(60)
    await send(config({ cacheFor: 40 }))
    expect(adapter).toHaveBeenCalledTimes(2)
  })

  it('clears the cache when a write happens, so a read after a mutation is fresh', async () => {
    const adapter = vi.fn(async () => ({ data: { ok: true } }))
    const send = coalesceAdapter(adapter)

    await send(config())
    await send(config())
    expect(adapter).toHaveBeenCalledTimes(1)

    await send(config({ method: 'post', url: '/api/jobs/1/apply' }))
    await send(config())
    expect(adapter).toHaveBeenCalledTimes(3)
  })

  it('does not cache opted-out, aborted, differing-param or write calls', async () => {
    const adapter = vi.fn(async () => ({ data: {} }))
    const send = coalesceAdapter(adapter)

    await Promise.all([
      send(config({ cacheFor: 0 })),
      send(config({ cacheFor: 0 })),
      send(config({ signal: { aborted: false } })),
      send(config({ signal: { aborted: false } })),
      send(config({ params: { search: 'a' } })),
      send(config({ params: { search: 'b' } })),
      send(config({ method: 'post', url: '/api/things' })),
      send(config({ method: 'post', url: '/api/things' })),
    ])
    expect(adapter).toHaveBeenCalledTimes(8)
  })

  it('ignores cache-busting query params so the same resource still shares one read', async () => {
    const gate = deferred()
    const adapter = vi.fn(() => gate.promise)
    const send = coalesceAdapter(adapter)

    const first = send(config({ url: '/api/student/applications/jobs?t=111' }))
    const second = send(config({ url: '/api/student/applications/jobs?t=222' }))
    expect(adapter).toHaveBeenCalledTimes(1)

    gate.resolve({ data: { applications: [] } })
    await Promise.all([first, second])
  })

  it('clears the in-flight entry when the shared request rejects', async () => {
    const gate = deferred()
    const adapter = vi
      .fn()
      .mockImplementationOnce(() => gate.promise)
      .mockResolvedValueOnce({ data: { ok: true } })
    const send = coalesceAdapter(adapter)

    const first = send(config())
    const second = send(config())
    gate.reject(new Error('boom'))
    await expect(first).rejects.toThrow('boom')
    await expect(second).rejects.toThrow('boom')
    expect(adapter).toHaveBeenCalledTimes(1)

    // A later call starts a new request instead of replaying the failure.
    await expect(send(config())).resolves.toEqual({ data: { ok: true } })
    expect(adapter).toHaveBeenCalledTimes(2)
  })

  it('never serves a cached read to a different credential', async () => {
    const adapter = vi.fn(async () => ({ data: { id: 1 } }))
    const send = coalesceAdapter(adapter)

    setAuthToken('account-a')
    await send(config())
    await send(config())
    expect(adapter).toHaveBeenCalledTimes(1)

    // A different session must not reuse A's response inside the 2 s window…
    setAuthToken('account-b')
    await send(config())
    expect(adapter).toHaveBeenCalledTimes(2)

    // …and neither may an unauthenticated request.
    clearAuthToken()
    await send(config())
    expect(adapter).toHaveBeenCalledTimes(3)

    // A's own entry is still keyed to A, so it resumes being reused.
    setAuthToken('account-a')
    await send(config())
    expect(adapter).toHaveBeenCalledTimes(3)
  })

  it('drops cached and in-flight reads on clearApiReadCache, and a late response cannot repopulate it', async () => {
    const gate = deferred()
    const adapter = vi
      .fn()
      .mockImplementationOnce(() => gate.promise)
      .mockResolvedValueOnce({ data: { id: 2 } })
    const send = coalesceAdapter(adapter)

    const pending = send(config())

    // Sign-out clears the cache while that read is still in flight.
    clearApiReadCache()
    gate.resolve({ data: { id: 1 } })
    await expect(pending).resolves.toEqual({ data: { id: 1 } })

    // The late response was not re-inserted, and the cleared coalescing table
    // means the next read is a real request, not a join of the stale one.
    await expect(send(config())).resolves.toEqual({ data: { id: 2 } })
    expect(adapter).toHaveBeenCalledTimes(2)
  })

  it('preserves readCache and inFlightGets when a non-GET opts out via invalidateCache: false', async () => {
    const inFlightGate = deferred()
    const adapter = vi.fn((req) => {
      if (req.url === '/api/auth/me')
        return Promise.resolve({ data: { id: 1 } })
      if (req.url === '/api/credits/balance') return inFlightGate.promise
      if (req.url === '/api/student/resume/preview-token') {
        return Promise.resolve({ data: { preview_token: 'tok-123' } })
      }
      return Promise.resolve({ data: { ok: true } })
    })
    const send = coalesceAdapter(adapter)

    // Warm readCache with /api/auth/me and keep /api/credits/balance in flight.
    await send(config({ url: '/api/auth/me' }))
    const pendingCredits = send(config({ url: '/api/credits/balance' }))

    // Non-mutating POST opts out of cache invalidation.
    await send(
      config({
        method: 'post',
        url: '/api/student/resume/preview-token',
        invalidateCache: false,
      }),
    )

    // Warm readCache entry is still served without another adapter call.
    await send(config({ url: '/api/auth/me' }))
    // In-flight GET is still coalesced onto the existing request.
    const joinedCredits = send(config({ url: '/api/credits/balance' }))
    expect(
      adapter.mock.calls.filter(([r]) => r.url === '/api/auth/me'),
    ).toHaveLength(1)
    expect(
      adapter.mock.calls.filter(([r]) => r.url === '/api/credits/balance'),
    ).toHaveLength(1)

    // Resolving the in-flight GET still populates readCache (cacheGeneration did not bump).
    inFlightGate.resolve({ data: { current_credits: 50 } })
    await expect(pendingCredits).resolves.toEqual({
      data: { current_credits: 50 },
    })
    await expect(joinedCredits).resolves.toEqual({
      data: { current_credits: 50 },
    })

    await send(config({ url: '/api/credits/balance' }))
    expect(
      adapter.mock.calls.filter(([r]) => r.url === '/api/credits/balance'),
    ).toHaveLength(1)

    // A normal mutating write without invalidateCache: false still clears the cache.
    await send(config({ method: 'patch', url: '/api/student/profile' }))
    await send(config({ url: '/api/auth/me' }))
    expect(
      adapter.mock.calls.filter(([r]) => r.url === '/api/auth/me'),
    ).toHaveLength(2)
  })
})
