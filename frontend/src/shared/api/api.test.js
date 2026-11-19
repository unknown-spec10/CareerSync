import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { apiUrl, api, coalesceAdapter, __resetInFlightGetsForTests } from './api'
import { __resetAuthTokenForTests, getAuthToken } from '../utils/authToken'
import { useCachedQuery, clearQueryCache, CACHE_KEYS } from '../hooks/useCachedQuery'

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
    expect(apiUrl('http://localhost:8000/api/x')).toBe('http://localhost:8000/api/x')
  })

  it('prefixes a configured production base URL exactly once', async () => {
    // Regression guard: in production the SPA rewrite serves index.html for
    // relative fetches, so every raw fetch/SSE/beacon MUST go through apiUrl.
    vi.stubEnv('VITE_API_BASE_URL', 'https://backend.example.com')
    vi.resetModules()
    try {
      const { apiUrl: withBase } = await import('./api?base-url-variant')
      expect(withBase('/api/interview/hint/1')).toBe('https://backend.example.com/api/interview/hint/1')
      expect(withBase('api/relative')).toBe('https://backend.example.com/api/relative')
      expect(withBase('https://other.example.com/api/z')).toBe('https://other.example.com/api/z')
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
    const config = { headers: { 'Content-Type': 'application/json' }, data: form }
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

  it('clears the session and redirects to /login on 401', async () => {
    sessionStorage.setItem('_secure_token', btoa('"tok"'))
    const errorHandler = api.interceptors.response.handlers[0].rejected
    const error = { response: { status: 401, data: { detail: 'Token expired' } }, message: 'Unauthorized' }

    await expect(errorHandler(error)).rejects.toBe(error)
    expect(sessionStorage.getItem('_secure_token')).toBeNull()
    // H7: the 401 path must also drain the in-memory holder, not just storage
    expect(getAuthToken()).toBeNull()
    expect(window.location.href).toBe('/login')
  })

  it('does not trigger a redirect loop when already on /login', async () => {
    window.location.pathname = '/login'
    const errorHandler = api.interceptors.response.handlers[0].rejected
    const error = { response: { status: 401, data: {} }, message: 'Unauthorized' }

    await expect(errorHandler(error)).rejects.toBe(error)
    expect(window.location.href).toBe('')
  })

  it('clears both server-state caches on a 401, exactly like an explicit logout', async () => {
    // Warm both caches while no credential is held, so the identity namespace
    // is `anon` before and after the 401: a re-read below can then only be
    // caused by the clear itself, not by the credential disappearing.
    const userRead = vi.fn().mockResolvedValue({ id: 1, email: 'first@example.com' })
    const warmUser = renderHook(() => useCachedQuery(CACHE_KEYS.user, userRead))
    await waitFor(() => expect(warmUser.result.current.data).toEqual({ id: 1, email: 'first@example.com' }))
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
      errorHandler({ response: { status: 401, data: { detail: 'Token expired' } }, message: 'Unauthorized' })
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
