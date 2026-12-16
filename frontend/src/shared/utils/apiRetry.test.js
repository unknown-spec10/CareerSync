import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import axios from 'axios'
import {
  retryRequest,
  makeRetryable,
  mayRetryRequest,
  isRequestAborted,
  isHandledClientError,
  logApiFailure,
} from './apiRetry'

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
    expect(mayRetryRequest({ method: 'patch' }, { code: 'ECONNABORTED' })).toBe(
      false,
    )
    expect(mayRetryRequest({ method: 'put' }, httpError(503))).toBe(false)
    expect(mayRetryRequest({ method: 'delete' }, httpError(502))).toBe(false)
  })

  it('allows a 429 for any method — the request was not processed', () => {
    expect(mayRetryRequest({ method: 'post' }, httpError(429))).toBe(true)
  })

  it('honours an explicit noRetry opt-out even for a 429', () => {
    // POST /interview/start is paid: a rate-limit retry only changes the toast.
    expect(
      mayRetryRequest({ method: 'post', noRetry: true }, httpError(429)),
    ).toBe(false)
    expect(
      mayRetryRequest({ method: 'get', noRetry: true }, httpError(500)),
    ).toBe(false)
  })

  it('honours an explicit opt-in for a server-idempotent write', () => {
    expect(
      mayRetryRequest({ method: 'post', retryable: true }, httpError(500)),
    ).toBe(true)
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
        return {
          data: { ok: true },
          status: 200,
          statusText: 'OK',
          headers: {},
          config,
        }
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
    const fn = vi
      .fn()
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

  it('never retries an aborted read, even when the request opted into retries', async () => {
    const err = Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' })
    const fn = vi.fn().mockRejectedValue(err)

    await expect(
      retryRequest(fn, { retryable: true, initialDelay: 1 }),
    ).rejects.toBe(err)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('handled client errors — error level and retry classification', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('recognises every axios cancellation shape', () => {
    expect(isRequestAborted({ code: 'ERR_CANCELED' })).toBe(true)
    expect(isRequestAborted({ name: 'CanceledError' })).toBe(true)
    expect(isRequestAborted({ config: { signal: { aborted: true } } })).toBe(
      true,
    )
    expect(isRequestAborted(httpError(500))).toBe(false)
  })

  it('treats 4xx and aborts as handled but leaves 5xx and network failures as incidents', () => {
    for (const status of [402, 404, 429]) {
      expect(isHandledClientError(httpError(status))).toBe(true)
    }
    expect(isHandledClientError({ code: 'ERR_CANCELED' })).toBe(true)
    expect(isHandledClientError(httpError(500))).toBe(false)
    expect(isHandledClientError({ code: 'ECONNABORTED' })).toBe(false)
  })

  it('logs handled failures at warn and genuine failures at error', () => {
    logApiFailure('read failed', httpError(404))
    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledWith('read failed', expect.anything())

    console.warn.mockClear()
    logApiFailure('read failed', httpError(500))
    expect(console.error).toHaveBeenCalledWith('read failed', expect.anything())
    expect(console.warn).not.toHaveBeenCalled()
  })
})

describe('makeRetryable — cancellations', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('does not retry an aborted GET', async () => {
    let calls = 0
    const instance = axios.create({
      adapter: async (config) => {
        calls += 1
        const error = Object.assign(new Error('canceled'), {
          code: 'ERR_CANCELED',
        })
        error.config = config
        throw error
      },
    })
    makeRetryable(instance, { initialDelay: 1, maxRetries: 2 })

    await expect(instance.get('/api/things')).rejects.toMatchObject({
      code: 'ERR_CANCELED',
    })
    expect(calls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
