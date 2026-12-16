import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import {
  apiUrl,
  api,
  coalesceAdapter,
  __resetInFlightGetsForTests,
} from './api'
import {
  __resetAuthTokenForTests,
  getAuthToken,
  setAuthToken,
} from '../utils/authToken'
import {
  useCachedQuery,
  clearQueryCache,
  CACHE_KEYS,
} from '../hooks/useCachedQuery'

describe('apiUrl', () => {
  it('returns relative paths untouched when no base URL is configured (dev proxy mode)', async () => {
    vi.stubEnv('VITE_API_BASE_URL', '')
    vi.stubEnv('VITE_API_URL', '')
    vi.resetModules()
    try {
      const { apiUrl: bare } = await import('./api?no-base-url-variant')
      expect(bare('/api/interview/start')).toBe('/api/interview/start')
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  it('returns empty/nullish input unchanged', () => {
    expect(apiUrl('')).toBe('')
    expect(apiUrl(undefined)).toBeUndefined()
  })

  it('passes absolute URLs through without double-prefixing', () => {
    const abs = 'https://api.example.com/api/rag/ask'
    expect(apiUrl(abs)).toBe(abs)
    expect(apiUrl('http://localhost:8000/api/x')).toBe(
      'http://localhost:8000/api/x',
    )
  })

  it('prefixes a configured production base URL exactly once', async () => {
    // Regression guard: in production the SPA rewrite serves index.html for
    // relative fetches, so every raw fetch/SSE/beacon MUST go through apiUrl.
    vi.stubEnv('VITE_API_BASE_URL', 'https://backend.example.com')
    vi.resetModules()
    try {
      const { apiUrl: withBase } = await import('./api?base-url-variant')
      expect(withBase('/api/interview/hint/1')).toBe(
        'https://backend.example.com/api/interview/hint/1',
      )
      expect(withBase('api/relative')).toBe(
        'https://backend.example.com/api/relative',
      )
      expect(withBase('https://other.example.com/api/z')).toBe(
        'https://other.example.com/api/z',
      )
    } finally {
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })
})

describe('request interceptor', () => {
  beforeEach(() => {
    __resetAuthTokenForTests()
    sessionStorage.clear()
  })

  afterEach(() => {
    __resetAuthTokenForTests()
    sessionStorage.clear()
  })

  const requestHandler = () => api.interceptors.request.handlers[0].fulfilled

  it('attaches the Bearer token from secure storage', () => {
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify('tok123')))
    const config = { headers: {} }
    const result = requestHandler()(config)
    expect(result.headers.Authorization).toBe('Bearer tok123')
  })

  it('leaves headers alone when there is no token', () => {
    const config = { headers: {} }
    const result = requestHandler()(config)
    expect(result.headers.Authorization).toBeUndefined()
  })

  it('removes Content-Type for FormData so the browser sets the boundary', () => {
    const form = new FormData()
    const config = {
      headers: { 'Content-Type': 'application/json' },
      data: form,
    }
    const result = requestHandler()(config)
    expect(result.headers['Content-Type']).toBeUndefined()
  })
})

describe('response interceptor — 401 handling', () => {
  let originalLocation

  beforeEach(() => {
    originalLocation = window.location
    delete window.location
    window.location = { pathname: '/student/dashboard', href: '' }
    __resetAuthTokenForTests()
    __resetInFlightGetsForTests()
    clearQueryCache()
    sessionStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    window.location = originalLocation
    __resetAuthTokenForTests()
    __resetInFlightGetsForTests()
    clearQueryCache()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('clears the session, saves return URL, and redirects to /login?reason=session_expired on 401', async () => {
    window.location = {
      pathname: '/student/applications',
      search: '?status=applied',
      hash: '',
      href: '',
    }
    sessionStorage.setItem('_secure_token', btoa('"tok"'))
    const errorHandler = api.interceptors.response.handlers[0].rejected
    const error = {
      response: { status: 401, data: { detail: 'Token expired' } },
      message: 'Unauthorized',
    }

    await expect(errorHandler(error)).rejects.toBe(error)
    expect(sessionStorage.getItem('_secure_token')).toBeNull()
    // H7: the 401 path must also drain the in-memory holder, not just storage
    expect(getAuthToken()).toBeNull()
    expect(sessionStorage.getItem('post_login_redirect')).toBe(
      '/student/applications?status=applied',
    )
    expect(window.location.href).toBe('/login?reason=session_expired')
  })

  it('does not trigger a redirect loop or overwrite post_login_redirect when already on /login', async () => {
    window.location.pathname = '/login'
    const errorHandler = api.interceptors.response.handlers[0].rejected
    const error = {
      response: { status: 401, data: {} },
      message: 'Unauthorized',
    }

    await expect(errorHandler(error)).rejects.toBe(error)
    expect(sessionStorage.getItem('post_login_redirect')).toBeNull()
    expect(window.location.href).toBe('')
  })

  it('does not end the session for a 401 from the change-password credential check', async () => {
    // C22: a wrong current password is a form error. The backend now answers
    // 400, but an older backend still answers 401 — that one 401 must not be
    // mistaken for an expired token and throw the signed-in user out.
    sessionStorage.setItem('_secure_token', btoa('"tok"'))
    setAuthToken('tok')
    const errorHandler = api.interceptors.response.handlers[0].rejected
    const error = {
      response: {
        status: 401,
        data: { detail: 'Current password is incorrect' },
      },
      config: { url: '/api/auth/change-password' },
      message: 'Unauthorized',
    }

    await expect(errorHandler(error)).rejects.toBe(error)
    expect(sessionStorage.getItem('_secure_token')).not.toBeNull()
    expect(getAuthToken()).toBe('tok')
    expect(window.location.href).toBe('')
  })

  it('clears both server-state caches on a 401, exactly like an explicit logout', async () => {
    // Warm both caches while no credential is held, so the identity namespace
    // is `anon` before and after the 401: a re-read below can then only be
    // caused by the clear itself, not by the credential disappearing.
    const userRead = vi
      .fn()
      .mockResolvedValue({ id: 1, email: 'first@example.com' })
    const warmUser = renderHook(() => useCachedQuery(CACHE_KEYS.user, userRead))
    await waitFor(() =>
      expect(warmUser.result.current.data).toEqual({
        id: 1,
        email: 'first@example.com',
      }),
    )
    warmUser.unmount()

    const adapter = vi.fn(async () => ({ data: { current_credits: 60 } }))
    const send = coalesceAdapter(adapter)
    const read = { method: 'get', url: '/api/credits/balance' }
    await send(read)
    await send(read)
    expect(adapter).toHaveBeenCalledTimes(1) // warmed

    sessionStorage.setItem('_secure_token', btoa('"tok"'))
    const errorHandler = api.interceptors.response.handlers[0].rejected
    await expect(
      errorHandler({
        response: { status: 401, data: { detail: 'Token expired' } },
        message: 'Unauthorized',
      }),
    ).rejects.toBeTruthy()

    // The shared query cache is empty: a consumer of the same key re-reads.
    const nextUser = renderHook(() => useCachedQuery(CACHE_KEYS.user, userRead))
    await waitFor(() => expect(userRead).toHaveBeenCalledTimes(2))
    nextUser.unmount()

    // The API client's own read-through cache is empty too: the repeat GET
    // reaches the transport instead of being served from the 2 s window.
    await send(read)
    expect(adapter).toHaveBeenCalledTimes(2)
  })
})

describe('response interceptor — handled 4xx and aborts are not error-level incidents', () => {
  let originalLocation

  beforeEach(() => {
    originalLocation = window.location
    delete window.location
    window.location = { pathname: '/student/dashboard', href: '' }
    __resetAuthTokenForTests()
    __resetInFlightGetsForTests()
    clearQueryCache()
    sessionStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'debug').mockImplementation(() => {})
  })

  afterEach(() => {
    window.location = originalLocation
    __resetAuthTokenForTests()
    __resetInFlightGetsForTests()
    clearQueryCache()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  const rejectViaInterceptor = (error) =>
    api.interceptors.response.handlers[0].rejected(error)

  it('logs a daily-limit 429 at warn with the server detail, never console.error', async () => {
    const error = {
      response: {
        status: 429,
        data: { detail: 'Daily limit reached. Try again tomorrow.' },
      },
      message: 'Request failed with status code 429',
    }

    await expect(rejectViaInterceptor(error)).rejects.toBe(error)

    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledWith(
      'Rate limit exceeded:',
      'Daily limit reached. Try again tomorrow.',
    )
  })

  it('logs a handled 404 at warn and still rejects so the page can render its own answer', async () => {
    const error = {
      response: {
        status: 404,
        data: { detail: 'Job not found or no longer visible' },
      },
      message: 'Request failed with status code 404',
    }

    await expect(rejectViaInterceptor(error)).rejects.toBe(error)

    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalledWith(
      'Not found:',
      'Job not found or no longer visible',
    )
  })

  it('does not log an aborted read as a network error', async () => {
    const error = {
      code: 'ERR_CANCELED',
      name: 'CanceledError',
      config: { url: '/api/job/5', signal: { aborted: true } },
      request: {},
      message: 'canceled',
    }

    await expect(rejectViaInterceptor(error)).rejects.toBe(error)

    expect(console.error).not.toHaveBeenCalled()
  })

  it('keeps genuine 5xx and network failures at error level', async () => {
    const serverError = {
      response: { status: 500, data: { detail: 'Job service is down' } },
      message: 'Request failed with status code 500',
    }
    await expect(rejectViaInterceptor(serverError)).rejects.toBe(serverError)
    expect(console.error).toHaveBeenCalledWith(
      'Server error:',
      'Job service is down',
    )

    console.error.mockClear()
    const networkError = { request: {}, message: 'Network Error' }
    await expect(rejectViaInterceptor(networkError)).rejects.toBe(networkError)
    expect(console.error).toHaveBeenCalledWith(
      'Network error: No response from server',
    )
  })
})

describe('retry policy — a 429 is a decision, not a transient blip', () => {
  const originalAdapter = api.defaults.adapter

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    api.defaults.adapter = originalAdapter
    vi.useRealTimers()
    vi.restoreAllMocks()
    __resetInFlightGetsForTests()
  })

  it('sends a 429 answer submit exactly once and leaves the inline countdown alone', async () => {
    const adapter = vi.fn(async (config) => {
      const error = new Error('Request failed with status code 429')
      error.config = config
      error.response = {
        status: 429,
        data: { detail: 'Please wait 3 seconds between submitting answers.' },
        config,
      }
      throw error
    })
    api.defaults.adapter = adapter

    await expect(
      api.post('/api/interview/answer', {
        session_id: 's1',
        question_id: 1,
        answer_text: 'my answer',
      }),
    ).rejects.toMatchObject({ response: { status: 429 } })

    // No second POST, no backoff timer that could fire another one, and no
    // retry marker on the original config: the page owns the single 429.
    expect(adapter).toHaveBeenCalledTimes(1)
    expect(adapter.mock.calls[0][0]._retry).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('still retries a 500 GET, so the 429 exclusion is specific', async () => {
    let calls = 0
    api.defaults.adapter = vi.fn(async (config) => {
      calls += 1
      if (calls === 1) {
        const error = new Error('Request failed with status code 500')
        error.config = config
        error.response = { status: 500, data: {}, config }
        throw error
      }
      return {
        data: { ok: true },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      }
    })

    const promise = api.get('/api/retry-probe', { cacheFor: 0 })
    promise.catch(() => {})
    await vi.advanceTimersByTimeAsync(1500)

    expect((await promise).data.ok).toBe(true)
    expect(calls).toBe(2)
  })
})
