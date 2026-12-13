import { apiUrl } from './api'
import { authHeaders, endpointUrl } from './endpoints'
import { setAuthToken } from '../utils/authToken'
import { endSession } from '../utils/session'

/**
 * POST + named-event SSE via fetch/ReadableStream (EventSource cannot POST,
 * carry the bearer token, or abort cleanly). Frames are split on blank
 * lines; `event:`/`data:` lines are parsed as JSON payloads.
 *
 * 401 handling: raw fetch bypasses the axios interceptors, and a
 * 45-minute interview can outlive an access token. On 401 we try the
 * refresh seam ONCE and retry the request once with the fresh token.
 * Verified 2026-12-10: there is no refresh endpoint or helper in this
 * codebase yet (access tokens live 24h; axios 401 = end session), so the
 * seam currently always falls through to the axios-mirroring behaviour —
 * preserve an interrupted interview's location, end the session, go to
 * login. When a refresh endpoint lands, retry-once starts working with no
 * call-site changes.
 */
export async function tryRefreshAccessToken() {
  try {
    const resp = await fetch(apiUrl('/api/auth/refresh'), {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    if (!resp.ok) return false
    const data = await resp.json().catch(() => null)
    const token = data?.access_token || data?.token
    if (!token) return false
    setAuthToken(token)
    return true
  } catch {
    return false
  }
}

function handleUnauthorized() {
  // Mirror api.js's 401 interceptor: preserve the interview location so a
  // re-login can resume the paid session instead of stranding it.
  try {
    const path = window.location.pathname + window.location.search
    if (path.startsWith('/dashboard/interview/')) {
      sessionStorage.setItem('post_login_redirect', path)
    }
  } catch {
    // storage may be unavailable — still redirect to login
  }
  endSession()
  if (window.location.pathname !== '/login' && window.location.pathname !== '/register') {
    window.location.href = '/login'
  }
}

export async function streamNamedSse(endpointName, params, body, { signal, onEvent } = {}) {
  const doFetch = () =>
    fetch(endpointUrl(endpointName, params), {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })

  let resp = await doFetch()
  if (resp.status === 401) {
    const refreshed = await tryRefreshAccessToken()
    if (refreshed && !signal?.aborted) {
      resp = await doFetch()
    } else {
      handleUnauthorized()
      throw new Error('HTTP 401')
    }
  }
  if (!resp.ok || !resp.body) {
    // Carry the server's detail (e.g. the 429 pacing message) on an
    // axios-shaped error so getApiError can surface it at the call site.
    let data = null
    try {
      data = await resp.json()
    } catch {
      data = null
    }
    const error = new Error(`HTTP ${resp.status}`)
    error.status = resp.status
    error.response = { status: resp.status, data }
    throw error
  }

  const reader = resp.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    for (;;) {
      const idx = buffer.indexOf('\n\n')
      if (idx === -1) break
      const raw = buffer.slice(0, idx).replace(/\r\n/g, '\n')
      buffer = buffer.slice(idx + 2)
      let event = 'message'
      let data = ''
      for (const line of raw.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7).trim()
        else if (line.startsWith('data: ')) data += line.slice(6)
        else if (line.startsWith(':')) { /* heartbeat comment */ }
      }
      if (data) {
        try {
          onEvent?.(event, JSON.parse(data))
        } catch {
          /* ignore malformed frame */
        }
      }
    }
  }
}

export default streamNamedSse
