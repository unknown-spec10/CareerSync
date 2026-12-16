import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'

const mocks = vi.hoisted(() => ({
  clearApiReadCache: vi.fn(),
}))

vi.mock('../api/api', () => ({
  default: {
    defaults: { headers: { common: { Authorization: 'Bearer stale' } } },
  },
  clearApiReadCache: mocks.clearApiReadCache,
}))

vi.mock('./secureStorage', () => ({
  // `getItem` is what the cache's identity scope reads; a session with no
  // stored user is `anon`, which is the isolation each test starts from.
  default: { clear: vi.fn(), getItem: vi.fn(() => null) },
}))

vi.mock('./authToken', () => ({
  clearAuthToken: vi.fn(),
  // The cache's identity scope asks for the active token; none is held here.
  getAuthToken: vi.fn(() => null),
}))

// Spy on the cache reset but keep the real cache, so "logout empties the cache"
// exercises the actual implementation instead of a stub.
vi.mock('../hooks/useCachedQuery', async (importOriginal) => {
  const actual = await importOriginal()
  return { ...actual, clearQueryCache: vi.fn(actual.clearQueryCache) }
})

const { default: api } = await import('../api/api')
const { default: secureStorage } = await import('./secureStorage')
const { clearAuthToken } = await import('./authToken')
const { logout } = await import('./logout')
const { useCachedQuery, clearQueryCache, CACHE_KEYS } =
  await import('../hooks/useCachedQuery')

describe('logout — clears every surface that authenticates a request', () => {
  beforeEach(() => {
    // Isolate the real cache between tests before the call counts are reset.
    clearQueryCache()
    vi.clearAllMocks()
    api.defaults.headers.common['Authorization'] = 'Bearer stale'
  })

  it('clears the in-memory token (the bug this guards against)', () => {
    logout()
    expect(clearAuthToken).toHaveBeenCalledTimes(1)
  })

  it('clears the session mirror and the axios default header', () => {
    logout()
    expect(secureStorage.clear).toHaveBeenCalledTimes(1)
    expect(api.defaults.headers.common['Authorization']).toBeUndefined()
  })

  it('resets both server-state caches at the auth boundary', () => {
    logout()
    expect(clearQueryCache).toHaveBeenCalledTimes(1)
    // The API client's own ~2 s read cache is invisible to clearQueryCache();
    // logout must reset it too or a re-login can be served the old account.
    expect(mocks.clearApiReadCache).toHaveBeenCalledTimes(1)
  })

  it('empties the shared query cache so no account data survives the sign-out', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue({ id: 1, email: 'first@example.com' })

    // The registry entry carries the key and its TTL, so neither is re-declared
    // here (a rename or a TTL change must not need a test edit).
    const first = renderHook(() => useCachedQuery(CACHE_KEYS.user, fetcher))
    await waitFor(() =>
      expect(first.result.current.data).toEqual({
        id: 1,
        email: 'first@example.com',
      }),
    )
    first.unmount()

    logout()

    fetcher.mockResolvedValue({ id: 2, email: 'second@example.com' })
    const second = renderHook(() => useCachedQuery(CACHE_KEYS.user, fetcher))

    await waitFor(() =>
      expect(second.result.current.data).toEqual({
        id: 2,
        email: 'second@example.com',
      }),
    )
    // A warm entry would have skipped the read (and painted the old account).
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('is safe to call twice', () => {
    logout()
    logout()
    expect(clearAuthToken).toHaveBeenCalledTimes(2)
    expect(api.defaults.headers.common['Authorization']).toBeUndefined()
  })
})
