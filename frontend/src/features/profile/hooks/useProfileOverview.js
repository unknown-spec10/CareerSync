import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import api from '../../../shared/api/api'
import { loadCurrentUser, loadCredits } from '../../../shared/api/queries'
import { getApiError } from '../../../shared/utils/apiError'
import { useCachedQuery, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'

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
    cgpa: user.cgpa || null,
    location: user.location || fallback.location,
    skills: Array.isArray(user.skills) && user.skills.length > 0 ? user.skills : fallback.skills,
    profile_picture_url: user.profile_picture_url || '',
  }
}

/**
 * True when the parsed resume actually carries something to show. A file can be
 * uploaded while nothing has been extracted from it yet, and the page must say
 * exactly that instead of claiming there is no resume.
 */
export const hasParsedResumeData = (data) => {
  if (!data) return false
  const hasSummary = typeof data.summary === 'string' && data.summary.trim().length > 0
  const hasEducation = Array.isArray(data.education) && data.education.length > 0
  const hasExperience = Array.isArray(data.experience) && data.experience.length > 0
  const hasSkills = Array.isArray(data.skills) && data.skills.length > 0
  return hasSummary || hasEducation || hasExperience || hasSkills
}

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
 * Identity and credits are read through the shared cache (`user` and `credits`,
 * the keys DashboardLayout owns: the header avatar and wallet and the upgrade
 * page render the same entries), so this page no longer keeps private copies
 * that a mutation elsewhere would leave stale. The profile-specific reads
 * (`/api/student/profile`, recommendations) stay local to this hook.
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
export function useProfileOverview({ toast, editing = false }) {
  const [profile, setProfile] = useState(EMPTY_PROFILE)
  const [resumeData, setResumeData] = useState(null)
  const [recommendations, setRecommendations] = useState([])
  const [loadingResumeData, setLoadingResumeData] = useState(true)
  // Only the resume read needs its own failure state: the identity failure comes
  // from the cached read, whose `error` the cache clears when a retry starts.
  const [resumeError, setResumeError] = useState(null)

  // `toast.error` is a stable callback, while the `toast` object itself is new
  // on every render. Depending on the callback keeps the error effects stable.
  const notifyError = toast.error

  // Read through a ref: the seeding effect must know whether the page is
  // currently editing without re-seeding just because that flag toggled.
  const editingRef = useRef(editing)
  editingRef.current = editing

  // Identity and credits are the shared reads from `shared/api/queries.js`; this
  // page only renders them (and reports their failures through its own channels).
  const {
    data: user,
    error: userError,
    loading: userLoading,
    refetch: refetchUser,
  } = useCachedQuery(CACHE_KEYS.user, loadCurrentUser)

  const {
    data: credits,
    error: creditsError,
    refetch: refetchCredits,
  } = useCachedQuery(CACHE_KEYS.credits, loadCredits)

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
  // `userError` when a retry begins, so a successful retry dismisses the alert
  // without `reload()` being the only way to reset it.
  const error = userError
    ? getApiError(userError, 'Failed to load profile')
    : resumeError

  useEffect(() => {
    if (!userError) return
    console.error('Error fetching profile:', userError)
  }, [userError])

  useEffect(() => {
    if (!creditsError) return
    console.error('Error fetching credit info:', creditsError)
    // With no balance to show, the credit card renders its own error + Retry;
    // a failed refresh behind an already-rendered balance uses the toast channel
    // so one failure is never reported twice.
    if (credits) {
      notifyError(getApiError(creditsError, 'Could not load your credit balance.'))
    }
  }, [creditsError, credits, notifyError])

  const refreshProfile = useCallback(() => refetchUser(), [refetchUser])

  const refreshRecommendations = useCallback(async (applicantKey) => {
    if (!applicantKey) return
    try {
      const recRes = await api.get(`/api/recommendations/${applicantKey}`)
      // `recommended` is the top slice; `more_matches` is paged on demand.
      setRecommendations(recRes.data.recommended || [])
    } catch (err) {
      // silent-ok: optional scorecard job selector; General Scan still works
      console.error('Failed to load recommendations:', err)
    }
  }, [])

  const refreshResume = useCallback(async ({ reportError = true } = {}) => {
    // A retry clears the alert while it runs; a failure re-sets it below.
    setResumeError(null)
    try {
      const response = await api.get('/api/student/profile')
      if (response.data) setResumeData(response.data)
      return response.data
    } catch (err) {
      // The parsed resume feeds education, experience and skills; without it
      // the page would claim there is no data. The page-level alert is the
      // existing channel, and its Retry reloads every section.
      if (!reportError) throw err
      setResumeError(getApiError(err, 'Your profile details could not be loaded.'))
      return null
    } finally {
      setLoadingResumeData(false)
    }
  }, [])

  const refreshCredits = useCallback(() => refetchCredits(), [refetchCredits])

  // A cache entry that was already failing when this page mounted (e.g. the
  // layout's read) is not retried automatically. Capture that once so the page
  // attempts its own read instead of showing the alert for a read it never made.
  const userNeedsRetry = useRef(Boolean(userError))
  const creditsNeedRetry = useRef(Boolean(creditsError))

  // Mount: the parsed resume is page-local and always read. Identity and credits
  // are read by their cached queries above, which fetch only when the shared
  // entry is missing or stale — so mounting this page does not duplicate the
  // layout's request for the same keys.
  useEffect(() => {
    if (userNeedsRetry.current) refetchUser()
    if (creditsNeedRetry.current) refetchCredits()
    refreshResume()
  }, [refetchUser, refetchCredits, refreshResume])

  // The page alert's Retry. Re-reads every section, including the shared keys:
  // the cache deliberately does not retry a failed read on its own.
  const reload = useCallback(() => {
    setLoadingResumeData(true)
    refetchUser()
    refetchCredits()
    refreshResume()
  }, [refetchUser, refetchCredits, refreshResume])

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
      resumeData,
      creditInfo: credits ?? null,
      recommendations,
      hasParsedResume: hasParsedResumeData(resumeData),
    },
    setProfile,
    // The cache's own loading flag: true only before the first settled `user`
    // read, so a cached identity paints immediately instead of flashing a spinner.
    loading: userLoading,
    loadingResumeData,
    // The credit card distinguishes "still reading" (undefined) from a settled
    // read with no payload (null), so neither becomes an endless spinner.
    loadingCredits: credits === undefined && !creditsError,
    creditsError,
    error,
    reload,
    refreshProfile,
    refreshResume,
    refreshCredits,
    refreshRecommendations,
  }
}
