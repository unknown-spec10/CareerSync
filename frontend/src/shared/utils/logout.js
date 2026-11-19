import { endSession } from './session'

/**
 * The single logout path.
 *
 * A sign-out is a session end and nothing more specific: `endSession()` drops
 * the token from memory and its restore mirror, the default Authorization
 * header, and both server-state caches (the shared query cache and the API
 * client's short read-through cache). Token expiry and a 401 call the same
 * function, so "logged out" and "session ended" cannot drift apart.
 *
 * Kept as its own named export because a sign-out is also a user-meaningful
 * event the UI calls (`Navbar`, `SecuritySection`, the dashboard layout), while
 * `endSession()` is the mechanism.
 */
export const logout = () => {
  endSession()
}
