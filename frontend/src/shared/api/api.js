import axios from 'axios'
import { getAuthToken } from '../utils/authToken'
import { endSession } from '../utils/session'
import { savePostLoginRedirect } from '../utils/navigation'
import { makeRetryable, isRequestAborted } from '../utils/apiRetry'

// API Base URL configuration
// In development: uses Vite proxy (/api -> http://localhost:8000/api)
// In production: uses environment variable VITE_API_BASE_URL or VITE_API_URL
export const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_URL || ''

// Resolve a backend API path against the configured base URL.
// Use this for EVERY non-axios request (raw fetch, EventSource, sendBeacon):
// axios calls already go through `baseURL`, but raw fetch() with a relative
// path silently hits the frontend origin in production (where the SPA rewrite
// serves index.html instead of proxying /api).
export const apiUrl = (path) => {
  if (!path) return path
  if (/^https?:\/\//i.test(path)) return path // already absolute
  const base = API_BASE_URL.replace(/\/+$/, '')
  return `${base}${path.startsWith('/') ? '' : '/'}${path}`
}

// Create axios instance with base configuration.
// Credentials are deliberately NOT enabled instance-wide: only the Google
// exchange POST needs the HttpOnly binding cookie, and that request opts in
// with `withCredentials: true` at its call site (LoginPage.jsx).
export const api = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
  timeout: 60000, // 60 second timeout (increased for resume parsing)
})

// Request interceptor for adding auth tokens
api.interceptors.request.use(
  (config) => {
    // Auth token from the in-memory holder (restored from session storage
    // once per page load). Never read the stored copy directly here, so the
    // future httpOnly-cookie migration only touches authToken.js.
    const token = getAuthToken()
    if (token) {
      config.headers.Authorization = `Bearer ${token}`
    }

    // For FormData, don't set Content-Type - let browser set it with boundary
    if (config.data instanceof FormData) {
      delete config.headers['Content-Type']
    }

    return config
  },
  (error) => {
    return Promise.reject(error)
  },
)

// Response interceptor for handling errors globally
api.interceptors.response.use(
  (response) => response,
  (error) => {
    // An aborted read is normal navigation (or a page superseding its own
    // fetch), not a failed request. The caller already ignores it; logging it
    // at error level turns every route change into a phantom incident.
    if (isRequestAborted(error)) {
      console.debug('Request aborted:', String(error.config?.url || ''))
      return Promise.reject(error)
    }

    // Handle common errors
    if (error.response) {
      // Server responded with error status
      const status = error.response.status
      const message = error.response.data?.detail || error.message

      if (status === 401) {
        // Token expired or invalid — a session end like any other, so it goes
        // through the one teardown: the token, the session mirror, the default
        // header and both server-state caches. The current location is
        // preserved first so an interrupted interview can resume after login.
        console.error('Unauthorized:', message)
        // A 401 from the change-password credential check is a wrong current
        // password, not an expired session: the form owns that message. The
        // endpoint answers 400 now; this keeps an older backend's 401 from
        // signing the user out mid-form.
        const credentialCheck = String(error.config?.url || '').includes(
          '/api/auth/change-password',
        )
        if (!credentialCheck) {
          const path = `${window.location.pathname || ''}${window.location.search || ''}${window.location.hash || ''}`
          savePostLoginRedirect(path)
          endSession()

          // Only redirect if not already on login/register pages
          if (
            window.location.pathname !== '/login' &&
            window.location.pathname !== '/register'
          ) {
            window.location.href = '/login?reason=session_expired'
          }
        }
      } else if (status === 404) {
        // The page renders its own not-found/empty state for a 404. The raw
        // Axios error is an expected answer, not an incident — warn only.
        console.warn('Not found:', message)
      } else if (status === 429) {
        // Rate limits are decisions: the caller owns the inline countdown or
        // "try later" message. Logging the raw error at error level double-
        // reports it and breaks the one-failure-one-channel contract.
        console.warn('Rate limit exceeded:', message)
      } else if (status >= 500) {
        console.error('Server error:', message)
      }
    } else if (error.request) {
      // Request made but no response
      console.error('Network error: No response from server')
    } else {
      console.error('Error:', error.message)
    }

    return Promise.reject(error)
  },
)

// Add retry logic for network failures.
// 429 is deliberately absent: a rate-limit response is a decision, not a
// transient blip. Retrying an answer POST produced a second 429 and restarted
// the countdown (and the server may already have recorded the attempt), so the
// original error and its inline "wait N seconds" message must reach the page.
makeRetryable(api, {
  maxRetries: 3,
  retryableStatuses: [408, 500, 502, 503, 504],
})

