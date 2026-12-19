import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import api from '../../../shared/api/api'
import { loadCurrentUser, loadStudentProfile } from '../../../shared/api/queries'
import { getApiError } from '../../../shared/utils/apiError'
import {
  useCachedQuery,
  fetchCachedQuery,
  setCachedQueryData,
  CACHE_KEYS,
} from '../../../shared/hooks/useCachedQuery'
import { extractEducationCgpa } from '../utils/profileCompletion'
import { hasParsedResumeData } from '../../../shared/utils/resumeData'

const EMPTY_PROFILE = {
  full_name: '',
  email: '',
  phone: '',
  jee_rank: null,
  cgpa: null,
  location: '',
  skills: [],
  profile_picture_url: '',
}

/**
 * Values the parsed resume can contribute when the account has none. The
 * original page derived the personal fields from the resume this way; the draft
 * keeps that fallback so editing starts from what the page displays.
 */
const fromResume = (resumeData) => ({
  full_name: resumeData?.personal_info?.name || resumeData?.display_name || '',
  email: resumeData?.personal_info?.email || '',
  phone: resumeData?.personal_info?.phone || '',
  location: resumeData?.personal_info?.location || '',
  jee_rank: resumeData?.jee_rank ?? null,
  cgpa: resumeData?.cgpa || extractEducationCgpa(resumeData?.education),
  skills: Array.isArray(resumeData?.skills) ? resumeData.skills : [],
})

const isBlank = (value) =>
  value === '' ||
  value === null ||
  value === undefined ||
  (Array.isArray(value) && value.length === 0)

/** Map the shared `user` payload (with its resume fallback) onto the draft. */
const toProfile = (user, resumeData) => {
  const fallback = fromResume(resumeData)
  return {
    full_name: user.name || fallback.full_name,
    email: user.email || fallback.email,
    phone: user.phone || fallback.phone,
    jee_rank: user.jee_rank || fallback.jee_rank,
    cgpa: user.cgpa || fallback.cgpa || null,
    location: user.location || fallback.location,
    skills: Array.isArray(user.skills) && user.skills.length > 0 ? user.skills : fallback.skills,
    profile_picture_url: user.profile_picture_url || '',
  }
}

export { hasParsedResumeData } from '../../../shared/utils/resumeData'

/**
 * The opaque applicant key the API exposes (`app_<32 hex>`, AGENTS.md #1).
 *
 * `/api/student/profile` returns it under `applicant_id` and the integer DB key
 * under `id`; the integer belongs only to endpoints that explicitly require an
 * integer. A stale payload that still carries a number under `applicant_id` is
 * ignored rather than sent in the opaque slot.
 */
export const profileApplicantKey = (resumeData) =>
  typeof resumeData?.applicant_id === 'string' ? resumeData.applicant_id : null

/**
 * useProfileOverview — the page's read model: identity (`/api/auth/me`), the
 * parsed resume blob (`/api/student/profile`), the credit balance
 * (`/api/credits/balance`) and the recommendation jobs that populate the
 * scorecard selector.
 *
 * Identity and the parsed resume are read through the shared cache (`user` and
 * `studentProfile`), so navigating here from `StudentDashboard` or `JobsPage`
 * reuses fresh cached data with 0 initial requests while mutations invalidate
 * and refresh every consumer together. Recommendations stay local to this hook.
 *
 *   - `refreshProfile`/`refreshCredits` re-read the shared entries; their names
 *     are unchanged for callers.
 *   - `reload()` is the page alert's Retry: it re-reads every section, including
 *     a cached read the cache itself will not retry after a failure.
 *   - `refreshResume({ reportError })` is also the upload poll's read path. The
 *     poll passes `reportError: false` so a transient poll failure is retried
 *     silently instead of replacing the page with the load-failure alert.
 *   - `refreshRecommendations` is the narrower reload the scorecard selector
 *     needs after a parse settles.
 *   - `editing` tells the draft seeding whether an unsaved edit is on screen:
 *     while it is, a background revalidation may only fill blank fields.
 *
 * Recommendations are keyed on `resumeData.applicant_id` (the opaque string),
 * so they load once when the id appears, not once per parse-poll tick.
 */
