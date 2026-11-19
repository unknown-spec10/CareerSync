import api from './api'
import { getApiError } from '../utils/apiError'

/**
 * The one definition of the app's two shared reads.
 *
 * `user` and `credits` are read by five surfaces (the dashboard layout, the
 * login page, the upgrade page, the profile page and the recommendations hook)
 * and each used to declare its own copy of the request. Those copies disagreed
 * on the part that matters after a failure: some returned `response.data` while
 * others normalized it to null, some logged a warning, some logged an error and
 * one threw the raw axios rejection. A single definition makes the data shape
 * and the error policy the same everywhere, and a caller that genuinely needs
 * different *handling* keeps it in the caller — `useCachedQuery` records the
 * failure and each surface decides whether to show an alert, a toast or nothing
 * (a background resync). The fetch itself never silently swallows anything.
 *
 * Error policy:
 *  - the user-facing message comes from `getApiError`, which handles the
 *    string / FastAPI-422-array / nested shapes in one place;
 *  - the failure is logged once, here, with that message;
 *  - the rejection is rethrown as an `Error` carrying the normalized `message`
 *    *and* the original `response`, so a caller that renders `getApiError(err,
 *    fallback)` still gets the backend detail while `err.message` is already
 *    readable.
 *
 * Both reads resolve `response.data ?? null`: `undefined` is `useCachedQuery`'s
 * "never loaded" marker, so a 204/short payload must settle as null instead of
 * leaving a surface spinning forever.
 */

const readFailure = (err, fallback) => {
  const message = getApiError(err, fallback)
  // One log per failed read. The caller decides what the user sees; an
  // unobserved read (a background refresh) still leaves a trace.
  console.error(message, err)
  const failure = new Error(message)
  failure.cause = err
  failure.response = err?.response
  failure.status = err?.response?.status ?? null
  return failure
}

/** GET /api/auth/me — the signed-in account, as the server currently has it. */
export const loadCurrentUser = async () => {
  try {
    const response = await api.get('/api/auth/me')
    return response.data ?? null
  } catch (err) {
    throw readFailure(err, 'Failed to load your account details')
  }
}

/** GET /api/credits/balance — the student wallet the header renders. */
export const loadCredits = async () => {
  try {
    const response = await api.get('/api/credits/balance')
    return response.data ?? null
  } catch (err) {
    throw readFailure(err, 'Failed to load your credit balance')
  }
}