/**
 * De-duplicate reads across components.
 *
 * Two or three components routinely ask for the same resource for one screen
 * (the dashboard layout and the page both read credits, the applications list
 * and `/api/auth/me`), and a lazy-loaded page often mounts a few hundred
 * milliseconds after the layout. Two rules keep one screen to one request:
 *
 * 1. **In-flight coalescing** — identical concurrent GETs share one promise.
 * 2. **Short read-through cache** (2 s by default) — a repeated GET inside that
 *    window reuses the response, which is what removes the staggered duplicate.
 *    Any write (POST/PATCH/PUT/DELETE) clears the cache immediately, so a read
 *    after a mutation is never stale; `{ cacheFor: 0 }` opts a GET out entirely,
 *    and a request carrying an AbortSignal always bypasses both.
 *
 * Both tables are also an auth boundary of their own: a cached response belongs
 * to the credential it was read under, so `clearApiReadCache()` resets them and
 * `endSession()` (logout, token expiry, 401) calls it. See `readKey` for the
 * identity half of that guarantee.
 */
const DEFAULT_CACHE_MS = 2000
const MAX_CACHED_READS = 50

const inFlightGets = new Map()
const readCache = new Map()

/**
 * Bumped by every reset. A read in flight when the cache is cleared belongs to
 * the table that no longer exists, so its response is returned to its caller but
 * never re-inserted — otherwise a response arriving just after sign-out would
 * repopulate the cache for the next account.
 */
let cacheGeneration = 0

/**
 * Drop every cached and in-flight GET. This is the reset an auth boundary calls
 * (`endSession()`); writes use it too, because a read issued after a mutation
 * must not observe pre-mutation data.
 */
export const clearApiReadCache = () => {
  cacheGeneration += 1
  inFlightGets.clear()
  readCache.clear()
}

/**
 * Fingerprint of the credential a read is issued under. Cache keys include it so
 * two sessions never share a response even if a clear were missed, and so the
 * 2 s window cannot serve account A's `/api/auth/me` to account B. The token is
 * hashed rather than embedded: the cache only has to tell sessions apart, it has
 * no reason to keep a JWT as a map key.
 */
const identityFingerprint = () => {
  const token = getAuthToken()
  if (!token) return 'anon'
  let hash = 0x811c9dc5
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/**
 * Cache key for a read. Cache-busting parameters (`t`, `_`) are ignored on
 * purpose: pages append `?t=<now>` to defeat the browser cache, and two
 * components reading the same resource should still share one request.
 */
const readKey = (config) => {
  const [path, query = ''] = String(config.url || '').split('?')
  const search = new URLSearchParams(query)
  search.delete('t')
  search.delete('_')
  const params = { ...(config.params || {}) }
  delete params.t
  delete params._
  return `${identityFingerprint()}|${path}?${search.toString()}&${JSON.stringify(params)}`
}

/** Test-only: drop pending coalescing entries and cached reads between tests. */
export const __resetInFlightGetsForTests = () => {
  clearApiReadCache()
}

export const coalesceAdapter = (adapter) => async (config) => {
  const method = String(config.method || 'get').toLowerCase()

  // A write invalidates every cached read before it is sent, so a read issued
  // after a mutation cannot observe pre-mutation data. Non-mutating POSTs
  // (such as minting a stateless preview token) may opt out explicitly with
  // `{ invalidateCache: false }`.
  if (method !== 'get') {
    if (config.invalidateCache !== false) {
      clearApiReadCache()
    }
    return (async () => adapter(config))()
  }

  const cacheFor = config.cacheFor ?? DEFAULT_CACHE_MS
  if (config.signal || config.coalesce === false || cacheFor === 0) {
    return adapter(config)
  }

  const key = readKey(config)

  const cached = readCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.response

  const inFlight = inFlightGets.get(key)
  if (inFlight) return inFlight

  // Snapshot the generation so a clear that lands while this read is in flight
  // discards its response instead of caching it under the post-clear state.
  const generation = cacheGeneration

  // Invoke the adapter synchronously so the request starts on the first caller
  // (and a test/observer sees it immediately), then share that promise.
  const request = (async () => {
    try {
      const response = await adapter(config)
      if (generation === cacheGeneration) {
        if (readCache.size >= MAX_CACHED_READS) readCache.clear()
        readCache.set(key, { expiresAt: Date.now() + cacheFor, response })
      }
      return response
    } finally {
      inFlightGets.delete(key)
    }
  })()

  inFlightGets.set(key, request)
  return request
}

// axios stores a list of adapter names by default; resolve it to a function.
const resolveAdapter = () => {
  const adapter = api.defaults.adapter
  if (typeof adapter === 'function') return adapter
  if (typeof axios.getAdapter === 'function') return axios.getAdapter(adapter)
  return null
}

const baseAdapter = resolveAdapter()
if (baseAdapter) {
  api.defaults.adapter = coalesceAdapter(baseAdapter)
}

export default api