export function useProfileOverview({ editing = false }) {
  const [profile, setProfile] = useState(EMPTY_PROFILE)
  const [recommendations, setRecommendations] = useState([])
  const [reloadingResume, setReloadingResume] = useState(false)
  const [resumeError, setResumeError] = useState(null)
  const [suppressCachedResumeError, setSuppressCachedResumeError] = useState(false)

  // Read through a ref: the seeding effect must know whether the page is
  // currently editing without re-seeding just because that flag toggled.
  const editingRef = useRef(editing)
  editingRef.current = editing

  // Identity is the shared read from `shared/api/queries.js`; this page only
  // renders it (and reports its failure through its own channel). The wallet is
  // owned by the shell and the credits drawer, so this page never reads it.
  const {
    data: user,
    error: userError,
    loading: userLoading,
    refetch: refetchUser,
  } = useCachedQuery(CACHE_KEYS.user, loadCurrentUser)

  // The parsed resume is backed by the shared 2-minute `studentProfile` cache
  // so mounting StudentProfile after StudentDashboard or JobsPage paints
  // immediately with 0 extra requests.
  const {
    data: cachedResumeData,
    error: cachedResumeError,
    loading: cachedResumeLoading,
  } = useCachedQuery(CACHE_KEYS.studentProfile, loadStudentProfile)
  const resumeData = cachedResumeData ?? null
  const loadingResumeData = cachedResumeLoading || reloadingResume

  const setResumeData = useCallback((valueOrUpdater) => {
    setCachedQueryData(CACHE_KEYS.studentProfile, valueOrUpdater)
  }, [])

  // `profile` stays an editable draft — the page writes field edits and the
  // avatar URL into it — so the shared entry seeds it instead of rendering
  // through it. While the page is editing, a background revalidation (the
  // layout's resync, the profile-picture event's invalidate) may only fill
  // fields that are still blank; otherwise the server copy would clobber an
  // unsaved edit. Layout effect, not effect: the page stops loading at the same
  // moment the identity arrives, so seeding after paint would show a frame of
  // empty fields.
  useLayoutEffect(() => {
    if (!user) return
    setProfile((prev) => {
      const seeded = toProfile(user, resumeData)
      if (!editingRef.current) return seeded

      let changed = false
      const next = { ...prev }
      Object.entries(seeded).forEach(([field, value]) => {
        if (isBlank(prev[field]) && !isBlank(value)) {
          next[field] = value
          changed = true
        }
      })
      return changed ? next : prev
    })
  }, [user, resumeData])

  // The page alert is derived from the reads, not latched: the cache clears
  // `userError` / `cachedResumeError` when a retry begins, so a successful
  // retry dismisses the alert without `reload()` being the only way to reset it.
  useEffect(() => {
    // Suppression is only for the silent post-mutation refresh failure; once the
    // shared error clears (retry success or cache write), re-enable surfacing it.
    if (!cachedResumeError && suppressCachedResumeError) {
      setSuppressCachedResumeError(false)
    }
  }, [cachedResumeError, suppressCachedResumeError])

  const effectiveResumeError =
    resumeError ||
    (!suppressCachedResumeError && cachedResumeError
      ? getApiError(cachedResumeError, 'Your profile details could not be loaded.')
      : null)
  const error = userError
    ? getApiError(userError, 'Failed to load profile')
    : effectiveResumeError

  useEffect(() => {
    if (!userError) return
    console.error('Error fetching profile:', userError)
  }, [userError])

  const refreshProfile = useCallback(() => refetchUser(), [refetchUser])

  const refreshRecommendations = useCallback(async (applicantKey) => {
    if (!applicantKey) return
    try {
      const recRes = await api.get(`/api/recommendations/${applicantKey}?more_limit=0`)
      // `recommended` is the top slice; `more_matches` is paged on demand.
      setRecommendations(recRes.data.recommended || [])
    } catch (err) {
      // silent-ok: optional scorecard job selector; General Scan still works
      console.error('Failed to load recommendations:', err)
    }
  }, [])

  const refreshResume = useCallback(async ({ reportError = true } = {}) => {
    // A retry clears the alert while it runs; a failure re-sets it below.
    if (reportError) {
      setResumeError(null)
      setSuppressCachedResumeError(false)
    }
    try {
      const data = await fetchCachedQuery(
        CACHE_KEYS.studentProfile,
        loadStudentProfile,
        { force: true }
      )
      setSuppressCachedResumeError(false)
      return data
    } catch (err) {
      // The parsed resume feeds education, experience and skills; without it
      // the page would claim there is no data. The page-level alert is the
      // existing channel, and its Retry reloads every section.
      if (!reportError) {
        setSuppressCachedResumeError(true)
        throw err
      }
      setResumeError(getApiError(err, 'Your profile details could not be loaded.'))
      return null
    }
  }, [])

  // A cache entry that was already failing when this page mounted (e.g. the
  // layout's read) is not retried automatically. Capture that once so the page
  // attempts its own read instead of showing the alert for a read it never made.
  const userNeedsRetry = useRef(Boolean(userError))
  const resumeNeedsRetry = useRef(Boolean(cachedResumeError))

  // Mount: both identity and parsed resume are read by their cached queries
  // above, which fetch only when the shared entry is missing or stale — so
  // mounting this page reuses fresh cached data without duplicating requests.
  useEffect(() => {
    if (userNeedsRetry.current) refetchUser()
    if (resumeNeedsRetry.current) refreshResume()
  }, [refetchUser, refreshResume])

  // The page alert's Retry. Re-reads every section, including the shared keys:
  // the cache deliberately does not retry a failed read on its own.
  const reload = useCallback(() => {
    setReloadingResume(true)
    refetchUser()
    refreshResume().finally(() => {
      setReloadingResume(false)
    })
  }, [refetchUser, refreshResume])

  // `applicant_id` (opaque) is the only input: the parse poll replaces the
  // resume object every few seconds and those copies carry the same opaque id,
  // so this fires once. The numeric DB key stays out of request paths.
  const applicantId = profileApplicantKey(resumeData)

  useEffect(() => {
    if (!applicantId) return
    refreshRecommendations(applicantId)
  }, [applicantId, refreshRecommendations])

  return {
    data: {
      profile,
      accountActive: user ? user.is_active !== false : true,
      userEmail: user?.email || '',
      pendingEmail: user?.pending_email || '',
      isVerified: user ? user.is_verified !== false : true,
      hasPassword: user ? user.has_password !== false : true,
      loginMethod: user?.login_method || 'password',
      googleLinked: Boolean(user?.google_linked),
      resumeData,
      recommendations,
      hasParsedResume: hasParsedResumeData(resumeData),
      hasResumeFile: Boolean(resumeData?.resume_filename),
    },
    setProfile,
    setResumeData,
    // The cache's own loading flag: true only before the first settled `user`
    // read, so a cached identity paints immediately instead of flashing a spinner.
    loading: userLoading,
    loadingResumeData,
    error,
    reload,
    refreshProfile,
    refreshResume,
    refreshRecommendations,
  }
}
