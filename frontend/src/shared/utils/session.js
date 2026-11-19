import api, { clearApiReadCache } from '../api/api'
import secureStorage from './secureStorage'
import { clearAuthToken } from './authToken'
import { clearQueryCache } from '../hooks/useCachedQuery'

/**
 * End the current session on every surface at once.
 *
 * This is the *only* teardown for a signed-in session, so no path can end one
 * and leave a credential or another account's server state behind. Clearing
 * storage alone is not enough:
 *
 *  - the JWT's authoritative copy lives in memory (`authToken.js`) and the axios
 *    request interceptor re-attaches it from there, so a request issued after a
 *    storage-only sign-out would still be authenticated;
 *  - the axios default `Authorization` header is a second copy of the same
 *    credential;
 *  - the shared query cache holds `user` (5 min) and `credits` (30 s) entries,
 *    and the API client keeps its own ~2 s read-through cache. Either would
 *    serve the account that just left to the next one — the expiry and 401
 *    paths left both untouched, which is the bug this closes.
 *
 * `clearQueryCache()` also moves to a fresh cache namespace and makes a read
 * still in flight non-current, so a response arriving just after the teardown is
 * discarded instead of repopulating the cache for whoever signs in next.
 *
 * Imported by api.js, which imports this module; the cycle is safe because `api`
 * is only dereferenced when `endSession()` runs, never at module evaluation.
 */
export const endSession = () => {
  clearAuthToken()
  secureStorage.clear()
  delete api.defaults.headers.common['Authorization']
  clearQueryCache()
  clearApiReadCache()
}
