import { useState, useEffect, useCallback, useRef } from 'react'
import api from '../../../shared/api/api'
import { loadCredits } from '../../../shared/api/queries'
import secureStorage from '../../../shared/utils/secureStorage'
import { getApiError } from '../../../shared/utils/apiError'
import { normalizeMatchScore } from '../../../shared/utils/skillMatch'
import {
  useCachedQuery,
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
  const [moreOffset, setMoreOffset] = useState(0)
  const [showMoreMatches, setShowMoreMatches] = useState(false)
  const [moreLoading, setMoreLoading] = useState(false)
  const [recommendationMatches, setRecommendationMatches] = useState({})
  const [recommendationDetailsByJobId, setRecommendationDetailsByJobId] =
    useState({})
  const [savedCount, setSavedCount] = useState(0)
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(true)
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
  const [candidateSkills, setCandidateSkills] = useState([])
  const [candidateCity, setCandidateCity] = useState('')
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
    { enabled },
  )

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
    const storedApplicantId =
      currentApplicantId || secureStorage.getItem('db_applicant_id')

    try {
      setLoading(true)
      setFetchError(null)

      // The card badges read (skills/city) needs neither the applicant id nor
      // the recommendation payload, so it is started here with the other reads
      // and never awaited: the pass is one dependency (the applicant id, only
      // when none is stored), not three reads in series. `applicantCity`
      // outranks the profile location, as before; the reads race now, so
      // precedence is decided by which city is known rather than by which
      // response arrived first.
      let applicantCity = ''
      api
        .get('/api/student/profile')
        .then((profileResponse) => {
          if (!isCurrent()) return
          const profile = profileResponse.data || {}
          const skillsData = Array.isArray(profile.skills) ? profile.skills : []
          setCandidateSkills(
            skillsData.map((s) => {
              if (typeof s === 'object' && s !== null) {
                return (s.name || s.canonical_name || '').toLowerCase().trim()
              }
              return String(s).toLowerCase().trim()
            }),
          )

          const loc = profile.personal_info?.location || ''
          if (!applicantCity && loc) {
            setCandidateCity(loc.split(',')[0].trim().toLowerCase())
          }
        })
        .catch((profileErr) => {
          // silent-ok: optional skills/city enrichment; cards still match via recommendation data
          console.error('Error fetching student profile details:', profileErr)
        })

      // One applicant read per pass, reused for both concerns as before: it
      // supplies the fallback id and the `location_city` badge. With a stored id
      // the cards are addressed without it, so it overlaps them; with none it is
      // the only way to address them, and the cards wait for it.
      const applicantRead = api
        .get('/api/student/applicant')
        .then((applicantRes) => applicantRes.data || null)
        .catch((err) => {
          if (!isCurrent()) return null
          const status = err?.response?.status
          // 404 means "no applicant row yet" — an expected onboarding state for
          // new students, not a page-level failure.
          if (status === 404) {
            if (!storedApplicantId) {
              setNeedsResume(true)
            }
            return null
          }
          console.error('Error fetching applicant details:', err)
          // Without a stored id this read is the only way to address the
          // recommendations request, so its failure is the page-level failure and
          // belongs in the existing error banner. With a stored id it is
          // enrichment.
          if (!storedApplicantId) {
            setNeedsResume(false)
            setFetchError(
              getApiError(
                err,
                'Unable to load your recommendations right now.',
              ),
            )
          }
          return null
        })
        .then((applicantData) => {
          if (!isCurrent()) return applicantData
          // The applicant's own city outranks the profile location, and applying
          // it here means it lands even when the profile read fails.
          if (applicantData?.location_city) {
            applicantCity = applicantData.location_city.trim().toLowerCase()
            setCandidateCity(applicantCity)
          }
          return applicantData
        })

      let appDbId = storedApplicantId
      if (!appDbId) {
        const applicantData = await applicantRead
        if (!isCurrent()) return
        appDbId = applicantData?.id
        if (appDbId) {
          secureStorage.setItem('db_applicant_id', String(appDbId))
          setApplicantId(appDbId)
          setNeedsResume(false)
        }
      } else {
        setNeedsResume(false)
      }

      if (!appDbId) {
        setRawRecommendations([])
        setMoreMatches([])
        setMoreTotal(0)
        setMoreOffset(0)
        setTotal(0)
        setHasMore(false)
        return
      }

      const savedQuery = savedOnlyRef.current ? '&saved_only=true' : ''
      const recRes = await api.get(
        `/api/recommendations/${appDbId}?purpose=browse${savedQuery}&t=${Date.now()}`,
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
      setMoreOffset(data.more_offset ?? 0)
      setTotal(data.total ?? top.length + more.length)
      setSavedCount(
        typeof data.saved_count === 'number'
          ? data.saved_count
          : [...top, ...more].filter((r) => Boolean(r?.is_saved)).length,
      )
      setHasMore(false)

      const nextMatches = {}
      const nextDetails = {}
      ;[...top, ...more].forEach((rec) => {
        const jobId = rec?.job?.id
        const score = normalizeMatchScore(
          rec?.match_score ?? rec?.score ?? null,
        )
        if (Number.isFinite(jobId)) {
          nextMatches[jobId] = score
          nextDetails[jobId] = {
            ...rec,
            normalizedScore: score,
          }
        }
      })
      setRecommendationMatches(nextMatches)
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
      setFetchError(
        getApiError(error, 'Unable to fetch recommendations right now.'),
      )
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
        toast.info(
          'Recommendations are in cooldown. Spend credits to refresh now!',
        )
      } else if (status === 402) {
        toast.error(
          `Insufficient credits: ${data?.detail || 'Upgrade or wait for refill.'}`,
          undefined,
          { status: 402 },
        )
      } else {
        const detail =
          data?.detail || err.message || 'Failed to regenerate recommendations'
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
    const existing =
      applicantIdRef.current || secureStorage.getItem('db_applicant_id')
    if (existing) return existing
    try {
      const res = await api.get('/api/student/applicant')
      const resolved = res.data?.id ?? null
      if (resolved) {
        secureStorage.setItem('db_applicant_id', String(resolved))
        setApplicantId(resolved)
      }
      return resolved
    } catch {
      return null
    }
  }, [])

  const handleToggleSave = useCallback(
    async (jobId) => {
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
        setRawRecommendations((prev) =>
          prev.filter((item) => item?.job?.id !== jobId),
        )
        setMoreMatches((prev) => prev.filter((item) => item?.job?.id !== jobId))
      } else {
        setRawRecommendations((prev) => prev.map(updateItem))
        setMoreMatches((prev) => prev.map(updateItem))
      }
      setRecommendationDetailsByJobId((prev) => {
        if (!prev[jobId]) return prev
        return { ...prev, [jobId]: { ...prev[jobId], is_saved: nextSaved } }
      })
      setSavedCount((prev) => Math.max(0, prev + (nextSaved ? 1 : -1)))

      try {
        const res = await api.patch(
          `/api/recommendations/${appDbId}/jobs/${jobId}/save`,
          { is_saved: nextSaved },
        )
        if (typeof res.data?.saved_count === 'number') {
          setSavedCount(res.data.saved_count)
        }
        toastRef.current?.success?.(
          nextSaved
            ? 'Job saved to your shortlist.'
            : 'Removed from saved jobs.',
        )
      } catch (error) {
        // Rollback on API failure
        setRawRecommendations(prevRaw)
        setMoreMatches(prevMore)
        setRecommendationDetailsByJobId(prevDetails)
        setSavedCount(prevSavedCount)
        toastRef.current?.error?.(
          getApiError(error, 'Failed to update saved job.'),
        )
      } finally {
        setJobTriageBusy(jobId, false)
      }
    },
    [resolveApplicantDbId, setJobTriageBusy],
  )

  const handleUndoDismiss = useCallback(
    async (jobId, snapshot) => {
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
          [jobId]: {
            ...snapshot.detail,
            status: 'recommended',
            is_saved: false,
          },
        }))
      }

      try {
        const res = await api.patch(
          `/api/recommendations/${appDbId}/jobs/${jobId}/dismiss`,
          { dismissed: false },
        )
        if (typeof res.data?.saved_count === 'number') {
          setSavedCount(res.data.saved_count)
        }
        toastRef.current?.success?.('Recommendation restored.')
      } catch (error) {
        // Rollback restoration if undo failed
        setRawRecommendations((prev) =>
          prev.filter((item) => item?.job?.id !== jobId),
        )
        setMoreMatches((prev) => prev.filter((item) => item?.job?.id !== jobId))
        setRecommendationDetailsByJobId((prev) => {
          const next = { ...prev }
          delete next[jobId]
          return next
        })
        toastRef.current?.error?.(
          getApiError(error, 'Failed to restore recommendation.'),
        )
      } finally {
        setJobTriageBusy(jobId, false)
      }
    },
    [resolveApplicantDbId, setJobTriageBusy],
  )

  const handleDismiss = useCallback(
    async (jobId) => {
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
      const removedItem =
        rawIndex >= 0
          ? prevRaw[rawIndex]
          : moreIndex >= 0
            ? prevMore[moreIndex]
            : null
      const removedDetail = prevDetails[jobId] || null
      const wasSaved = Boolean(removedDetail?.is_saved || removedItem?.is_saved)

      const snapshot = {
        rawIndex,
        moreIndex,
        item: removedItem,
        detail: removedDetail,
      }

      setJobTriageBusy(jobId, true)

      // Optimistically remove from feed
      setRawRecommendations((prev) =>
        prev.filter((item) => item?.job?.id !== jobId),
      )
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
          { dismissed: true },
        )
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
        toastRef.current?.error?.(
          getApiError(error, 'Failed to dismiss recommendation.'),
        )
      } finally {
        setJobTriageBusy(jobId, false)
      }
    },
    [resolveApplicantDbId, setJobTriageBusy, handleUndoDismiss],
  )

  const hasMoreMatches = moreTotal > 0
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
        `/api/recommendations/${appDbId}?purpose=browse${savedQuery}&more_offset=${moreMatches.length}&include_recommended=false&t=${Date.now()}`,
      )
      if (fetchGenerationRef.current !== generation) return
      const data = recRes.data || {}
      const page = Array.isArray(data.more_matches) ? data.more_matches : []
      setMoreMatches((prev) => [...prev, ...page])
      if (data.more_total !== undefined) setMoreTotal(data.more_total)
      if (data.more_offset !== undefined) setMoreOffset(data.more_offset)
      setRecommendationDetailsByJobId((prev) => {
        const next = { ...prev }
        page.forEach((rec) => {
          const jobId = rec?.job?.id
          const score = normalizeMatchScore(
            rec?.match_score ?? rec?.score ?? null,
          )
          if (Number.isFinite(jobId)) {
            next[jobId] = { ...rec, normalizedScore: score }
          }
        })
        return next
      })
    } catch (error) {
      if (fetchGenerationRef.current !== generation) return
      console.error('Error fetching more matches:', error)
      setFetchError(
        getApiError(error, 'Unable to fetch more matches right now.'),
      )
    } finally {
      if (fetchGenerationRef.current === generation) setMoreLoading(false)
    }
  }, [applicantId, moreLoading, moreMatches.length, moreTotal])

  return {
    rawRecommendations,
    moreMatches,
    moreTotal,
    moreOffset,
    showMoreMatches,
    setShowMoreMatches,
    hasMoreMatches,
    canLoadMoreMatches,
    moreLoading,
    loadMoreMatches,
    recommendationMatches,
    recommendationDetailsByJobId,
    savedCount,
    triageBusyIds,
    handleToggleSave,
    handleDismiss,
    handleUndoDismiss,
    total,
    hasMore,
    loading,
    fetchError,
    needsResume,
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
