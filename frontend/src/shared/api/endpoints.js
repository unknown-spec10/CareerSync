import api, { apiUrl } from './api'
import { getAuthToken } from '../utils/authToken'

/**
 * Endpoint registry for the calls that do not go through the axios client.
 *
 * The API-contract audit (`scripts/audit-ui-feedback.mjs`) and the backend
 * drift report (`backend/scripts/code_health.py`) are static: they can only see
 * a URL when it is written next to its method. Axios call sites already read
 * that way; SSE `fetch`, `sendBeacon`, the OAuth redirect and the
 * resume-preview link did not. Every such URL is declared
 * here, in one flat `{ method, path }` entry, and the transport builders below
 * are the only place that turn an entry into a request.
 *
 * Paths use `:param` placeholders. They are literal strings on purpose: a
 * template literal with `${...}` is harder for a static analyzer to read, and
 * the backend contract only needs the shape.
 */
export const ENDPOINTS = {
  interviewHint: { method: 'GET', path: '/api/interview/hint/:answerId' },
  interviewSkillGap: { method: 'GET', path: '/api/interview/skill-gap-analysis/:sessionId' },
  interviewFeedback: { method: 'GET', path: '/api/interview/feedback/:questionId' },
  interviewAbandonBeacon: { method: 'POST', path: '/api/interview/abandon-beacon/:sessionId' },
  googleLogin: { method: 'GET', path: '/api/auth/google/login' },
  resumePreview: { method: 'GET', path: '/api/student/resume/preview' },
}

const fillPath = (template, params = {}) =>
  template.replace(/:([A-Za-z0-9_]+)/g, (token, key) => {
    const value = params[key]
    return value === undefined || value === null ? token : encodeURIComponent(String(value))
  })

/** Absolute URL for a registry entry, resolved against the configured API base. */
export const endpointUrl = (name, params = {}) => {
  const endpoint = typeof name === 'string' ? ENDPOINTS[name] : name
  if (!endpoint) throw new Error(`Unknown API endpoint: ${String(name)}`)
  return apiUrl(fillPath(endpoint.path, params))
}

/**
 * Auth header for a non-axios request. This mirrors the axios request
 * interceptor: the in-memory token holder is authoritative, never the stored
 * copy. Beacons cannot carry headers, so they use their own HMAC query token.
 */
export const authHeaders = () => {
  const token = getAuthToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

/** Raw streaming `fetch` for an SSE registry endpoint, authenticated like axios. */
export const fetchEndpoint = (name, params = {}, { signal } = {}) =>
  fetch(endpointUrl(name, params), { headers: authHeaders(), signal })

/** Single-use HMAC URL for the tab-close abandon beacon. */
export const abandonBeaconUrl = (sessionId, token) =>
  `${endpointUrl('interviewAbandonBeacon', { sessionId })}?abandon_token=${encodeURIComponent(token)}`

/** Google OAuth entry point. Same absolute/relative rules as the old call site. */
export const oauthRedirectUrl = (provider) => {
  const base = api.defaults?.baseURL || window.location.origin
  return `${base}${ENDPOINTS.googleLogin.path}?role=${encodeURIComponent(provider)}`
}

/** Purpose-bound resume preview/download URL; empty until a token exists. */
export const resumePreviewUrl = (token) =>
  token ? `${endpointUrl('resumePreview')}?token=${encodeURIComponent(token)}` : ''

export default ENDPOINTS
