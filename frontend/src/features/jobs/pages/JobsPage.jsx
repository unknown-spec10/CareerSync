import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { Link, useNavigate, useSearchParams, useLocation } from 'react-router-dom'
import {
  Briefcase,
  MapPin,
  Clock,
  Award,
  Building2,
  Sparkles,
  FilterX,
  Check,
  CheckCircle,
  Loader2,
  RefreshCcw,
  ArrowRight,
  ExternalLink,
  Zap,
  Send
} from 'lucide-react'
import { useDebounce } from '../../../shared/hooks/useDebounce'
import { useJobs } from '../hooks/useJobs'
import { useRecommendations } from '../../recommendations/hooks/useRecommendations'
import api from '../../../shared/api/api'
import { DEBOUNCE_DELAYS } from '../../../shared/constants/constants'
import secureStorage from '../../../shared/utils/secureStorage'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import { getApiError } from '../../../shared/utils/apiError'
import { checkSkillMatch, formatBreakdownLabel } from '../../../shared/utils/skillMatch'
import { useCachedQuery, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import { loadApplications } from '../../../shared/api/queries'
import JobCard from '../components/JobCard'
import JobDescription from '../components/JobDescription'
import FilterBar from '../components/FilterBar'
import BypassModal, { CooldownTimer } from '../components/BypassModal'
import Modal from '../../../shared/components/Modal'
import EmptyState from '../../../shared/components/EmptyState'

export default function JobsPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const toast = useToast()
  const currentUser = secureStorage.getItem('user')
  const showApplicantFeatures = currentUser?.role === 'student'

  const [selectedJob, setSelectedJob] = useState(null)

  // The paid refresh happens inside the top-layer bypass dialog. The hook
  // reports a 402/network failure through `toast.error`, but a toast raised
  // behind a native <dialog> is invisible and expires in 3 s. Mirror that
  // error into inline dialog state while the dialog is open; every other toast
  // still goes through the shared queue untouched.
  const [bypassError, setBypassError] = useState('')
  const bypassOpenRef = useRef(false)
  const recommendationsToast = {
    ...toast,
    error: (message, duration) => {
      if (bypassOpenRef.current) setBypassError(String(message ?? ''))
      return toast.error(message, duration)
    },
  }

  // Student application tracking. The list itself lives in the shared
  // `applications` entry (the board, the bell and the dashboard read the same
  // one); this surface only derives the applied ids from it.
  const {
    data: applicationsData,
    error: applicationsError,
    refetch: refetchApplications,
  } = useCachedQuery(CACHE_KEYS.applications, loadApplications, {
    enabled: showApplicantFeatures,
  })
  // A failed read joins the page banner: the Applied badges decide whether
  // Easy Apply is offered, so silence would change what the cards claim.
  const appliedStatusError = applicationsError
    ? getApiError(applicationsError, 'Could not load your application status.')
    : ''
  // Application ids the server has confirmed (a 2xx apply, or a 409) while the
  // shared list read is failing. They live in state, not the guard ref: the
  // badge renders from state, and the button must stop offering a request the
  // server can only answer with another 409. A successful read clears them —
  // the list is authoritative.
  const [optimisticAppliedIds, setOptimisticAppliedIds] = useState(() => new Set())
  const appliedJobIds = useMemo(() => {
    const ids = new Set((applicationsData ?? []).map((app) => app.job_id))
    for (const id of optimisticAppliedIds) ids.add(id)
    return ids
  }, [applicationsData, optimisticAppliedIds])
  // Per-job in-flight applications. A Set is required: a single id would
  // re-enable job A's button while job B's request is still pending.
  const [applyingIds, setApplyingIds] = useState(new Set())
  // Synchronous mirror of `applyingIds` for the handler's re-entry guard
  // (state lags a render behind a rapid second click).
  const applyingIdsRef = useRef(new Set())
  const appliedJobIdsRef = useRef(new Set())

  // Dual-mode catalog: signed-in students default to 'recommended' and can
  // switch freely to 'all' (full paginated catalog) without spending credits.
  const rawView = searchParams.get('view')
  const viewMode = showApplicantFeatures
    ? (rawView === 'all' ? 'all' : 'recommended')
    : 'all'
  const isRecommendedMode = showApplicantFeatures && viewMode === 'recommended'
  const isAllJobsMode = !isRecommendedMode

  const defaultSort = isRecommendedMode ? 'relevance' : 'recent'
  const qParam = searchParams.get('q') || ''
  const locationParam = searchParams.get('location') || ''
  const workTypeParam = searchParams.get('work_type') || ''
  const maxExperienceParam = searchParams.get('max_experience') || ''
  const maxCgpaParam = searchParams.get('max_cgpa') || ''
  const hideAppliedParam = showApplicantFeatures && searchParams.get('hide_applied') === 'true'
  const rawSortParam = searchParams.get('sort') || ''
  const validSorts = isRecommendedMode ? ['relevance', 'recent', 'title'] : ['recent', 'title']
  const sortParam = validSorts.includes(rawSortParam) ? rawSortParam : defaultSort

  const filters = useMemo(() => ({
    q: qParam,
    location: locationParam,
    work_type: workTypeParam,
    max_experience: maxExperienceParam,
    max_cgpa: maxCgpaParam,
    hide_applied: hideAppliedParam,
    sort: sortParam,
  }), [
    qParam,
    locationParam,
    workTypeParam,
    maxExperienceParam,
    maxCgpaParam,
    hideAppliedParam,
    sortParam,
  ])
  const debouncedFilters = useDebounce(filters, DEBOUNCE_DELAYS.FILTER)

  const pageSize = 9
  const [page, setPage] = useState(1)

  // Client-side batching for the combined student list (recommended first,
  // then more_matches): 21 per batch keeps the 3-column grid aligned.

  const BATCH_SIZE = 21
  const [visibleCount, setVisibleCount] = useState(BATCH_SIZE)

  // Public listings (`All Jobs` mode for students and non-students) and
  // personalized recommendations (always loaded for signed-in students so
  // `All Jobs` cards still receive `Top Match` / skill-match enrichment).
  const {
    jobs,
    total: jobsTotal,
    hasMore: jobsHasMore,
    loading: jobsLoading,
    fetchError: jobsError,
    fetchJobs,
  } = useJobs({ enabled: isAllJobsMode, debouncedFilters, page, setPage, pageSize })

  const {
    rawRecommendations,
    recommendationDetailsByJobId,
    moreMatches,
    canLoadMoreMatches,
    moreLoading,
    loadMoreMatches,
    total: recsTotal,
    hasMore: recsHasMore,
    loading: recsLoading,
    fetchError: recsError,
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
    handleRecomputeRecommendations,
    fetchRecommendations,
  } = useRecommendations({ enabled: showApplicantFeatures, toast: recommendationsToast })

  useEffect(() => {
    bypassOpenRef.current = showBypassModal
  }, [showBypassModal])

  // Every attempt starts from a clean dialog. A failure leaves the error in
  // place and never closes the dialog, so the user can read it and decide.
  const runRecommendations = (bypass) => {
    setBypassError('')
    return handleRecomputeRecommendations(bypass)
  }

  const loading = isRecommendedMode ? recsLoading : jobsLoading
  // One banner for the whole screen: the active list read and the
  // applied-status read share one surface instead of stacking notices.
  const fetchError = (isRecommendedMode ? recsError : jobsError) || appliedStatusError
  const hasMore = isRecommendedMode ? recsHasMore : jobsHasMore

  const observerTarget = useRef(null)
  const hasMoreRef = useRef(hasMore)
  const loadingRef = useRef(loading)
  const isAllJobsModeRef = useRef(isAllJobsMode)

  useEffect(() => {
    hasMoreRef.current = hasMore
    loadingRef.current = loading
    isAllJobsModeRef.current = isAllJobsMode
  }, [hasMore, loading, isAllJobsMode])

  // Keep the synchronous applied-id mirror aligned with the shared read so the
  // apply guard sees the same set the badges render. A failed read joins the
  // page banner (the applied badges decide whether Easy Apply is offered, so
  // silence would change what the cards claim).
  useEffect(() => {
    appliedJobIdsRef.current = appliedJobIds
  }, [appliedJobIds])

  // A successful shared read supersedes the optimistic ids: the board and the
  // badges now have the server's answer, including when that answer is "not
  // applied". This is what keeps a stopgap badge from becoming permanent.
  useEffect(() => {
    if (applicationsData === undefined) return
    setOptimisticAppliedIds((prev) => (prev.size === 0 ? prev : new Set()))
  }, [applicationsData])

  const handleApply = useCallback(async (jobId) => {
    if (!currentUser) {
      navigate('/login')
      return
    }
    if (currentUser.role !== 'student') {
      toast.error('Only students can apply to jobs.')
      return
    }
    // A job already in flight (double click, or a click while its request is
    // pending) or already applied must not produce a second POST.
    if (applyingIdsRef.current.has(jobId) || appliedJobIdsRef.current.has(jobId)) {
      return
    }

    applyingIdsRef.current.add(jobId)
    setApplyingIds(prev => new Set(prev).add(jobId))

    // Set the synchronous guard and the rendered state together: between the
    // POST settling and the next render, a rapid second click must find the
    // id in the ref.
    const markApplied = () => {
      appliedJobIdsRef.current = new Set(appliedJobIdsRef.current).add(jobId)
      setOptimisticAppliedIds(prev => (prev.has(jobId) ? prev : new Set(prev).add(jobId)))
    }

    try {
      await api.post(`/api/jobs/${jobId}/apply`, { job_id: jobId })
      // Honest confirmation: the application record exists and is trackable.
      // No email is sent and there is no employer portal to share the profile.
      toast.success('Application submitted. Track it in My Applications.')
      // The POST proved the application exists: hold the badge on through the
      // shared re-read, and keep holding it if that re-read fails.
      markApplied()
    } catch (error) {
      const status = error?.response?.status ?? null
      toast.error(getApiError(error, 'Failed to apply'))
      if (status === 409) {
        // The server already holds this application (another tab, or a request
        // that raced this one). Flip the badge now so a second click cannot
        // send another POST that can only answer 409; the re-read below
        // replaces the optimistic id with the server's list when it succeeds.
        markApplied()
      }
    } finally {
      applyingIdsRef.current.delete(jobId)
      setApplyingIds(prev => {
        if (!prev.has(jobId)) return prev
        const next = new Set(prev)
        next.delete(jobId)
        return next
      })
    }

    // Every outcome re-reads the shared entry, so the board, the bell and the
    // dashboard follow the server rather than this request's status code. The
    // optimistic id above survives a failed re-read (state, not the guard ref,
    // is what renders the badge) and is cleared when a read succeeds.
    invalidate(CACHE_KEYS.applications)
    await refetchApplications()
  }, [currentUser, navigate, toast, refetchApplications])

  const handleOpenDetails = useCallback(async (job) => {
    try {
      const response = await api.get(`/api/job/${job.id}`)
      setSelectedJob(response.data.job)
    } catch (error) {
      console.error('Error fetching job details:', error)
      setSelectedJob(job)
    }
  }, [setSelectedJob])

  const setViewMode = (nextView) => {
    if (!showApplicantFeatures) return
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (nextView === 'all') {
        next.set('view', 'all')
        const currentSort = next.get('sort')
        if (currentSort === 'relevance' || currentSort === 'recent') {
          next.delete('sort')
        }
      } else {
        next.delete('view')
        if (next.get('sort') === 'relevance') {
          next.delete('sort')
        }
      }
      return next
    }, { replace: true })
  }

  const resetFilters = () => {
    setSearchParams((prev) => {
      const next = new URLSearchParams()
      if (showApplicantFeatures && prev.get('view') === 'all') {
        next.set('view', 'all')
      }
      return next
    }, { replace: true })
  }

  const updateFilter = (key, value) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (key === 'hide_applied') {
        if (value) next.set('hide_applied', 'true')
        else next.delete('hide_applied')
      } else if (key === 'sort') {
        if (!value || value === defaultSort) next.delete('sort')
        else next.set('sort', value)
      } else {
        if (!value) next.delete(key)
        else next.set(key, String(value))
      }
      return next
    }, { replace: true })
  }

  const activeFilterCount = [
    filters.q,
    filters.location,
    filters.work_type,
    filters.max_experience,
    filters.max_cgpa,
    filters.hide_applied ? '1' : '',
  ].filter(Boolean).length

  // Filter + sort shared by the `recommended` cards and the `more_matches`
  // show-more section (no per-list slicing constants — counts come from the API).
  //
  // The single keyword covers the old `q` field (title/company/description)
  // AND the old `skills` field (comma-separated skill tokens) with UNION
  // semantics: a job matches when EITHER the old title/company/description
  // substring check OR the old per-token skill check would have matched.
  const matchesFilters = useCallback((rec) => {
    const job = rec.job || rec
    if (!job) return false

    // Keyword: old `q` title / company / description check first.
    if (filters.q) {
      const q = filters.q.toLowerCase()
      const title = (job.title || '').toLowerCase()
      const company = (job.company || '').toLowerCase()
      const desc = (job.description || '').toLowerCase()
      if (title.includes(q) || company.includes(q) || desc.includes(q)) {
        // Title/company/description hit — union short-circuit, skip skills.
      } else {
        // Keyword: old `skills` check — every comma-separated token must
        // match some job skill (either direction substring). An empty token
        // list preserves the old skills-field pass-through (union hit).
        const skillTokens = q.split(',').map(s => s.trim()).filter(Boolean)
        if (skillTokens.length > 0) {
          const requiredSkills = Array.isArray(job.required_skills)
            ? job.required_skills.map(s => (typeof s === 'object' && s !== null ? String(s.name || '') : String(s)).toLowerCase().trim())
            : []
          const matchedSkills = rec.scoring_breakdown?.skills_breakdown?.matched_skills || []
          const partialSkills = rec.scoring_breakdown?.skills_breakdown?.partial_matches || []
          const recSkills = [...new Set([...matchedSkills, ...partialSkills])].map(s => String(s).toLowerCase().trim())

          const allJobSkills = [...new Set([...requiredSkills, ...recSkills])]

          const hasAllSkills = skillTokens.every(sf =>
            allJobSkills.some(js => js.includes(sf) || sf.includes(js))
          )
          if (!hasAllSkills) return false
        }
      }
    }

    // Location filter
    if (filters.location) {
      const locFilter = filters.location.toLowerCase()
      const city = (job.location_city || '').toLowerCase()
      const state = (job.location_state || '').toLowerCase()
      if (!city.includes(locFilter) && !state.includes(locFilter)) {
        return false
      }
    }

    // Work type filter
    if (filters.work_type) {
      if (job.work_type !== filters.work_type) {
        return false
      }
    }

    // Max experience filter
    if (filters.max_experience !== '') {
      const maxExp = Number(filters.max_experience)
      if (!Number.isNaN(maxExp)) {
        const jobMinExp = job.min_experience_years ?? 0
        if (jobMinExp > maxExp) return false
      }
    }

    // Max CGPA filter (null/unset min_cgpa means no cutoff, so it passes)
    if (filters.max_cgpa !== '') {
      const maxCgpa = Number(filters.max_cgpa)
      if (!Number.isNaN(maxCgpa)) {
        if (job.min_cgpa !== null && job.min_cgpa !== undefined && Number(job.min_cgpa) > maxCgpa) {
          return false
        }
      }
    }

    // Hide applied filter
    if (filters.hide_applied && appliedJobIds.has(job.id)) {
      return false
    }

    return true
  }, [
    filters.q,
    filters.location,
    filters.work_type,
    filters.max_experience,
    filters.max_cgpa,
    filters.hide_applied,
    appliedJobIds,
  ])

  const compareRecs = useCallback((a, b) => {
    const jobA = a.job || a
    const jobB = b.job || b

    if (filters.sort === 'recent') {
      const dateA = new Date(jobA.created_at || 0)
      const dateB = new Date(jobB.created_at || 0)
      return dateB - dateA
    } else if (filters.sort === 'title') {
      return (jobA.title || '').localeCompare(jobB.title || '')
    } else {
      // Relevance (score desc)
      const scoreA = a.match_score ?? a.score ?? 0
      const scoreB = b.match_score ?? b.score ?? 0
      return scoreB - scoreA
    }
  }, [filters.sort])

  // Filter recommendations locally
  const filteredRecommendations = useMemo(() => {
    return rawRecommendations.filter(matchesFilters)
  }, [rawRecommendations, matchesFilters])

  // Sort recommendations locally
  const sortedRecommendations = useMemo(() => {
    return filteredRecommendations.toSorted(compareRecs)
  }, [filteredRecommendations, compareRecs])

  const sortedMoreMatches = useMemo(() => {
    return moreMatches.filter(matchesFilters).toSorted(compareRecs)
  }, [moreMatches, matchesFilters, compareRecs])

  // Combined student list: recommended first, then more_matches. Existing
  // filter/sort is applied to each slice before concatenation, then the
  // combined list is batched client-side in groups of 21.
  const combinedSortedRecs = useMemo(() => {
    return [...sortedRecommendations, ...sortedMoreMatches]
  }, [sortedRecommendations, sortedMoreMatches])

  // Reset batching whenever the filter/sort changes so the first 21 of the
  // newly filtered list is shown.
  useEffect(() => {
    setVisibleCount(BATCH_SIZE)
  }, [debouncedFilters])

  const hasMoreBatched = visibleCount < combinedSortedRecs.length

  const visibleRecs = useMemo(() => {
    return combinedSortedRecs.slice(0, visibleCount)
  }, [combinedSortedRecs, visibleCount])

  const displayJobs = useMemo(() => {
    if (isRecommendedMode) {
      return visibleRecs.map(rec => rec.job).filter(Boolean)
    }
    if (filters.hide_applied) {
      return jobs.filter((job) => !appliedJobIds.has(job.id))
    }
    return jobs
  }, [isRecommendedMode, visibleRecs, jobs, filters.hide_applied, appliedJobIds])

  // "See more" is available while unshown client items remain, or while the
  // server still holds unfetched more_matches pages (offset paging in
  // useRecommendations stays intact; purpose=browse is preserved there).
  const showSeeMore = isRecommendedMode && (hasMoreBatched || canLoadMoreMatches)
  const studentExhausted = isRecommendedMode && !hasMoreBatched && !canLoadMoreMatches

  // Retry re-issues whichever fetch owns the banner's error: the shared
  // applications read (students only), the public listings (`All Jobs` mode)
  // or the recommendation pipeline (`Recommended` mode).
  const retryFetch = () => {
    if (showApplicantFeatures && applicationsError) {
      refetchApplications()
    }
    if (isRecommendedMode && recsError) {
      fetchRecommendations()
    } else if (isAllJobsMode && jobsError) {
      fetchJobs()
    }
  }

  const handleSeeMore = useCallback(async () => {
    if (hasMoreBatched) {
      setVisibleCount((c) => c + BATCH_SIZE)
    } else if (canLoadMoreMatches) {
      await loadMoreMatches()
      setVisibleCount((c) => c + BATCH_SIZE)
    }
  }, [hasMoreBatched, canLoadMoreMatches, loadMoreMatches])

  // Infinite Scroll Hook (active only in paginated All Jobs mode)
  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        if (
          entries[0].isIntersecting &&
          isAllJobsModeRef.current &&
          hasMoreRef.current &&
          !loadingRef.current
        ) {
          setPage((p) => p + 1)
        }
      },
      { threshold: 0.01, rootMargin: '200px' }
    )

    if (observerTarget.current) {
      observer.observe(observerTarget.current)
    }

    return () => {
      observer.disconnect()
    }
  }, [])



  return (
    <div className="relative">
      <div className="max-w-container-max mx-auto">

        {/* Header Row */}
        <div className="flex flex-col md:flex-row md:items-end md:justify-between mb-6 gap-4">
          <div>
            <h1 className="app-page-title mb-xs">
              {showApplicantFeatures ? 'Browse Jobs' : 'Browse Listings'}
            </h1>
            <p className="app-page-subtitle">
              {showApplicantFeatures
                ? 'Switch between AI recommendations and the full open job catalog.'
                : 'Discover opportunities that align with your career specifications.'}
            </p>
            {showApplicantFeatures && (
              <div
                role="tablist"
                aria-label="Job Catalog Mode"
                className="inline-flex items-center bg-surface-sunken p-1 rounded-card border border-hairline mt-3"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isRecommendedMode}
                  onClick={() => setViewMode('recommended')}
                  className={`px-4 py-1.5 rounded-md text-caption font-semibold transition-all ${
                    isRecommendedMode
                      ? 'bg-primary-600 text-white shadow-soft-xs'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  Recommended{recsTotal > 0 ? ` (${recsTotal})` : ''}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={isAllJobsMode}
                  onClick={() => setViewMode('all')}
                  className={`px-4 py-1.5 rounded-md text-caption font-semibold transition-all ${
                    isAllJobsMode
                      ? 'bg-primary-600 text-white shadow-soft-xs'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  All Jobs{jobsTotal > 0 ? ` (${jobsTotal})` : ''}
                </button>
              </div>
            )}
          </div>

          {showApplicantFeatures && (
            <div className="flex items-center gap-2 flex-shrink-0">
              <Link
                to="/dashboard/learning-paths"
                className="app-btn-secondary app-btn-sm inline-flex items-center gap-2"
              >
                <span>Learning Paths</span>
                <ArrowRight className="h-4 w-4 shrink-0" />
              </Link>
              {cooldownActive ? (
                <button
                  type="button"
                  onClick={() => runRecommendations(false)}
                  disabled={recalcLoading}
                  className="app-btn-primary app-btn-sm disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <span>{recalcLoading ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" /> : <Zap className="h-4 w-4 shrink-0" />}</span>
                  <span>Refresh Now ({bypassCost}c)</span>
                  <CooldownTimer
                    expiresAt={cooldownExpiresAt}
                    onCooldownEnd={handleCooldownEnd}
                    className="ml-1 rounded-pill border border-white/25 px-2 py-0.5 font-mono text-[10px] font-medium text-white"
                  />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => runRecommendations(false)}
                  disabled={recalcLoading}
                  className="app-btn-secondary app-btn-sm disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <RefreshCcw className={`h-4 w-4 shrink-0 ${recalcLoading ? 'animate-spin' : ''}`} />
                  <span>Re-run AI</span>
                </button>
              )}
            </div>
          )}
        </div>

        <FilterBar
          filters={filters}
          updateFilter={updateFilter}
          resetFilters={resetFilters}
          activeFilterCount={activeFilterCount}
          showApplicantFeatures={showApplicantFeatures}
          viewMode={viewMode}
        />

        {fetchError && (
          <ErrorNotice className="mb-4" message={fetchError} onRetry={retryFetch} />
        )}

        {/* scroll-mt keeps anchored/programmatic scrolls clear of the
            sticky header + FilterBar so the first row never clips underneath. */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 scroll-mt-24 pt-1">
          {displayJobs.map((job) => (
            <JobCard
              key={job.id}
              job={job}
              rec={recommendationDetailsByJobId[job.id] || null}
              candidateCity={candidateCity}
              candidateSkills={candidateSkills}
              isApplied={appliedJobIds.has(job.id)}
              isApplying={applyingIds.has(job.id)}
              showApplicantFeatures={showApplicantFeatures}
              jobsSearch={location.search}
              onApply={handleApply}
              onOpenDetails={handleOpenDetails}
            />
          ))}
        </div>

        {loading && (
          <div className="mt-8 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {Array(3).fill(0).map((_, i) => (
              <div key={i} className="h-72 bg-surface-sunken border border-hairline rounded-panel animate-pulse" />
            ))}
          </div>
        )}

        <div ref={observerTarget} className="mt-12 text-center">
          {(isRecommendedMode ? studentExhausted : !hasMore) && displayJobs.length > 0 && (
            <p className="text-caption text-ink-muted">No more jobs to load</p>
          )}
        </div>

        {showSeeMore && (
          <div className="mt-8 text-center">
            <button
              type="button"
              onClick={handleSeeMore}
              disabled={moreLoading}
 className="app-btn-secondary app-btn-sm inline-flex items-center gap-2 disabled:opacity-50"
            >
              {moreLoading ? 'Loading...' : 'See more'}
            </button>
          </div>
        )}

        {!loading && displayJobs.length === 0 && !fetchError && (
          <EmptyState
            icon={Briefcase}
            title="No Recommendations / Jobs Found"
            description="Try adjusting your filters or clearing them to broaden results."
            titleAs="h3"
            className="surface-card mt-10 p-10 text-center"
            iconClassName="w-12 h-12 text-ink-subtle mx-auto mb-3"
            titleClassName="app-section-title"
            descriptionClassName="text-body text-ink-muted mt-2"
            action={(
              <button
                type="button"
                onClick={resetFilters}
                className="app-btn-secondary app-btn-sm mt-5 inline-flex items-center gap-2"
              >
                <FilterX className="w-4 h-4" />
                Clear All Filters
              </button>
            )}
          />
        )}
      </div>

      {selectedJob && (
        <Modal
          isOpen
          onClose={() => setSelectedJob(null)}
          size="xl"
          title={selectedJob.title}
          footer={(
            <div className="flex gap-3">
              {appliedJobIds.has(selectedJob.id) ? (
                <button
                  type="button"
                  disabled
                  className="h-11 flex-1 inline-flex items-center justify-center gap-2 px-4 border border-success/25 bg-success/10 text-success-ink font-bold rounded-card cursor-not-allowed text-center shadow-soft-xs"
                >
                  <CheckCircle className="h-5 w-5 shrink-0 text-success-ink" aria-hidden="true" />
                  <span>Applied</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => handleApply(selectedJob.id)}
                  disabled={applyingIds.has(selectedJob.id)}
                  aria-busy={applyingIds.has(selectedJob.id)}
                  className="app-btn-primary inline-flex flex-1 items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {applyingIds.has(selectedJob.id)
                    ? <Loader2 className="h-5 w-5 shrink-0 animate-spin" aria-hidden="true" />
                    : <Send className="h-5 w-5 shrink-0" aria-hidden="true" />}
                  <span>Apply Now</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setSelectedJob(null)}
                className="app-btn-secondary"
              >
                Close
              </button>
            </div>
          )}
        >
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="inline-flex items-center gap-2 rounded-pill border border-primary-100 bg-primary-50 px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-primary-700">
                <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
                Job Details
              </div>
              <p className="text-caption font-semibold text-ink-muted flex items-center gap-2">
                <Building2 className="w-4 h-4 text-primary-500" aria-hidden="true" />
                {selectedJob.company}
              </p>
            </div>
            <Link
              to={`/job/${selectedJob.id}${location.search}`}
              state={{ jobsSearch: location.search }}
              className="inline-flex items-center gap-1.5 text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline"
            >
              <span>Full Page</span>
              <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
            </Link>
          </div>

          <div className="space-y-6">
                {(() => {
                  const recommendation = recommendationDetailsByJobId[selectedJob.id] || null
                  const explanationText = recommendation?.explanation || recommendation?.explain
                  const breakdownEntries = recommendation?.scoring_breakdown && typeof recommendation.scoring_breakdown === 'object'
                    ? Object.entries(recommendation.scoring_breakdown).filter(([, value]) => value !== null && value !== undefined)
                    : []

                  const explanationLines = recommendation?.explanation
                    ? [recommendation.explanation]
                    : Array.isArray(explanationText)
                      ? explanationText.filter(Boolean)
                      : typeof explanationText === 'string'
                        ? explanationText.split(/\n+/).map((line) => line.trim()).filter(Boolean)
                        : typeof explanationText === 'object' && explanationText !== null
                          ? (explanationText.reasons || [explanationText.summary || '']).filter(Boolean)
                          : []

                  if (!recommendation) return null

                  return (
                    <div className={`border rounded-panel p-5 space-y-4 ${recommendation?.is_fallback ? 'bg-warning/5 border-warning/25' : 'bg-surface-raised border-hairline'}`}>
                      <div className="flex items-start justify-between gap-4">
                        <div>
                          <div className="flex items-center gap-2 mb-1">
                            <p className="app-label">
                              Recommendation Insights
                            </p>
                          </div>
                          <h3 className="app-section-title">Why this job is recommended</h3>
                        </div>
                      </div>

                      {explanationLines.length > 0 ? (
                        <ul className="space-y-2">
                          {explanationLines.slice(0, 4).map((line) => (
                            <li key={line} className="flex items-start gap-2 text-sm text-ink-muted">
                              <CheckCircle className="w-4 h-4 text-success-ink mt-0.5 flex-shrink-0" aria-hidden="true" />
                              <span>{line}</span>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-sm text-ink-muted">
                          This role is aligned with your skills, location, and experience profile.
                        </p>
                      )}

                      {breakdownEntries.length > 0 && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
                          {breakdownEntries.slice(0, 6).map(([key, value]) => (
                            <div key={key} className="rounded-card border border-hairline bg-surface-raised p-3">
                              <p className="app-label">{formatBreakdownLabel(key)}</p>
                              <p className="mt-1 text-sm font-semibold text-ink break-words">{String(value)}</p>
                            </div>
                          ))}
                        </div>
                      )}
                      {
                        // Render key skills: prefer explicit job.required_skills, fallback to recommendation matched/partial skills
                        (() => {
                          const explicit = Array.isArray(selectedJob.required_skills) && selectedJob.required_skills.length > 0
                          const matched = recommendation?.scoring_breakdown?.skills_breakdown?.matched_skills || []
                          const partial = recommendation?.scoring_breakdown?.skills_breakdown?.partial_matches || []
                          const fallbackSkills = [...new Set([...matched, ...partial])]
                          const skillsToRender = explicit ? selectedJob.required_skills.slice(0, 8) : fallbackSkills.slice(0, 8)

                          if (!skillsToRender || skillsToRender.length === 0) {
                            return (
                              <div className="rounded-card border border-warning/25 bg-warning/10 p-4">
                                <div className="flex items-start gap-3">
                                  <div className="flex-1 text-sm text-warning-ink">
                                    <div className="font-medium">No role-specific skills available</div>
                                    <div className="text-xs text-warning-ink/90 mt-1">We couldn't find explicit skills for this job. You can re-run recommendations or update your profile to surface skill matches.</div>
                                    <div className="mt-3 flex gap-2">
                                      <button
                                        type="button"
                                        onClick={() => runRecommendations(false)}
                                        disabled={recalcLoading}
                                        aria-busy={recalcLoading}
                                        className="app-btn-secondary app-btn-sm"
                                      >
                                        Re-run Recommendations
                                      </button>
                                      <Link to="/student/profile" className="px-3 py-1 bg-surface-raised border border-hairline rounded-card text-xs text-ink font-bold">Update Profile</Link>
                                    </div>
                                  </div>
                                </div>
                              </div>
                            )
                          }

                          return (
                            <div>
                              <h3 className="text-sm font-semibold text-ink">Key Skills</h3>
                              <div className="mt-2 flex flex-wrap gap-2">
                                {skillsToRender.map((skill, idx) => {
                                  const skillName = typeof skill === 'string' ? skill : (skill?.name || skill?.skill || `Skill ${idx + 1}`)
                                  const reqName = skillName.toLowerCase().trim()
                                  const isMatched = checkSkillMatch(candidateSkills, reqName) ||
                                                    matched.some(m => checkSkillMatch([m], reqName)) ||
                                                    partial.some(p => checkSkillMatch([p], reqName))
                                  return (
                                    <span
                                      key={skillName}
                                      className={`px-3 py-1 rounded-pill text-xs font-medium border transition-colors inline-flex items-center ${
                                        isMatched
                                          ? 'bg-success/10 border-success/25 text-success-ink'
                                          : 'bg-surface-sunken border-hairline text-ink-muted'
                                      }`}
                                    >
                                      {isMatched && <Check className="w-3 h-3 mr-1 text-success-ink flex-shrink-0" aria-hidden="true" />}
                                      {skillName}
                                    </span>
                                  )
                                })}
                              </div>
                            </div>
                          )
                        })()
                      }
                    </div>
                  )
                })()}

                <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                  {selectedJob.location_city && selectedJob.location_state && (
                    <div className="rounded-card border border-hairline bg-surface-sunken p-4">
                      <div className="flex items-center gap-2 mb-2">
                        <MapPin className="w-5 h-5 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                        <span className="text-caption text-ink-muted">Location</span>
                      </div>
                      <p className="text-sm font-bold text-ink">{selectedJob.location_city}, {selectedJob.location_state}</p>
                    </div>
                  )}
                  {selectedJob.work_type && (
                    <div className="rounded-card border border-hairline bg-surface-sunken p-4">
                      <div className="flex items-center gap-2 mb-2">
                        <Clock className="w-5 h-5 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                        <span className="text-caption text-ink-muted">Work Type</span>
                      </div>
                      <p className="text-sm font-bold text-ink capitalize">{selectedJob.work_type}</p>
                    </div>
                  )}
                  {selectedJob.min_experience_years !== null && selectedJob.min_experience_years !== undefined && selectedJob.min_experience_years > 0 && (
                    <div className="rounded-card border border-hairline bg-surface-sunken p-4">
                      <div className="flex items-center gap-2 mb-2">
                        <Sparkles className="w-5 h-5 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                        <span className="text-caption text-ink-muted">Experience</span>
                      </div>
                      <p className="text-sm font-bold text-ink">{selectedJob.min_experience_years}+ years</p>
                    </div>
                  )}
                  {selectedJob.min_cgpa && (
                    <div className="rounded-card border border-hairline bg-surface-sunken p-4">
                      <div className="flex items-center gap-2 mb-2">
                        <Award className="w-5 h-5 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                        <span className="text-caption text-ink-muted">Min CGPA</span>
                      </div>
                      <p className="text-sm font-bold text-ink">{selectedJob.min_cgpa}</p>
                    </div>
                  )}
                  {selectedJob.expires_at && (
                    <div className="rounded-card border border-hairline bg-surface-sunken p-4">
                      <div className="flex items-center gap-2 mb-2">
                        <Clock className="w-5 h-5 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                        <span className="text-caption text-ink-muted">Expires</span>
                      </div>
                      <p className="text-sm font-bold text-ink">{new Date(selectedJob.expires_at).toLocaleDateString()}</p>
                    </div>
                  )}
                </div>

                {selectedJob.description && (
                  <div className="surface-card p-5">
                    <h3 className="app-section-title mb-3">About This Role</h3>
                    <div className="text-body text-ink-muted leading-relaxed">
                      <JobDescription>{selectedJob.description}</JobDescription>
                    </div>
                  </div>
                )}

                <div className="surface-card p-5">
                  <h3 className="app-section-title mb-2">Useful next steps</h3>
                  <p className="text-sm text-ink-muted leading-relaxed">
                    Open the job application and review the required skills. To build a gap-focused study plan, complete a mock interview from your dashboard — the skill-gap analysis will generate a personalized learning path for the areas you missed.
                  </p>
                </div>
          </div>
        </Modal>
      )}

      <BypassModal
        open={showBypassModal}
        onClose={() => {
          setBypassError('')
          setShowBypassModal(false)
        }}
        cooldownExpiresAt={cooldownExpiresAt}
        onCooldownEnd={handleCooldownEnd}
        creditsBalance={creditsBalance}
        bypassCost={bypassCost}
        recalcLoading={recalcLoading}
        onConfirmBypass={() => runRecommendations(true)}
        error={bypassError}
      />

      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
