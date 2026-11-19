import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import axios from 'axios'
import { retryRequest, makeRetryable, mayRetryRequest } from './apiRetry'

const httpError = (status) => {
  const error = new Error(`HTTP ${status}`)
  error.response = { status }
  return error
}

describe('mayRetryRequest — a retry must never duplicate a write', () => {
  it('allows idempotent methods', () => {
    for (const method of ['get', 'GET', 'head', 'options']) {
      expect(mayRetryRequest({ method }, httpError(500))).toBe(true)
    }
  })

  it('refuses to retry writes on a server error or a timeout', () => {
    // A timed-out POST /api/interview/start may already have committed.
    expect(mayRetryRequest({ method: 'post' }, httpError(500))).toBe(false)
    expect(mayRetryRequest({ method: 'patch' }, { code: 'ECONNABORTED' })).toBe(false)
    expect(mayRetryRequest({ method: 'put' }, httpError(503))).toBe(false)
    expect(mayRetryRequest({ method: 'delete' }, httpError(502))).toBe(false)
  })

  it('allows a 429 for any method — the request was not processed', () => {
    expect(mayRetryRequest({ method: 'post' }, httpError(429))).toBe(true)
  })

  it('honours an explicit opt-in for a server-idempotent write', () => {
    expect(mayRetryRequest({ method: 'post', retryable: true }, httpError(500))).toBe(true)
  })
})

describe('makeRetryable — integration with an axios instance', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const instanceWith = (statusSequence) => {
    let calls = 0
    const instance = axios.create({
      adapter: async (config) => {
        calls += 1
        const status = statusSequence[calls - 1]
        if (status) {
          const error = new Error(`HTTP ${status}`)
          error.config = config
          error.response = { status, data: {} }
          throw error
        }
        return { data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config }
      },
    })
    makeRetryable(instance, { initialDelay: 1, maxDelay: 2, maxRetries: 2 })
    return { instance, calls: () => calls }
  }

  it('retries a GET on a 500 and succeeds', async () => {
    const { instance, calls } = instanceWith([500, 0])
    const promise = instance.get('/api/things')
    await vi.runAllTimersAsync()
    const response = await promise
    expect(response.data.ok).toBe(true)
    expect(calls()).toBe(2)
  })

  it('does NOT retry a POST on a 500 (would duplicate the write)', async () => {
    const { instance, calls } = instanceWith([500])
    await expect(instance.post('/api/interview/start')).rejects.toMatchObject({
      response: { status: 500 },
    })
    expect(calls()).toBe(1)
  })
})

describe('retryRequest', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('returns the response immediately on success', async () => {
    const fn = vi.fn().mockResolvedValue({ data: { ok: true } })
    const promise = retryRequest(fn)
    await vi.runAllTimersAsync()
    const res = await promise
    expect(res.data.ok).toBe(true)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('retries retryable server errors and succeeds', async () => {
    const fn = vi.fn()
      .mockRejectedValueOnce({ response: { status: 503 } })
      .mockResolvedValueOnce({ data: { ok: true } })
    const promise = retryRequest(fn, { initialDelay: 10 })
    await vi.advanceTimersByTimeAsync(500)
    const res = await promise
    expect(res.data.ok).toBe(true)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('does not retry client errors like 404', async () => {
    const err = { response: { status: 404 } }
    const fn = vi.fn().mockRejectedValue(err)
    await expect(retryRequest(fn)).rejects.toBe(err)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('does not retry auth failures like 401', async () => {
    const err = { response: { status: 401 } }
    const fn = vi.fn().mockRejectedValue(err)
    await expect(retryRequest(fn)).rejects.toBe(err)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('gives up after max retries on persistent network errors', async () => {
    const err = { code: 'ECONNABORTED' }
    const fn = vi.fn().mockRejectedValue(err)
    const promise = retryRequest(fn, { maxRetries: 2, initialDelay: 5 })
    promise.catch(() => {})
    await vi.runAllTimersAsync()
    await expect(promise).rejects.toBe(err)
    // initial attempt + 2 retries
    expect(fn).toHaveBeenCalledTimes(3)
  })
})
