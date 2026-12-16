/**
 * Which authenticated identity a cached value belongs to.
 *
 * The JWT's `sub` claim is the authority: the API mints every session token from
 * the user row (`{"sub": str(user.id)}`), so it names the account a request is
 * made for. The stored session user's `id` is the fallback — it is what paints a
 * session before a token is restored — and `anon` covers a visit with no session
 * at all.
 *
 * This is a cache *key* input, never an authorization decision: the token is
 * decoded, not verified, and the server still authorizes every request. Its only
 * job is to make two sessions unable to read each other's cached entry, which is
 * the second line of defence behind `endSession()`: even if a clear were missed,
 * a new identity simply looks in a namespace that has never held a value.
 */

import { getAuthToken } from './authToken'
import secureStorage from './secureStorage'

/** Decode a JWT payload without verifying it. Null for anything unreadable. */
const decodePayload = (token) => {
  if (typeof token !== 'string') return null
  const part = token.split('.')[1]
  if (!part) return null
  try {
    // JWT payloads are base64url, which `atob` does not accept as-is.
    const normalized = part.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
    const payload = JSON.parse(atob(padded))
    return payload && typeof payload === 'object' ? payload : null
  } catch {
    // An opaqued or malformed token has no identity to report; callers fall
    // back to the stored session user (and `anon` if there is none).
    return null
  }
}

/**
 * The `sub` claim of a token, as a string. Null when the token carries none —
 * a non-JWT token (tests, an older opaque credential) cannot contradict a
 * payload, and callers treat that as "no identity to check against".
 */
export const tokenSubject = (token) => {
  const subject = decodePayload(token)?.sub
  if (subject === undefined || subject === null || subject === '') return null
  return String(subject)
}

/**
 * A stable string naming the signed-in account, used as a cache namespace.
 * Only ever compared to itself; the format is not part of any API.
 */
export const sessionIdentity = () => {
  const subject = tokenSubject(getAuthToken())
  if (subject) return `u:${subject}`

  const stored = secureStorage.getItem('user')
  if (stored && stored.id !== undefined && stored.id !== null)
    return `u:${stored.id}`

  return 'anon'
}
