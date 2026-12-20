import api from './api'
import { getApiError } from '../utils/apiError'
import { logApiFailure } from '../utils/apiRetry'

/**
 * The one definition of the app's three shared reads.
 *
 * `user`, `credits` and `applications` are each read by several surfaces (the
 * dashboard layout, the login page, the upgrade page, the profile page, the
 * recommendations hook, the job board, job details, My Applications and the
 * dashboard) and each surface used to declare its own copy of the request.
 * Those copies disagreed on the part that matters after a failure: some
 * returned `response.data` while others normalized it to null, some logged a
 * warning, some logged an error and one threw the raw axios rejection. A single
 * definition makes the data shape and the error policy the same everywhere, and
 * a caller that genuinely needs different *handling* keeps it in the caller —
 * `useCachedQuery` records the failure and each surface decides whether to show
 * an alert, a toast or nothing (a background resync). The fetch itself never
 * silently swallows anything.
 *
 * Error policy:
 *  - the user-facing message comes from `getApiError`, which handles the
 *    string / FastAPI-422-array / nested shapes in one place;
 *  - the failure is logged once, here, through the shared level-aware logger
 *    (handled 4xx/aborts at warn, 5xx and network failures at error);
 *  - the rejection is rethrown as an `Error` carrying the normalized `message`
 *    *and* the original `response`, so a caller that renders `getApiError(err,
 *    fallback)` still gets the backend detail while `err.message` is already
 *    readable.
 *
 * Every read resolves a defined value: `undefined` is `useCachedQuery`'s "never
 * loaded" marker, so a 204/short payload must settle as null (or `[]` for the
 * list) instead of leaving a surface spinning forever.
 */

const readFailure = (err, fallback) => {
  const message = getApiError(err, fallback)
  // One log per failed read. The caller decides what the user sees; an
  // unobserved read (a background refresh) still leaves a trace. A handled 4xx
  // or a cancelled read is a warn, not an incident-level error.
  logApiFailure('Shared API read failed:', err)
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
    // A verified student with no applicant row yet gets 404 from the balance
    // route. That is the onboarding state, not a failed read: the shell renders
    // a zero wallet and the dashboard offers resume upload.
    if (err?.response?.status === 404) return null
    throw readFailure(err, 'Failed to load your credit balance')
  }
}

/**
 * GET /api/credits/transactions — the student's credit ledger.
 * A 404 means no applicant profile exists yet (new account onboarding state),
 * not a failed read, so it settles as null.
 */
export const loadCreditTransactions = async () => {
  try {
    const response = await api.get('/api/credits/transactions')
    return Array.isArray(response.data) ? response.data : []
  } catch (err) {
    if (err?.response?.status === 404) return null
    throw readFailure(err, 'Unable to load your credit history')
  }
}

/**
 * GET /api/student/applications/jobs — the student's tracked applications.
 *
 * This is the only place in `src/` that names the endpoint: the layout bell,
 * the job board's Applied badges, the job-details "already applied" check, the
 * dashboard stats and the board itself all read it through
 * `useCachedQuery(CACHE_KEYS.applications, loadApplications)`, and a write
 * invalidates that key instead of each surface keeping (and re-fetching) its
 * own copy. `src/test/applicationReadOwner.test.js` fails the suite if a
 * second owner appears.
 *
 * The endpoint has answered with a bare array, `{ applications }` and
 * `{ jobs }` at different points; normalising here is what removed the five
 * divergent `?? []` copies. The resolved value is always an array — never
 * `undefined`, which the cache would read as "never loaded".
 *
 * No `?t=` cache-buster: the axios instance's read-through cache ignores it and
 * clears on every write, and the shared entry (plus `invalidate`) is what makes
 * a read after a mutation fresh.
 */
export const loadApplications = async () => {
  try {
    const response = await api.get('/api/student/applications/jobs')
    const data = response.data
    if (Array.isArray(data)) return data
    if (Array.isArray(data?.applications)) return data.applications
    if (Array.isArray(data?.jobs)) return data.jobs
    return []
  } catch (err) {
    throw readFailure(err, 'Failed to load your applications')
  }
}

/**
 * GET /api/student/applicant — the student's applicant record.
 * A 404 means no applicant row exists yet (new account onboarding state),
 * not a failed read, so it settles as null.
 */
export const loadStudentApplicant = async () => {
  try {
    const response = await api.get('/api/student/applicant')
    return response.data ?? null
  } catch (err) {
    if (err?.response?.status === 404) return null
    throw readFailure(err, 'Failed to load your profile')
  }
}

/** GET /api/student/profile — the student's parsed resume and profile details. */
export const loadStudentProfile = async () => {
  try {
    const response = await api.get('/api/student/profile')
    return response.data ?? null
  } catch (err) {
    throw readFailure(err, 'Failed to load your resume details')
  }
}

/**
 * GET /api/student/resume/scorecard — the student's rule-based ATS scorecard.
 * A 404 means nothing has been parsed yet, not a failed read, so it settles as null.
 */
export const loadResumeScorecard = async () => {
  try {
    const response = await api.get('/api/student/resume/scorecard')
    return response.data ?? null
  } catch (err) {
    if (err?.response?.status === 404) return null
    throw readFailure(err, 'Failed to load your ATS scorecard')
  }
}

/**
 * GET /api/recommendations/:profileId?more_limit=0 — top recommendations slice
 * and remainder count for the student dashboard.
 */
export const loadDashboardRecommendations = async (profileId) => {
  try {
    const response = await api.get(`/api/recommendations/${profileId}?more_limit=0`)
    const data = response.data || {}
    const recommended = Array.isArray(data.recommended) ? data.recommended : []
    const moreTotal =
      data.more_total ?? (Array.isArray(data.more_matches) ? data.more_matches.length : 0)
    return { recommended, moreTotal }
  } catch (err) {
    throw readFailure(err, 'Failed to load your recommendations')
  }
}

/** GET /api/live-interview/history — the student's live mock interview sessions. */
export const loadLiveInterviewHistory = async () => {
  try {
    const response = await api.get('/api/live-interview/history')
    return Array.isArray(response.data) ? response.data : []
  } catch (err) {
    if (err?.response?.status === 404) return []
    throw readFailure(err, 'Failed to load your interview history')
  }
}

/** GET /api/student/notifications — persisted in-app job alert feed for students. */
export const loadNotifications = async () => {
  try {
    const response = await api.get('/api/student/notifications')
    const data = response.data
    const notifications = Array.isArray(data?.notifications) ? data.notifications : []
    const unread_count = typeof data?.unread_count === 'number'
      ? data.unread_count
      : notifications.filter((item) => !item.is_read).length
    return { notifications, unread_count }
  } catch (err) {
    throw readFailure(err, 'Failed to load your notifications')
  }
}
