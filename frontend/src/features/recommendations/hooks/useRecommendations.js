import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import api from '../../../shared/api/api'
import {
  loadCredits,
  loadStudentApplicant,
  loadStudentProfile,
} from '../../../shared/api/queries'
import secureStorage from '../../../shared/utils/secureStorage'
import { getApiError, parseCreditError } from '../../../shared/utils/apiError'
import { normalizeMatchScore } from '../../../shared/utils/skillMatch'
import {
  useCachedQuery,
  fetchCachedQuery,
  invalidate,
  CACHE_KEYS,
} from '../../../shared/hooks/useCachedQuery'

// Personalized recommendation pipeline for students: recommendations,
// cooldown/bypass flow, candidate attributes, and credit balance.
// Logic moved verbatim from JobsPage.jsx; only active when `enabled`.
// `toast` is injected so all toasts render in the caller's ToastContainer.
export function useRecommendations({ enabled, toast, savedOnly = false }) {
  // `rawRecommendations` is the `recommended` top slice (the cards).
  // `moreMatches` holds the paged `more_matches` remainder behind show-more.
  const [rawRecommendations, setRawRecommendations] = useState([])
  const [moreMatches, setMoreMatches] = useState([])
  const [moreTotal, setMoreTotal] = useState(0)
  const [moreLoading, setMoreLoading] = useState(false)
  const [recommendationDetailsByJobId, setRecommendationDetailsByJobId] = useState({})
  const [savedCount, setSavedCount] = useState(0)
  const [loading, setLoading] = useState(false)
  const [fetchError, setFetchError] = useState(null)
  const [needsResume, setNeedsResume] = useState(false)

  // Per-job in-flight triage guard (synchronous ref + rendered state set).
  const [triageBusyIds, setTriageBusyIds] = useState(() => new Set())
  const triageInFlightRef = useRef(new Set())
  const toastRef = useRef(toast)
  toastRef.current = toast
  const savedOnlyRef = useRef(savedOnly)
  savedOnlyRef.current = savedOnly
  const stateRef = useRef({
    rawRecommendations: [],
    moreMatches: [],
    recommendationDetailsByJobId: {},
    savedCount: 0,
  })
  stateRef.current = {
    rawRecommendations,
    moreMatches,
    recommendationDetailsByJobId,
    savedCount,
  }

  // Student attributes
  const [applicantId, setApplicantId] = useState(null)

  // Cooldown & Bypass State
  const [cooldownActive, setCooldownActive] = useState(false)
  const [cooldownExpiresAt, setCooldownExpiresAt] = useState(null)
  const [bypassCost, setBypassCost] = useState(5)
  const [showBypassModal, setShowBypassModal] = useState(false)
  const [recalcLoading, setRecalcLoading] = useState(false)
  // Synchronous re-entry guard for generation: `recalcLoading` state only
  // updates after a render, so rapid double-clicks (or a second trigger fired
  // while a header run is active) would otherwise send concurrent
  // POST /api/applicant/{id}/generate-recommendations requests.
  const recalcInFlightRef = useRef(false)

  // The balance is the shared `credits` read from `shared/api/queries.js` — the
  // same entry the header wallet renders, so a spend shows in both places.
  // `enabled` mirrors the hook's own gate: nothing is read on surfaces that do
  // not show recommendations. `refetch` still works after a spend, where
  // freshness is required regardless of the TTL.
  const { data: creditData, refetch: refetchCredits } = useCachedQuery(
    CACHE_KEYS.credits,
    loadCredits,
    { enabled }
  )
  const {
    data: studentProfileData,
    error: studentProfileError,
    refetch: refetchStudentProfile,
  } = useCachedQuery(CACHE_KEYS.studentProfile, loadStudentProfile, { enabled })
  const {
    data: studentApplicantData,
    error: studentApplicantError,
    refetch: refetchStudentApplicant,
  } = useCachedQuery(CACHE_KEYS.studentApplicant, loadStudentApplicant, { enabled })

  // The shared cache intentionally does not auto-retry a failed entry on render
  // (an error entry sticks until invalidated/refetched). A new recommendation
  // fetch pass is an explicit user/page retry, so retry enrichment reads that
  // previously failed instead of leaving candidate skills/city empty forever.
  const enrichmentRetryRef = useRef({ profile: null, applicant: null })
  enrichmentRetryRef.current = {
    profile: studentProfileError ? refetchStudentProfile : null,
    applicant: studentApplicantError ? refetchStudentApplicant : null,
  }

  const candidateSkills = useMemo(() => {
    const skillsData = Array.isArray(studentProfileData?.skills) ? studentProfileData.skills : []
    return skillsData.map((s) => {
      if (typeof s === 'object' && s !== null) {
        return (s.name || s.canonical_name || '').toLowerCase().trim()
      }
      return String(s).toLowerCase().trim()
    })
  }, [studentProfileData])

  // The applicant's own city outranks the profile location, and deriving from
  // the shared cache means it lands even if the profile read fails.
  const candidateCity = useMemo(() => {
    if (studentApplicantData?.location_city) {
      return studentApplicantData.location_city.trim().toLowerCase()
    }
    const loc = studentProfileData?.personal_info?.location || ''
    return loc ? loc.split(',')[0].trim().toLowerCase() : ''
  }, [studentApplicantData, studentProfileData])

  // `null` until a balance has been read (the modal renders "Loading..." for it),
  // matching the previous state's initial and failure value.
  const creditsBalance = creditData ? (creditData.current_credits ?? 0) : null

  const handleCooldownEnd = useCallback(() => {
    setCooldownActive(false)
    setCooldownExpiresAt(null)
  }, [])

  // The loader resolves the applicant id as a fallback for the stored one, and
  // the effect below must run once per `enabled` transition — not again when
  // that fallback fills `applicantId` in (which would double every request of
  // the pass). The ref is how the loader stays current without becoming an
  // effect dependency: read it at call time, depend on nothing.
  const applicantIdRef = useRef(null)
  applicantIdRef.current = applicantId

  // Generation guard for a fetch pass: the profile/applicant enrichment reads
  // are unawaited `.then` writers, and a second pass (effect re-run, or the
  // fetch after a recompute) can start while the first is still in flight.
  // Without this, a slow first-pass response landing after the second pass
  // overwrites its skills/city (and recommendation payload) with stale data.
  // Every setter after an await/.then checks it is still the latest pass.
  const fetchGenerationRef = useRef(0)

  const fetchRecommendations = useCallback(async () => {
    const generation = ++fetchGenerationRef.current
    const isCurrent = () => fetchGenerationRef.current === generation
    const currentApplicantId = applicantIdRef.current
    const storedApplicantId = currentApplicantId || secureStorage.getItem('db_applicant_id')

    try {
      setLoading(true)
      setFetchError(null)
      if (enrichmentRetryRef.current.profile) void enrichmentRetryRef.current.profile()
      if (enrichmentRetryRef.current.applicant) void enrichmentRetryRef.current.applicant()

      let appDbId = storedApplicantId
      if (!appDbId) {
        try {
          const applicantData = await fetchCachedQuery(
            CACHE_KEYS.studentApplicant,
            loadStudentApplicant
          )
          if (!isCurrent()) return
          appDbId = applicantData?.id
          if (appDbId) {
            secureStorage.setItem('db_applicant_id', String(appDbId))
            setApplicantId(appDbId)
            setNeedsResume(false)
          } else {
            // `loadStudentApplicant` normalises 404 ("no applicant row yet")
            // to null — an expected onboarding state, not a page-level failure.
            setNeedsResume(true)
          }
        } catch (err) {
          if (!isCurrent()) return
          console.error('Error fetching applicant details:', err)
          setNeedsResume(false)
          setFetchError(getApiError(err, 'Unable to load your recommendations right now.'))
          setRawRecommendations([])
          setMoreMatches([])
          setMoreTotal(0)
          return
        }
      } else {
        setNeedsResume(false)
      }

      if (!appDbId) {
        setRawRecommendations([])
        setMoreMatches([])
        setMoreTotal(0)
        return
      }

      const savedQuery = savedOnlyRef.current ? '&saved_only=true' : ''
      const recRes = await api.get(
        `/api/recommendations/${appDbId}?purpose=browse${savedQuery}&t=${Date.now()}`
      )
      if (!isCurrent()) return
      const data = recRes.data || {}
      // Presentation cut: `recommended` is the top slice, `more_matches` the
      // paged remainder. The server never repeats the list under a second key,
      // so there is no fallback to read (no slicing constants here — all counts
      // come from the API).
      const top = Array.isArray(data.recommended) ? data.recommended : []
      const more = Array.isArray(data.more_matches) ? data.more_matches : []
      setRawRecommendations(top)
      setMoreMatches(more)
      setMoreTotal(data.more_total ?? more.length)
      setSavedCount(
        typeof data.saved_count === 'number'
          ? data.saved_count
          : [...top, ...more].filter((r) => Boolean(r?.is_saved)).length
      )

      const nextDetails = {}
      ;[...top, ...more].forEach((rec) => {
        const jobId = rec?.job?.id
        const score = normalizeMatchScore(rec?.match_score ?? rec?.score ?? null)
        if (Number.isFinite(jobId)) {
          nextDetails[jobId] = {
            ...rec,
            normalizedScore: score,
          }
        }
      })
      setRecommendationDetailsByJobId(nextDetails)

      if (recRes.data.cooldown_active) {
        setCooldownActive(true)
        setCooldownExpiresAt(recRes.data.cooldown_expires_at)
        setBypassCost(recRes.data.bypass_cost || 5)
      } else {
        setCooldownActive(false)
        setCooldownExpiresAt(null)
      }
    } catch (error) {
      if (!isCurrent()) return
      console.error('Error fetching recommendations:', error)
      setFetchError(getApiError(error, 'Unable to fetch recommendations right now.'))
      setRawRecommendations([])
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [])

  const handleRecomputeRecommendations = async (bypass = false) => {
    // A generation request is already in flight: this call is a no-op so the
    // user cannot double-spend a free run or a paid bypass.
    if (recalcInFlightRef.current) return

    const appDbId = applicantId || secureStorage.getItem('db_applicant_id')
    if (!appDbId) return

    if (cooldownActive && !bypass) {
      // The modal states the balance this bypass will come out of, so read it
      // fresh rather than trusting a value cached before an earlier spend. The
      // read still lands in the shared entry the header wallet renders.
      await refetchCredits()
      setShowBypassModal(true)
      return
    }

    recalcInFlightRef.current = true
    setRecalcLoading(true)
    try {
      const url = `/api/applicant/${appDbId}/generate-recommendations${bypass ? '?bypass_cooldown=true' : ''}`
      const response = await api.post(url)

      toast.success('Recommendations updated')

      // A generate run may have spent credits (bypass). The shared entry still
      // holds the pre-spend balance, so mark it stale and let every consumer —
      // this modal, the header wallet, the profile card — revalidate together.
      invalidate(CACHE_KEYS.credits)
      invalidate(CACHE_KEYS.dashboardRecommendations)

      if (response.data?.cooldown_active) {
        setCooldownActive(true)
        setCooldownExpiresAt(response.data.cooldown_expires_at)
      } else {
        setCooldownActive(false)
        setCooldownExpiresAt(null)
      }

      setShowBypassModal(false)
      await fetchRecommendations()
    } catch (err) {
      const status = err.response?.status
      const data = err.response?.data

      if (status === 400 && data?.status === 'cooldown') {
        setCooldownActive(true)
        setCooldownExpiresAt(data.cooldown_expires_at)
        setBypassCost(data.bypass_cost || 5)
        setShowBypassModal(true)
        toast.info('Recommendations are in cooldown. Spend credits to refresh now!')
      } else if (status === 402) {
        const creditError = parseCreditError(err, 'Upgrade or wait for refill.')
        const detailMessage = creditError?.message || getApiError(err, 'Upgrade or wait for refill.')
        toast.error(
          detailMessage,
          undefined,
          { status: 402, creditError }
        )
      } else {
        const detail = getApiError(err, err.message || 'Failed to regenerate recommendations')
        toast.error(detail)
      }
    } finally {
      recalcInFlightRef.current = false
      setRecalcLoading(false)
    }
  }

  // Recommendation Fetching
  useEffect(() => {
    if (!enabled) {
      return
    }
    fetchRecommendations()
  }, [enabled, savedOnly, fetchRecommendations])

  const setJobTriageBusy = useCallback((jobId, busy) => {
    if (busy) {
      triageInFlightRef.current.add(jobId)
      setTriageBusyIds((prev) => new Set(prev).add(jobId))
    } else {
      triageInFlightRef.current.delete(jobId)
      setTriageBusyIds((prev) => {
        if (!prev.has(jobId)) return prev
        const next = new Set(prev)
        next.delete(jobId)
        return next
      })
    }
  }, [])

  const resolveApplicantDbId = useCallback(async () => {
    const existing = applicantIdRef.current || secureStorage.getItem('db_applicant_id')
    if (existing) return existing
    try {
      const applicant = await fetchCachedQuery(CACHE_KEYS.studentApplicant, loadStudentApplicant)
      const resolved = applicant?.id ?? null
      if (resolved) {
        secureStorage.setItem('db_applicant_id', String(resolved))
        setApplicantId(resolved)
      }
      return resolved
    } catch {
      return null
    }
  }, [])

  const handleToggleSave = useCallback(async (jobId) => {
    if (triageInFlightRef.current.has(jobId)) return
    const appDbId = await resolveApplicantDbId()
    if (!appDbId) {
      toastRef.current?.error?.('Could not identify your student profile.')
      return
    }

    const {
      rawRecommendations: prevRaw,
      moreMatches: prevMore,
      recommendationDetailsByJobId: prevDetails,
      savedCount: prevSavedCount,
    } = stateRef.current

    const currentDetail = prevDetails[jobId]
    const currentSaved = Boolean(currentDetail?.is_saved)
    const nextSaved = !currentSaved

    setJobTriageBusy(jobId, true)

    // Optimistic update
    const updateItem = (item) =>
      item?.job?.id === jobId ? { ...item, is_saved: nextSaved } : item

    if (savedOnlyRef.current && !nextSaved) {
      setRawRecommendations((prev) => prev.filter((item) => item?.job?.id !== jobId))
      setMoreMatches((prev) => prev.filter((item) => item?.job?.id !== jobId))
    } else {
      setRawRecommendations((prev) => prev.map(updateItem))
      setMoreMatches((prev) => prev.map(updateItem))
    }
    setRecommendationDetailsByJobId((prev) => {
      const existing = prev[jobId]
      if (!existing) {
        return {
          ...prev,
          [jobId]: {
            job_id: jobId,
            is_saved: nextSaved,
            status: 'recommended',
            is_dismissed: false,
          },
        }
      }
      return {
        ...prev,
        [jobId]: {
          ...existing,
          is_saved: nextSaved,
          ...(nextSaved && existing.status === 'dismissed'
            ? { status: 'recommended', is_dismissed: false }
            : {}),
        },
      }
    })
    setSavedCount((prev) => Math.max(0, prev + (nextSaved ? 1 : -1)))

    try {
      const res = await api.patch(
        `/api/recommendations/${appDbId}/jobs/${jobId}/save`,
        { is_saved: nextSaved }
      )
      invalidate(CACHE_KEYS.dashboardRecommendations)
      if (res.data && typeof res.data.is_saved === 'boolean') {
        setRecommendationDetailsByJobId((prev) => {
          const existing = prev[jobId] || { job_id: jobId }
          return {
            ...prev,
            [jobId]: {
              ...existing,
              is_saved: res.data.is_saved,
              ...(res.data.status !== undefined ? { status: res.data.status } : {}),
              ...(typeof res.data.is_dismissed === 'boolean'
                ? { is_dismissed: res.data.is_dismissed }
                : {}),
            },
          }
        })
      }
      if (typeof res.data?.saved_count === 'number') {
        setSavedCount(res.data.saved_count)
      }
      toastRef.current?.success?.(
        nextSaved ? 'Job saved to your shortlist.' : 'Removed from saved jobs.'
      )
    } catch (error) {
      // Rollback on API failure
      setRawRecommendations(prevRaw)
      setMoreMatches(prevMore)
      setRecommendationDetailsByJobId(prevDetails)
      setSavedCount(prevSavedCount)
      toastRef.current?.error?.(getApiError(error, 'Failed to update saved job.'))
    } finally {
      setJobTriageBusy(jobId, false)
    }
  }, [resolveApplicantDbId, setJobTriageBusy])

  const handleUndoDismiss = useCallback(async (jobId, snapshot) => {
    if (triageInFlightRef.current.has(jobId)) return
    const appDbId = await resolveApplicantDbId()
    if (!appDbId) return

    setJobTriageBusy(jobId, true)

    // Optimistically restore dismissed job to its original slice and index
    if (snapshot?.rawIndex >= 0 && snapshot.item) {
      setRawRecommendations((prev) => {
        if (prev.some((r) => r?.job?.id === jobId)) return prev
        const next = [...prev]
        next.splice(Math.min(snapshot.rawIndex, next.length), 0, {
          ...snapshot.item,
          status: 'recommended',
          is_saved: false,
        })
        return next
      })
    } else if (snapshot?.moreIndex >= 0 && snapshot.item) {
      setMoreMatches((prev) => {
        if (prev.some((r) => r?.job?.id === jobId)) return prev
        const next = [...prev]
        next.splice(Math.min(snapshot.moreIndex, next.length), 0, {
          ...snapshot.item,
          status: 'recommended',
          is_saved: false,
        })
        return next
      })
    }
    if (snapshot?.detail) {
      setRecommendationDetailsByJobId((prev) => ({
        ...prev,
        [jobId]: { ...snapshot.detail, status: 'recommended', is_saved: false },
      }))
    }

    try {
      const res = await api.patch(
        `/api/recommendations/${appDbId}/jobs/${jobId}/dismiss`,
        { dismissed: false }
      )
      invalidate(CACHE_KEYS.dashboardRecommendations)
      if (typeof res.data?.saved_count === 'number') {
        setSavedCount(res.data.saved_count)
      }
      toastRef.current?.success?.('Recommendation restored.')
    } catch (error) {
      // Rollback restoration if undo failed
      setRawRecommendations((prev) => prev.filter((item) => item?.job?.id !== jobId))
      setMoreMatches((prev) => prev.filter((item) => item?.job?.id !== jobId))
      setRecommendationDetailsByJobId((prev) => {
        const next = { ...prev }
        delete next[jobId]
        return next
      })
      toastRef.current?.error?.(getApiError(error, 'Failed to restore recommendation.'))
    } finally {
      setJobTriageBusy(jobId, false)
    }
  }, [resolveApplicantDbId, setJobTriageBusy])

  const handleDismiss = useCallback(async (jobId) => {
    if (triageInFlightRef.current.has(jobId)) return
    const appDbId = await resolveApplicantDbId()
    if (!appDbId) {
      toastRef.current?.error?.('Could not identify your student profile.')
      return
    }

    const {
      rawRecommendations: prevRaw,
      moreMatches: prevMore,
      recommendationDetailsByJobId: prevDetails,
      savedCount: prevSavedCount,
    } = stateRef.current

    const rawIndex = prevRaw.findIndex((item) => item?.job?.id === jobId)
    const moreIndex = prevMore.findIndex((item) => item?.job?.id === jobId)
    const removedItem = rawIndex >= 0 ? prevRaw[rawIndex] : moreIndex >= 0 ? prevMore[moreIndex] : null
    const removedDetail = prevDetails[jobId] || null
    const wasSaved = Boolean(removedDetail?.is_saved || removedItem?.is_saved)

    const snapshot = { rawIndex, moreIndex, item: removedItem, detail: removedDetail }

    setJobTriageBusy(jobId, true)

    // Optimistically remove from feed
    setRawRecommendations((prev) => prev.filter((item) => item?.job?.id !== jobId))
    setMoreMatches((prev) => prev.filter((item) => item?.job?.id !== jobId))
    setRecommendationDetailsByJobId((prev) => {
      if (!(jobId in prev)) return prev
      const next = { ...prev }
      delete next[jobId]
      return next
    })
    if (wasSaved) {
      setSavedCount((prev) => Math.max(0, prev - 1))
    }

    try {
      const res = await api.patch(
        `/api/recommendations/${appDbId}/jobs/${jobId}/dismiss`,
        { dismissed: true }
      )
      invalidate(CACHE_KEYS.dashboardRecommendations)
      if (typeof res.data?.saved_count === 'number') {
        setSavedCount(res.data.saved_count)
      }
      toastRef.current?.info?.('Role hidden from recommendations', 5000, {
        label: 'Undo',
        onClick: () => handleUndoDismiss(jobId, snapshot),
      })
    } catch (error) {
      // Rollback on API failure
      setRawRecommendations(prevRaw)
      setMoreMatches(prevMore)
      setRecommendationDetailsByJobId(prevDetails)
      setSavedCount(prevSavedCount)
      toastRef.current?.error?.(getApiError(error, 'Failed to dismiss recommendation.'))
    } finally {
      setJobTriageBusy(jobId, false)
    }
  }, [resolveApplicantDbId, setJobTriageBusy, handleUndoDismiss])

  const canLoadMoreMatches = moreMatches.length < moreTotal

  const loadMoreMatches = useCallback(async () => {
    const appDbId = applicantId || secureStorage.getItem('db_applicant_id')
    if (!appDbId || moreLoading) return
    if (moreMatches.length >= moreTotal) return
    // A fresh fetch pass resets the remainder; a page resolving after that
    // reset must not append itself onto the new pass's matches.
    const generation = fetchGenerationRef.current
    try {
      setMoreLoading(true)
      // `more_offset` is relative to the start of the remainder (past the
      // `recommended` slice); the page size stays the API default.
      const savedQuery = savedOnlyRef.current ? '&saved_only=true' : ''
      const recRes = await api.get(
        `/api/recommendations/${appDbId}?purpose=browse${savedQuery}&more_offset=${moreMatches.length}&include_recommended=false&t=${Date.now()}`
      )
      if (fetchGenerationRef.current !== generation) return
      const data = recRes.data || {}
      const page = Array.isArray(data.more_matches) ? data.more_matches : []
      setMoreMatches((prev) => [...prev, ...page])
      if (data.more_total !== undefined) setMoreTotal(data.more_total)
      setRecommendationDetailsByJobId((prev) => {
        const next = { ...prev }
        page.forEach((rec) => {
          const jobId = rec?.job?.id
          const score = normalizeMatchScore(rec?.match_score ?? rec?.score ?? null)
          if (Number.isFinite(jobId)) {
            next[jobId] = { ...rec, normalizedScore: score }
          }
        })
        return next
      })
    } catch (error) {
      if (fetchGenerationRef.current !== generation) return
      console.error('Error fetching more matches:', error)
      setFetchError(getApiError(error, 'Unable to fetch more matches right now.'))
    } finally {
      if (fetchGenerationRef.current === generation) setMoreLoading(false)
    }
  }, [applicantId, moreLoading, moreMatches.length, moreTotal])

  return {
    rawRecommendations,
    moreMatches,
    canLoadMoreMatches,
    moreLoading,
    loadMoreMatches,
    recommendationDetailsByJobId,
    savedCount,
    triageBusyIds,
    handleToggleSave,
    handleDismiss,
    loading,
    fetchError,
    needsResume,
    hasApplicant: Boolean(!needsResume && (applicantId || secureStorage.getItem('db_applicant_id'))),
    candidateSkills,
    candidateCity,
    cooldownActive,
    cooldownExpiresAt,
    bypassCost,
    showBypassModal,
    setShowBypassModal,
    creditsBalance,
    recalcLoading,
    handleCooldownEnd,
    fetchRecommendations,
    handleRecomputeRecommendations,
  }
}
