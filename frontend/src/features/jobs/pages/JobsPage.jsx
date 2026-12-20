import { useState, useEffect, useRef, useMemo, useCallback, lazy, Suspense } from 'react'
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
  Send,
  Mic,
  Upload,
  Bookmark,
  Info,
  Lock,
  X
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
import { checkSkillMatch } from '../../../shared/utils/skillMatch'
import { useCachedQuery, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import { useStudentResumes } from '../../../shared/hooks/useStudentResumes'
import { loadApplications } from '../../../shared/api/queries'
import JobCard from '../components/JobCard'
import JobDescription from '../components/JobDescription'
import SanitizedJobHtml from '../components/SanitizedJobHtml'
import FilterBar, { TIER_LABELS } from '../components/FilterBar'
import { CooldownTimer } from '../components/CooldownTimer'
import FormField from '../../../shared/components/FormField'
import EmptyState from '../../../shared/components/EmptyState'
import LiveRegion from '../../../shared/components/LiveRegion'
import { startExternalApply } from '../utils/externalApply'
import { isSubmittedApplicationStatus } from '../../../shared/utils/applicationStatus'

const WORKPLACE_TO_WORK_TYPE = {
  remote: 'remote',
  hybrid: 'hybrid',
  onsite: 'on-site',
  'on-site': 'on-site',
  on_site: 'on-site',
}

function normalizeWorkType(workType, workplace) {
  const wt = String(workType || '').trim()
  if (wt) return wt
  const wp = String(workplace || '').trim().toLowerCase()
  return WORKPLACE_TO_WORK_TYPE[wp] || ''
}

const BypassModal = lazy(() => import('../components/BypassModal'))
const ApplyReviewModal = lazy(() => import('../components/ApplyReviewModal'))
const Modal = lazy(() => import('../../../shared/components/Modal'))
const ResumeUploadModal = lazy(() => import('../../../shared/components/ResumeUploadModal'))

function safeExternalWebsite(url) {
  const trimmed = String(url || '').trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : null
  } catch {
    return null
  }
}

export default function JobsPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const toast = useToast()
  const { success: toastSuccess, error: toastError, info: toastInfo } = toast
  const currentUser = useMemo(() => secureStorage.getItem('user'), [])
  const isStudent = currentUser?.role === 'student'
  const isSignedInNonStudent = Boolean(currentUser && !isStudent)
  const canApply = !currentUser || isStudent
  const isDashboardUser = currentUser?.role === 'student' || currentUser?.role === 'admin'

  const [selectedJobDetails, setSelectedJobDetails] = useState(null)
  const selectedJob = selectedJobDetails?.job ?? null
  const selectedEmployer = selectedJobDetails?.employer ?? null
  const selectedEmployerWebsite = safeExternalWebsite(selectedEmployer?.website)
  const [showUploadModal, setShowUploadModal] = useState(false)
  const [applyReviewJob, setApplyReviewJob] = useState(null)
  const [applyError, setApplyError] = useState('')

  // The paid refresh happens inside the top-layer bypass dialog. The hook
  // reports a 402/network failure through `toast.error`, but a toast raised
  // behind a native <dialog> is invisible and expires in 3 s. Mirror that
  // error into inline dialog state while the dialog is open; every other toast
  // still goes through the shared queue untouched.
  const [bypassError, setBypassError] = useState('')
  const [bypassCreditError, setBypassCreditError] = useState(null)
  const bypassOpenRef = useRef(false)
  const recommendationsToast = {
    ...toast,
    error: (message, duration, meta) => {
      if (bypassOpenRef.current) {
        setBypassError(String(message ?? ''))
        setBypassCreditError(
          meta?.creditError ??
            (meta?.status === 402
              ? {
                  status: 402,
                  message: String(message ?? ''),
                  reason: 'insufficient_credits',
                  isPremium: false,
                  canUpgradeToResolve: true,
                }
              : null)
        )
        return undefined
      }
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
    enabled: isStudent,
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
  const [dismissedJobIds, setDismissedJobIds] = useState(() => new Set())
  const appliedJobIds = useMemo(() => {
    const ids = new Set(
      (applicationsData ?? [])
        .filter((app) => isSubmittedApplicationStatus(app.status) && String(app.status || '').toLowerCase() !== 'withdrawn')
        .map((app) => app.job_id)
    )
    for (const id of optimisticAppliedIds) ids.add(id)
    return ids
  }, [applicationsData, optimisticAppliedIds])
  const applicationStatusByJobId = useMemo(() => {
    const map = new Map()
    for (const app of applicationsData ?? []) {
      if (app?.job_id !== undefined && app?.job_id !== null) {
        map.set(app.job_id, app.status)
      }
    }
    return map
  }, [applicationsData])
  // Per-job in-flight applications. A Set is required: a single id would
  // re-enable job A's button while job B's request is still pending.
  const [applyingIds, setApplyingIds] = useState(new Set())
  const [savedSearches, setSavedSearches] = useState([])
  const [savedSearchesLimit, setSavedSearchesLimit] = useState(10)
  const [showSaveSearchModal, setShowSaveSearchModal] = useState(false)
  const [saveSearchName, setSaveSearchName] = useState('')
  const [saveSearchAlerts, setSaveSearchAlerts] = useState(true)
  const [savingSearch, setSavingSearch] = useState(false)
  const [saveSearchError, setSaveSearchError] = useState('')
  const [busySavedSearchIds, setBusySavedSearchIds] = useState(() => new Set())
  // Synchronous mirror of `applyingIds` for the handler's re-entry guard
  // (state lags a render behind a rapid second click).
  const applyingIdsRef = useRef(new Set())
  const appliedJobIdsRef = useRef(new Set())

  const rawView = searchParams.get('view')
  const rawSavedOnly = isStudent && searchParams.get('saved_only') === 'true'

  // Personalized recommendations run for students; when a new student has no
  // applicant profile yet (404 -> needsResume), JobsPage falls back to the
  // public job catalog via useJobs so they can browse roles immediately.
  // Keeping this enabled in `All Jobs` mode enriches catalog cards with
  // `Top Match` / skill-match badges without spending credits.
  const {
    rawRecommendations,
    recommendationDetailsByJobId,
    savedCount,
    triageBusyIds,
    handleToggleSave,
    handleDismiss,
    moreMatches,
    canLoadMoreMatches,
    moreLoading,
    loadMoreMatches,
    loading: recsLoading,
    fetchError: recsError,
    needsResume,
    hasApplicant,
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
  } = useRecommendations({
    enabled: isStudent,
    toast: recommendationsToast,
    savedOnly: rawSavedOnly,
  })

  // Dual-mode catalog: signed-in students with an applicant profile default to
  // 'recommended' and can switch freely to 'all' (full paginated catalog)
  // without spending credits. Students without a resume (needsResume) and
  // non-students browse the public catalog directly.
  const isPersonalizedMode = isStudent && !needsResume
  const viewMode = isPersonalizedMode
    ? (rawView === 'all' ? 'all' : 'recommended')
    : 'all'
  const isRecommendedMode = isPersonalizedMode && viewMode === 'recommended'
  const isAllJobsMode = !isRecommendedMode

  const defaultSort = isPersonalizedMode ? 'relevance' : 'recent'
  const qParam = searchParams.get('q') || ''
  const locationParam = searchParams.get('location') || ''
  const workTypeParam = searchParams.get('work_type') || ''
  const workplaceParam = searchParams.get('workplace') || ''
  const tierRawParam = searchParams.get('tier') || ''
  const tierParam = useMemo(
    () => (tierRawParam ? tierRawParam.split(',').map((t) => t.trim()).filter(Boolean) : []),
    [tierRawParam]
  )
  const companyIdParam = searchParams.get('company_id') || ''
  const maxExperienceParam = searchParams.get('max_experience') || ''
  const maxCgpaParam = searchParams.get('max_cgpa') || ''
  const hideAppliedParam = isPersonalizedMode && searchParams.get('hide_applied') === 'true'
  const savedOnlyParam = isPersonalizedMode && rawSavedOnly
  const rawSortParam = searchParams.get('sort') || ''
  const validSorts = isPersonalizedMode ? ['relevance', 'recent', 'title'] : ['recent', 'title']
  const sortParam = validSorts.includes(rawSortParam) ? rawSortParam : defaultSort

  const filters = useMemo(() => ({
    q: qParam,
    location: locationParam,
    work_type: workTypeParam,
    workplace: workplaceParam,
    tier: tierParam,
    company_id: companyIdParam,
    max_experience: maxExperienceParam,
    max_cgpa: maxCgpaParam,
    hide_applied: hideAppliedParam,
    saved_only: savedOnlyParam,
    sort: sortParam,
  }), [
    qParam,
    locationParam,
    workTypeParam,
    workplaceParam,
    tierParam,
    companyIdParam,
    maxExperienceParam,
    maxCgpaParam,
    hideAppliedParam,
    savedOnlyParam,
    sortParam,
  ])
  const debouncedFilters = useDebounce(filters, DEBOUNCE_DELAYS.FILTER)
  const debouncedSearch = useDebounce(location.search, DEBOUNCE_DELAYS.FILTER)

  const pageSize = 12
  const [page, setPage] = useState(1)

  // Client-side batching for the combined student list (recommended first,
  // then more_matches): 21 per batch keeps the 3-column grid aligned.
  const BATCH_SIZE = 21
  const [visibleCount, setVisibleCount] = useState(BATCH_SIZE)

  // Preserve `sort=relevance` for personalized students with an applicant
  // profile; fall back to `recent` only for anonymous users or students
  // without a parsed resume (or before an uncached applicant profile resolves).
  const canUseRelevanceSort = isPersonalizedMode && hasApplicant
  const effectiveSort = !canUseRelevanceSort && debouncedFilters.sort === 'relevance'
    ? 'recent'
    : debouncedFilters.sort
  const jobsFilters = useMemo(() => ({
    q: debouncedFilters.q,
    location: debouncedFilters.location,
    work_type: debouncedFilters.work_type,
    workplace: debouncedFilters.workplace,
    tier: debouncedFilters.tier,
    company_id: debouncedFilters.company_id,
    max_experience: debouncedFilters.max_experience,
    max_cgpa: debouncedFilters.max_cgpa,
    hide_applied: debouncedFilters.hide_applied,
    sort: effectiveSort,
    saved_only: canUseRelevanceSort && Boolean(debouncedFilters.saved_only),
  }), [
    debouncedFilters.q,
    debouncedFilters.location,
    debouncedFilters.work_type,
    debouncedFilters.workplace,
    debouncedFilters.tier,
    debouncedFilters.company_id,
    debouncedFilters.max_experience,
    debouncedFilters.max_cgpa,
    debouncedFilters.hide_applied,
    effectiveSort,
    canUseRelevanceSort,
    debouncedFilters.saved_only,
  ])

  const {
    jobs,
    total: jobsTotal,
    facets: jobsFacets,
    hasMore: jobsHasMore,
    loading: jobsLoading,
    fetchError: jobsError,
    fetchJobs,
  } = useJobs({ enabled: isAllJobsMode, debouncedFilters: jobsFilters, page, setPage, pageSize })

  const refreshResume = useCallback(
    async () => (await api.get(`/api/student/profile?t=${Date.now()}`)).data,
    []
  )
  const refreshRecommendations = useCallback(async () => {
    await fetchRecommendations()
    refetchApplications()
  }, [fetchRecommendations, refetchApplications])

  const openUploadModal = useCallback(() => {
    setShowUploadModal(true)
  }, [])

  const closeUploadModal = useCallback(() => {
    setShowUploadModal(false)
  }, [])

  const handleUploadComplete = useCallback(
    ({ libraryOnly }) => {
      if (libraryOnly) {
        toastSuccess(
          'Resume added to your library. Your master profile was not modified.',
          6000,
          {
            label: 'View in Library',
            onClick: () => navigate('/student/profile#resume'),
          }
        )
        return
      }
      toastSuccess('Resume uploaded and your master profile has been updated.')
    },
    [toastSuccess, navigate]
  )

  useEffect(() => {
    bypassOpenRef.current = showBypassModal
  }, [showBypassModal])

  // Every attempt starts from a clean dialog. A failure leaves the error in
  // place and never closes the dialog, so the user can read it and decide.
  const runRecommendations = (bypass) => {
    setBypassError('')
    setBypassCreditError(null)
    return handleRecomputeRecommendations(bypass)
  }

  const recsTotal = rawRecommendations.length + moreMatches.length
  const loading = isRecommendedMode ? recsLoading : jobsLoading
  // One banner for the whole screen: the active list read and the
  // applied-status read share one surface instead of stacking notices.
  const fetchError = (isRecommendedMode ? recsError : jobsError) || appliedStatusError
  const hasMore = isRecommendedMode ? false : jobsHasMore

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

  const { resumes, selectedUploadId, setSelectedUploadId, refresh: refreshResumes, addResume } = useStudentResumes({
    enabled: isStudent && !needsResume && Boolean(applyReviewJob),
  })

  useEffect(() => {
    if (!isStudent) {
      setSavedSearches([])
      return undefined
    }
    let cancelled = false
    api
      .get('/api/student/saved-searches')
      .then((res) => {
        if (cancelled) return
        const list = Array.isArray(res?.data?.saved_searches) ? res.data.saved_searches : []
        setSavedSearches(list)
        if (typeof res?.data?.limit === 'number') {
          setSavedSearchesLimit(res.data.limit)
        }
      })
      .catch(() => {
        // silent-ok: saved searches are optional toolbar enrichment; browsing stays usable
        if (!cancelled) {
          setSavedSearches([])
        }
      })
    return () => {
      cancelled = true
    }
  }, [isStudent])

  const effectiveSaveWorkType = useMemo(
    () => normalizeWorkType(filters.work_type, filters.workplace),
    [filters.work_type, filters.workplace]
  )

  const selectedSaveTiers = useMemo(
    () => (Array.isArray(filters.tier) ? filters.tier.filter(Boolean) : []),
    [filters.tier]
  )

  const selectedSaveCompanyName = useMemo(() => {
    if (!filters.company_id) return ''
    const targetId = String(filters.company_id)
    const fromFacet = jobsFacets?.companies?.find((company) => String(company.id) === targetId)?.name
    if (fromFacet) return fromFacet
    const fromSaved = savedSearches.find(
      (item) => item.company_id != null && String(item.company_id) === targetId && item.company_name
    )?.company_name
    return fromSaved || ''
  }, [filters.company_id, jobsFacets, savedSearches])

  const handleOpenSaveSearch = useCallback(() => {
    const formattedTiers = selectedSaveTiers.map((tier) => TIER_LABELS[tier] || tier).join(', ')
    const suggested = [
      filters.q,
      filters.location,
      effectiveSaveWorkType,
      formattedTiers,
      selectedSaveCompanyName,
    ]
      .map((v) => String(v || '').trim())
      .filter(Boolean)
      .join(' · ')
    setSaveSearchName(suggested.slice(0, 100))
    setSaveSearchAlerts(true)
    setSaveSearchError('')
    setShowSaveSearchModal(true)
  }, [
    filters.q,
    filters.location,
    effectiveSaveWorkType,
    selectedSaveTiers,
    selectedSaveCompanyName,
  ])

  const handleCloseSaveSearch = useCallback(() => {
    if (savingSearch) return
    setShowSaveSearchModal(false)
    setSaveSearchError('')
  }, [savingSearch])

  const parsedSaveSearchSkills = useMemo(() => {
    const raw = filters.q.trim()
    if (!raw.includes(',')) return []
    const seen = new Set()
    const tokens = []
    for (const part of raw.split(',')) {
      const cleaned = part.trim()
      if (!cleaned) continue
      const key = cleaned.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      tokens.push(cleaned)
      if (tokens.length >= 10) break
    }
    return tokens.length > 1 ? tokens : []
  }, [filters.q])

  const handleSaveSearchSubmit = useCallback(async (event) => {
    event.preventDefault()
    const trimmedName = saveSearchName.trim()
    if (!trimmedName || savingSearch) return
    setSaveSearchError('')
    setSavingSearch(true)
    setSaveSearchError('')
    try {
      const parsedCompanyId = filters.company_id ? Number(filters.company_id) : null
      const response = await api.post('/api/student/saved-searches', {
        name: trimmedName,
        q: filters.q.trim() || null,
        location: filters.location.trim() || null,
        work_type: effectiveSaveWorkType || null,
        experience_tiers: selectedSaveTiers.length > 0 ? selectedSaveTiers : null,
        company_id: Number.isInteger(parsedCompanyId) && parsedCompanyId > 0 ? parsedCompanyId : null,
        sort: filters.sort || (isPersonalizedMode ? 'relevance' : 'recent'),
        alerts_enabled: Boolean(saveSearchAlerts),
      })
      const created = response?.data?.saved_search
      if (created) {
        setSavedSearches((prev) => [created, ...prev.filter((item) => item.id !== created.id)])
      }
      setSaveSearchError('')
      setShowSaveSearchModal(false)
      setSaveSearchName('')
      setSaveSearchError('')
      toastSuccess(
        saveSearchAlerts
          ? `Saved "${trimmedName}" with in-app alerts enabled.`
          : `Saved search "${trimmedName}".`
      )
    } catch (error) {
      setSaveSearchError(getApiError(error, 'Failed to save search'))
    } finally {
      setSavingSearch(false)
    }
  }, [
    saveSearchName,
    savingSearch,
    filters.q,
    filters.location,
    filters.company_id,
    filters.sort,
    effectiveSaveWorkType,
    selectedSaveTiers,
    isPersonalizedMode,
    saveSearchAlerts,
    toastSuccess,
  ])

  const handleApplySavedSearch = useCallback((search) => {
    const requestedSort = search.sort || (isRecommendedMode ? 'relevance' : 'recent')
    const normalizedSort = !isRecommendedMode && requestedSort === 'relevance'
      ? 'recent'
      : requestedSort
    setSearchParams((prev) => {
      const next = new URLSearchParams()
      if (isPersonalizedMode && prev.get('view') === 'all') {
        next.set('view', 'all')
      }
      if (search.q) next.set('q', String(search.q))
      if (search.location) next.set('location', String(search.location))
      if (search.work_type) next.set('work_type', String(search.work_type))
      if (Array.isArray(search.experience_tiers) && search.experience_tiers.length > 0) {
        next.set('tier', search.experience_tiers.join(','))
      }
      if (search.company_id != null && String(search.company_id).trim() !== '') {
        next.set('company_id', String(search.company_id))
      }
      if (normalizedSort && normalizedSort !== defaultSort) {
        next.set('sort', normalizedSort)
      }
      return next
    }, { replace: true })
    setPage(1)
    toastSuccess(`Applied saved search "${search.name}".`)
  }, [isPersonalizedMode, isRecommendedMode, defaultSort, setSearchParams, toastSuccess])

  const handleToggleSavedSearchAlerts = useCallback(async (search) => {
    if (busySavedSearchIds.has(search.id)) return
    setBusySavedSearchIds((prev) => new Set(prev).add(search.id))
    const nextEnabled = !search.alerts_enabled
    try {
      const response = await api.patch(`/api/student/saved-searches/${search.id}`, {
        alerts_enabled: nextEnabled,
      })
      const updated = response?.data?.saved_search ?? { ...search, alerts_enabled: nextEnabled }
      setSavedSearches((prev) => prev.map((item) => (item.id === search.id ? updated : item)))
      toastSuccess(
        nextEnabled
          ? `Alerts enabled for "${search.name}".`
          : `Alerts paused for "${search.name}".`
      )
    } catch (error) {
      toastError(getApiError(error, 'Failed to update alert setting'))
    } finally {
      setBusySavedSearchIds((prev) => {
        const next = new Set(prev)
        next.delete(search.id)
        return next
      })
    }
  }, [busySavedSearchIds, toastSuccess, toastError])

  const handleDeleteSavedSearch = useCallback(async (search) => {
    if (busySavedSearchIds.has(search.id)) return
    setBusySavedSearchIds((prev) => new Set(prev).add(search.id))
    try {
      await api.delete(`/api/student/saved-searches/${search.id}`)
      setSavedSearches((prev) => prev.filter((item) => item.id !== search.id))
      toastSuccess(`Deleted saved search "${search.name}".`)
    } catch (error) {
      toastError(getApiError(error, 'Failed to delete saved search'))
    } finally {
      setBusySavedSearchIds((prev) => {
        const next = new Set(prev)
        next.delete(search.id)
        return next
      })
    }
  }, [busySavedSearchIds, toastSuccess, toastError])

  const handleOpenApplyReview = useCallback((jobOrId) => {
    const user = secureStorage.getItem('user')
    if (!user) {
      navigate('/login')
      return
    }
    if (user.role !== 'student') {
      toastError('Only students can apply to jobs.')
      return
    }
    const jobObj = typeof jobOrId === 'object' && jobOrId !== null ? jobOrId : { id: jobOrId }
    if (jobObj.source_type === 'external') {
      const result = startExternalApply(jobObj, {
        onTracked: () => {
          invalidate(CACHE_KEYS.applications)
          refetchApplications()
        },
        onTrackedError: () => {
          invalidate(CACHE_KEYS.applications)
          refetchApplications()
          toastError('Opened the company site, but could not record it in your tracker.')
        },
      })
      if (!result.started) {
        toastError(result.error || 'Could not open the company site.')
      } else {
        const companyLabel = jobObj.company || 'company'
        toastInfo(
          `Opened ${companyLabel} application in a new tab. Use Open link if no tab appeared.`,
          5000,
          {
            label: 'Open link',
            onClick: () => window.open(result.url, '_blank', 'noopener,noreferrer'),
          }
        )
      }
      setSelectedJobDetails(null)
      return
    }
    if (needsResume) {
      setSelectedJobDetails(null)
      openUploadModal()
      return
    }
    if (applyingIdsRef.current.has(jobObj.id) || appliedJobIdsRef.current.has(jobObj.id)) {
      return
    }
    setSelectedJobDetails(null)
    setApplyError('')
    setApplyReviewJob(jobObj)
  }, [navigate, toastError, toastInfo, refetchApplications, needsResume, openUploadModal])

  const handleApply = useCallback(async (jobId, coverLetter = null, uploadIdOverride = null) => {
    const user = secureStorage.getItem('user')
    if (!user) {
      navigate('/login')
      return
    }
    if (user.role !== 'student') {
      toastError('Only students can apply to jobs.')
      return
    }
    if (needsResume) {
      setSelectedJobDetails(null)
      setApplyReviewJob(null)
      setApplyError('')
      openUploadModal()
      return
    }
    // A job already in flight (double click, or a click while its request is
    // pending) or already applied must not produce a second POST.
    if (applyingIdsRef.current.has(jobId) || appliedJobIdsRef.current.has(jobId)) {
      return
    }

    applyingIdsRef.current.add(jobId)
    setApplyingIds(prev => new Set(prev).add(jobId))
    setApplyError('')

    // Set the synchronous guard and the rendered state together: between the
    // POST settling and the next render, a rapid second click must find the
    // id in the ref.
    const markApplied = () => {
      appliedJobIdsRef.current = new Set(appliedJobIdsRef.current).add(jobId)
      setOptimisticAppliedIds(prev => (prev.has(jobId) ? prev : new Set(prev).add(jobId)))
    }

    try {
      const payload = { job_id: jobId, cover_letter: coverLetter }
      if (uploadIdOverride) {
        payload.upload_id = Number(uploadIdOverride)
      }
      await api.post(`/api/jobs/${jobId}/apply`, payload)
      // Honest confirmation: the application record exists and is trackable.
      // No email is sent and there is no employer portal to share the profile.
      toastSuccess('Application submitted. Track it in My Applications.')
      // The POST proved the application exists: hold the badge on through the
      // shared re-read, and keep holding it if that re-read fails.
      markApplied()
      setApplyReviewJob(null)
      setApplyError('')
    } catch (error) {
      const status = error?.response?.status ?? null
      const message = getApiError(error, 'Failed to apply')
      if (status === 409) {
        // The server already holds this application (another tab, or a request
        // that raced this one). Flip the badge now so a second click cannot
        // send another POST that can only answer 409; the re-read below
        // replaces the optimistic id with the server's list when it succeeds.
        toastError(message)
        markApplied()
        setApplyReviewJob(null)
        setApplyError('')
      } else {
        setApplyError(message)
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
  }, [navigate, toastSuccess, toastError, refetchApplications, needsResume, openUploadModal])

  const handleOpenDetails = useCallback(async (job) => {
    try {
      const response = await api.get(`/api/job/${job.id}`)
      const detailJob = response.data?.job ?? job
      const employer = response.data?.employer ?? null
      setSelectedJobDetails({
        job: {
          ...job,
          ...detailJob,
          company: detailJob.company || employer?.company_name || job.company || 'Unknown',
        },
        employer,
      })
    } catch (error) {
      console.error('Error fetching job details:', error)
      setSelectedJobDetails({
        job,
        employer: job.company ? { company_name: job.company } : null,
      })
    }
  }, [])

  const setViewMode = (nextView) => {
    if (!isPersonalizedMode) return
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (nextView === 'all') {
        next.set('view', 'all')
        next.delete('saved_only')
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
      if (isPersonalizedMode && prev.get('view') === 'all') {
        next.set('view', 'all')
      }
      return next
    }, { replace: true })
  }

  const handleDismissJob = useCallback((jobId) => {
    if (selectedJob?.id === jobId) {
      setSelectedJobDetails(null)
    }
    setDismissedJobIds((prev) => new Set(prev).add(jobId))
    return handleDismiss(jobId)
  }, [selectedJob, handleDismiss])

  const updateFilter = (key, value) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      if (key === 'hide_applied') {
        if (value) next.set('hide_applied', 'true')
        else next.delete('hide_applied')
      } else if (key === 'saved_only') {
        if (value) next.set('saved_only', 'true')
        else next.delete('saved_only')
      } else if (key === 'tier') {
        const list = Array.isArray(value) ? value.filter(Boolean) : []
        if (list.length === 0) next.delete('tier')
        else next.set('tier', list.join(','))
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

  const activeFilterCount =
    [
      filters.q,
      filters.location,
      filters.work_type,
      filters.workplace,
      filters.company_id,
      filters.max_experience,
      filters.max_cgpa,
      filters.hide_applied ? '1' : '',
      filters.saved_only ? '1' : '',
    ].filter(Boolean).length +
    (Array.isArray(filters.tier) ? filters.tier.length : 0)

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
    if (debouncedFilters.q) {
      const q = debouncedFilters.q.toLowerCase()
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
          const matchedSkills = Array.isArray(rec.matched_skills) ? rec.matched_skills : []
          const partialSkills = Array.isArray(rec.partial_skills) ? rec.partial_skills : []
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
    if (debouncedFilters.location) {
      const locFilter = debouncedFilters.location.toLowerCase()
      const city = (job.location_city || '').toLowerCase()
      const state = (job.location_state || '').toLowerCase()
      if (!city.includes(locFilter) && !state.includes(locFilter)) {
        return false
      }
    }

    // Work type filter
    if (debouncedFilters.work_type) {
      if (job.work_type !== debouncedFilters.work_type) {
        return false
      }
    }
    if (debouncedFilters.workplace) {
      const target = debouncedFilters.workplace === 'onsite' ? 'on-site' : debouncedFilters.workplace
      if (job.work_type !== target) return false
    }
    if (Array.isArray(debouncedFilters.tier) && debouncedFilters.tier.length > 0) {
      if (!debouncedFilters.tier.includes(String(job.experience_tier || 'unknown'))) return false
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
    debouncedFilters.q,
    debouncedFilters.location,
    debouncedFilters.work_type,
    debouncedFilters.workplace,
    debouncedFilters.tier,
    filters.max_experience,
    filters.max_cgpa,
    filters.hide_applied,
    appliedJobIds,
  ])

  const compareRecs = useCallback((a, b) => {
    const jobA = a.job || a
    const jobB = b.job || b
    const scoreDiff = (b.match_score ?? b.score ?? 0) - (a.match_score ?? a.score ?? 0)

    if (filters.sort === 'recent') {
      const parseTimestamp = (value) => {
        if (!value) return 0
        const ms = new Date(value).getTime()
        return Number.isFinite(ms) ? ms : 0
      }
      const timeDiff = parseTimestamp(jobB.created_at) - parseTimestamp(jobA.created_at)
      return timeDiff !== 0 ? timeDiff : scoreDiff
    } else if (filters.sort === 'title') {
      const titleDiff = (jobA.title || '').localeCompare(jobB.title || '')
      return titleDiff !== 0 ? titleDiff : scoreDiff
    } else {
      // Relevance (score desc)
      return scoreDiff
    }
  }, [filters.sort])

  // Combined student list: merge recommended and more_matches before filtering
  // and sorting so Sort: Recent and Sort: A-Z order across the full loaded set
  // rather than restarting at the 20-item recommended boundary, then batch
  // client-side in groups of 21.
  const combinedSortedRecs = useMemo(() => {
    return [...rawRecommendations, ...moreMatches]
      .filter(matchesFilters)
      .toSorted(compareRecs)
  }, [rawRecommendations, moreMatches, matchesFilters, compareRecs])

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
    const mergeLiveStatus = (job) => {
      const liveStatus = applicationStatusByJobId.get(job.id)
      return liveStatus && liveStatus !== job.user_status
        ? { ...job, user_status: liveStatus }
        : job
    }
    if (isRecommendedMode) {
      return visibleRecs
        .map((rec) => rec.job)
        .filter((job) => Boolean(job) && !(dismissedJobIds.has(job.id) && !recommendationDetailsByJobId[job.id]))
        .map(mergeLiveStatus)
    }
    return jobs
      .filter((job) => {
        if (isPersonalizedMode) {
          const detail = recommendationDetailsByJobId[job.id]
          if (dismissedJobIds.has(job.id) && !detail) {
            return false
          }
          const saved = detail !== undefined ? Boolean(detail.is_saved) : Boolean(job.is_saved)
          if (filters.saved_only && !saved) {
            return false
          }
        }
        if (filters.hide_applied && appliedJobIds.has(job.id)) {
          return false
        }
        return true
      })
      .map((job) => {
        const detail = recommendationDetailsByJobId[job.id]
        const merged = detail?.job ? { ...detail.job, ...job } : job
        return mergeLiveStatus(merged)
      })
  }, [
    isRecommendedMode,
    isPersonalizedMode,
    visibleRecs,
    jobs,
    filters.hide_applied,
    filters.saved_only,
    appliedJobIds,
    dismissedJobIds,
    recommendationDetailsByJobId,
    applicationStatusByJobId,
  ])

  // "See more" is available while unshown client items remain, or while the
  // server still holds unfetched more_matches pages (offset paging in
  // useRecommendations stays intact; purpose=browse is preserved there).
  const showSeeMore = isRecommendedMode && (hasMoreBatched || canLoadMoreMatches)
  const studentExhausted = isRecommendedMode && !hasMoreBatched && !canLoadMoreMatches
  const isListExhausted = isRecommendedMode ? studentExhausted : !hasMore

  const jobsStatusMessage = useMemo(() => {
    if (fetchError || loading) return ''
    if (moreLoading) return 'Loading more jobs...'
    if (displayJobs.length === 0) {
      if (filters.saved_only) return 'No saved jobs yet.'
      if (activeFilterCount > 0) {
        const trimmedQuery = debouncedFilters.q.trim()
        return trimmedQuery
          ? `No matching jobs found for "${trimmedQuery}".`
          : 'No matching jobs found.'
      }
      return 'No open jobs available right now.'
    }
    const countText = `Showing ${displayJobs.length} ${displayJobs.length === 1 ? 'job' : 'jobs'}`
    return isListExhausted ? `${countText}. No more jobs to load.` : `${countText}.`
  }, [
    fetchError,
    loading,
    moreLoading,
    displayJobs.length,
    filters.saved_only,
    activeFilterCount,
    debouncedFilters.q,
    isListExhausted,
  ])

  // Retry re-issues whichever fetch owns the banner's error: the shared
  // applications read (students only), the public listings (`All Jobs` mode or
  // students in needsResume fallback) or the recommendation pipeline (students).
  // The applications read is only a failure surface for a student; retrying it
  // for a visitor would issue a student-only request with no credential.
  const retryFetch = () => {
    // A retried read clears its own error, which removes that part of the
    // banner; re-run whichever reads own the failure.
    if (isStudent && applicationsError) {
      refetchApplications()
    }
    if (isStudent && recsError) {
      fetchRecommendations()
    }
    if (isAllJobsMode && jobsError) {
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
    <div className={`relative ${isDashboardUser ? '' : 'landing-shell pt-24 pb-12'}`}>
      <div className="max-w-container-max mx-auto">

        {isSignedInNonStudent && (
          <section
            aria-label="Account notice"
            className="mb-6 flex flex-col gap-3 rounded-card border border-hairline bg-surface-raised px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-center gap-3">
              <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-pill bg-warning/10 text-warning-ink">
                <Info className="h-4 w-4" aria-hidden="true" />
              </span>
              <p className="text-caption text-ink">
                {currentUser?.role === 'employer'
                  ? 'You are browsing as an employer account. Job applications are limited to student accounts.'
                  : 'You are browsing in read-only mode. Job applications are limited to student accounts.'}
              </p>
            </div>
            {currentUser?.role === 'employer' && (
              <Link
                to="/no-portal"
                className="shrink-0 text-caption font-semibold text-primary-600 hover:underline dark:text-primary-400"
              >
                Account status
              </Link>
            )}
          </section>
        )}

        {/* Header Row */}
        <div className="flex flex-col md:flex-row md:items-end md:justify-between mb-6 gap-4">
          <div>
            <h1 className="app-page-title mb-xs">
              {isRecommendedMode
                ? 'Recommended Match Roles'
                : isPersonalizedMode
                  ? 'All Open Roles'
                  : isStudent && needsResume
                    ? 'Browse Open Roles'
                    : 'Browse Listings'}
            </h1>
            <p className="app-page-subtitle">
              {isRecommendedMode
                ? 'Personalized job matches ranked by your skills, experience, and preferences.'
                : isPersonalizedMode
                  ? 'Explore the full open job catalog with eligibility filters and match badges.'
                  : isStudent && needsResume
                    ? 'Showing all active listings. Upload your resume to unlock personalized match scores.'
                    : 'Discover opportunities that match your skills and career goals.'}
            </p>
            {isPersonalizedMode && (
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

          {isStudent && (
            <div className="flex items-center gap-2 shrink-0">
              <Link
                to="/dashboard/learning-paths"
                className="app-btn-secondary app-btn-sm inline-flex items-center gap-2"
              >
                <span>Learning Paths</span>
                <ArrowRight className="h-4 w-4 shrink-0" />
              </Link>
              {isPersonalizedMode && (
                cooldownActive ? (
                  <button
                    type="button"
                    onClick={() => runRecommendations(false)}
                    disabled={recalcLoading}
                    className="app-btn-secondary app-btn-sm disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span>{recalcLoading ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" /> : <Zap className="h-4 w-4 shrink-0" />}</span>
                    <span>Refresh Matches ({bypassCost} credits)</span>
                    <CooldownTimer
                      expiresAt={cooldownExpiresAt}
                      onCooldownEnd={handleCooldownEnd}
                      className="ml-1 rounded-pill border border-hairline bg-surface-sunken px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums text-ink-muted"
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
                    <span>Refresh Matches</span>
                  </button>
                )
              )}
            </div>
          )}
        </div>

        <FilterBar
          filters={filters}
          updateFilter={updateFilter}
          resetFilters={resetFilters}
          activeFilterCount={activeFilterCount}
          showApplicantFeatures={isPersonalizedMode}
          viewMode={viewMode}
          savedCount={savedCount}
          facets={jobsFacets}
          isStudent={isStudent}
          savedSearches={savedSearches}
          savedSearchesLimit={savedSearchesLimit}
          busySavedSearchIds={busySavedSearchIds}
          onOpenSaveSearch={handleOpenSaveSearch}
          onApplySavedSearch={handleApplySavedSearch}
          onToggleSavedSearchAlerts={handleToggleSavedSearchAlerts}
          onDeleteSavedSearch={handleDeleteSavedSearch}
          tabIdPrefix="jobs-recommendations"
          resultsPanelId="jobs-results-panel"
        />

        <LiveRegion message={jobsStatusMessage} debounceMs={DEBOUNCE_DELAYS.INPUT} />

        {isStudent && needsResume && (
          <section
            aria-label="Resume upload prompt"
            className="mb-6 flex flex-col gap-3 rounded-panel border border-primary-200/80 bg-primary-50/80 px-5 py-3.5 dark:border-primary-500/30 dark:bg-primary-500/10 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-center gap-3">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-pill bg-primary-100 text-primary-700 dark:bg-primary-500/20 dark:text-primary-300">
                <Upload className="h-4 w-4" aria-hidden="true" />
              </div>
              <p className="text-sm font-medium text-ink">
                Upload your resume to unlock match scores and one-click Easy Apply
              </p>
            </div>
            <button
              type="button"
              onClick={openUploadModal}
              className="app-btn-primary app-btn-sm shrink-0"
            >
              Upload Resume
            </button>
          </section>
        )}

        {fetchError && (
          <ErrorNotice className="mb-4" message={fetchError} onRetry={retryFetch} />
        )}

        <div
          id="jobs-results-panel"
          role={isRecommendedMode ? 'tabpanel' : undefined}
          aria-labelledby={
            isRecommendedMode
              ? filters.saved_only
                ? 'jobs-recommendations-saved-tab'
                : 'jobs-recommendations-all-tab'
              : undefined
          }
        >
        {isPersonalizedMode && filters.sort === 'relevance' && !loading && displayJobs.length > 0 && (
          <div
            data-testid="relevance-sort-status"
            className="mb-3 flex flex-wrap items-center justify-between gap-2 px-1"
          >
            <p className="text-caption text-ink-muted tabular-nums">
              Showing{' '}
              <span className="font-semibold text-ink">
                {isAllJobsMode && jobsTotal > 0 ? jobsTotal : displayJobs.length}
              </span>{' '}
              {(isAllJobsMode && jobsTotal > 0 ? jobsTotal : displayJobs.length) === 1 ? 'job' : 'jobs'}
              {' · '}
              Ranked by Match Score (unscored roles follow)
            </p>
            <button
              type="button"
              onClick={() => updateFilter('sort', 'recent')}
              className="text-caption font-semibold text-primary-600 hover:underline dark:text-primary-400 transition-colors"
            >
              Switch to Recent
            </button>
          </div>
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
              isSaved={Boolean(
                recommendationDetailsByJobId[job.id] !== undefined
                  ? recommendationDetailsByJobId[job.id]?.is_saved
                  : job.is_saved
              )}
              isTriageBusy={triageBusyIds.has(job.id)}
              canApply={canApply}
              showApplicantFeatures={isPersonalizedMode}
              jobsSearch={debouncedSearch}
              onApply={handleOpenApplyReview}
              onOpenDetails={handleOpenDetails}
              onToggleSave={handleToggleSave}
              onDismiss={handleDismissJob}
            />
          ))}
        </div>

        {loading && (
          <div role="status" className="mt-8 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            <span className="sr-only">Loading jobs...</span>
            {Array(3).fill(0).map((_, i) => (
              <div key={i} aria-hidden="true" className="h-72 bg-surface-sunken border border-hairline rounded-panel animate-pulse" />
            ))}
          </div>
        )}

        <div ref={observerTarget} className="mt-12 text-center">
          {isListExhausted && displayJobs.length > 0 && (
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
            icon={filters.saved_only ? Bookmark : Briefcase}
            title={
              filters.saved_only
                ? 'No Saved Jobs Yet'
                : activeFilterCount > 0
                  ? 'No matching jobs found'
                  : 'No open jobs available right now'
            }
            description={
              filters.saved_only
                ? 'Bookmark roles while browsing your matches to shortlist them here.'
                : activeFilterCount > 0
                  ? 'Try adjusting your filters or clearing them to broaden results.'
                  : 'Check back soon for new openings.'
            }
            titleAs="h2"
            className="surface-card mt-10 p-10 text-center"
            iconClassName="w-12 h-12 text-ink-subtle mx-auto mb-3"
            titleClassName="app-section-title"
            descriptionClassName="text-body text-ink-muted mt-2"
            action={activeFilterCount > 0 ? (
              <button
                type="button"
                onClick={resetFilters}
                className="app-btn-secondary app-btn-sm mt-5 inline-flex items-center gap-2"
              >
                <FilterX className="w-4 h-4" />
                {filters.saved_only ? 'View All Matches' : 'Clear All Filters'}
              </button>
            ) : null}
          />
        )}
        </div>
      </div>

      {selectedJob && (
        <Suspense fallback={null}>
          <Modal
            isOpen
            onClose={() => setSelectedJobDetails(null)}
            size="xl"
            title={selectedJob.title}
          footer={(
            <div className="flex flex-wrap items-center gap-3">
              {!canApply ? (
                <span className="inline-flex h-11 flex-1 min-w-[160px] cursor-default select-none items-center justify-center gap-2 rounded-card border border-hairline bg-surface-sunken px-4 text-sm font-medium text-ink-muted">
                  <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Student accounts only</span>
                </span>
              ) : selectedJob.source_type === 'external' ? (
                <button
                  type="button"
                  onClick={() => handleOpenApplyReview(selectedJob)}
                  disabled={selectedJob.is_active === false}
                  className="app-btn-primary inline-flex flex-1 min-w-[160px] items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <ExternalLink className="h-5 w-5 shrink-0" aria-hidden="true" />
                  <span>{selectedJob.is_active === false ? 'Listing closed' : 'Apply on Company Site'}</span>
                </button>
              ) : appliedJobIds.has(selectedJob.id) ? (
                <button
                  type="button"
                  disabled
                  className="h-11 flex-1 min-w-[160px] inline-flex items-center justify-center gap-2 px-4 border border-success/25 bg-success/10 text-success-ink font-bold rounded-card cursor-not-allowed text-center shadow-soft-xs"
                >
                  <CheckCircle className="h-5 w-5 shrink-0 text-success-ink" aria-hidden="true" />
                  <span>Applied</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => handleOpenApplyReview(selectedJob)}
                  disabled={applyingIds.has(selectedJob.id)}
                  aria-busy={applyingIds.has(selectedJob.id)}
                  className="app-btn-primary inline-flex flex-1 min-w-[160px] items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {applyingIds.has(selectedJob.id)
                    ? <Loader2 className="h-5 w-5 shrink-0 animate-spin" aria-hidden="true" />
                    : <Send className="h-5 w-5 shrink-0" aria-hidden="true" />}
                  <span>Apply Now</span>
                </button>
              )}
              {isPersonalizedMode && (
                <>
                  <button
                    type="button"
                    onClick={() => handleToggleSave(selectedJob.id)}
                    disabled={triageBusyIds.has(selectedJob.id)}
                    aria-pressed={Boolean(recommendationDetailsByJobId[selectedJob.id]?.is_saved)}
                    className={`app-btn-secondary inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50 ${
                      recommendationDetailsByJobId[selectedJob.id]?.is_saved
                        ? 'border-primary-500/40 bg-primary-50 text-primary-700 dark:bg-primary-500/10 dark:text-primary-300'
                        : ''
                    }`}
                  >
                    <Bookmark
                      className="h-4 w-4 shrink-0"
                      fill={recommendationDetailsByJobId[selectedJob.id]?.is_saved ? 'currentColor' : 'none'}
                      aria-hidden="true"
                    />
                    <span>{recommendationDetailsByJobId[selectedJob.id]?.is_saved ? 'Saved' : 'Save Job'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDismissJob(selectedJob.id)}
                    disabled={triageBusyIds.has(selectedJob.id)}
                    className="app-btn-secondary inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <X className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>Not Interested</span>
                  </button>
                </>
              )}
              <div className="flex items-center gap-2.5">
                <Link
                  to={`/job/${selectedJob.id}${location.search}`}
                  state={{ jobsSearch: location.search }}
                  onClick={() => setSelectedJobDetails(null)}
                  className="app-btn-secondary"
                >
                  Full job page
                </Link>
                <button
                  type="button"
                  onClick={() => setSelectedJobDetails(null)}
                  className="app-btn-secondary"
                >
                  Close
                </button>
              </div>
            </div>
          )}
        >
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <div className="inline-flex items-center gap-2 rounded-pill border border-primary-100 bg-primary-50 dark:border-primary-500/30 dark:bg-primary-500/10 px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.18em] text-primary-700 dark:text-primary-300">
              <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
              {selectedJob.source_type === 'external' ? 'External Job' : 'Job Details'}
            </div>
            <p className="text-caption font-semibold text-ink flex items-center gap-1.5">
              <Building2 className="w-4 h-4 text-primary-500" aria-hidden="true" />
              <span>{selectedJob.company || selectedEmployer?.company_name || 'Unknown'}</span>
            </p>
            {selectedEmployerWebsite && (
              <a
                href={selectedEmployerWebsite}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-caption font-medium text-primary-600 dark:text-primary-400 hover:underline"
              >
                <span>Company Website</span>
                <ExternalLink className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              </a>
            )}
          </div>

          <div className="space-y-6">
                {(() => {
                  const recommendation = recommendationDetailsByJobId[selectedJob.id] || null
                  const explanationText = recommendation?.explanation || recommendation?.explain
                  const matchFactors = Array.isArray(recommendation?.match_factors)
                    ? recommendation.match_factors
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
                    <div className="space-y-6">
                      <div className={`border rounded-panel p-4 space-y-3 ${recommendation?.is_fallback ? 'bg-warning/5 border-warning/25' : 'bg-surface-sunken border-hairline'}`}>
                        <div>
                          <p className="app-label text-primary-600 dark:text-primary-400">
                            Recommendation Insights
                          </p>
                          {/* eslint-disable-next-line no-restricted-syntax -- modal content h3 under Modal.jsx h2 */}
                          <h3 className="app-section-title mt-1">Why this job is recommended</h3>
                        </div>

                        {explanationLines.length > 0 ? (
                          <ul className="space-y-2">
                            {explanationLines.slice(0, 4).map((line) => (
                              <li key={line} className="flex items-start gap-2 text-sm text-ink-muted">
                                <CheckCircle className="w-4 h-4 text-success-ink mt-0.5 shrink-0" aria-hidden="true" />
                                <span>{line}</span>
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-sm text-ink-muted">
                            This role is aligned with your skills, location, and experience profile.
                          </p>
                        )}
                      </div>

                      {matchFactors.length > 0 && (
                        <div className="space-y-4">
                          {matchFactors.map((factor) => {
                            const pct = Math.max(0, Math.min(100, Number(factor.score) || 0))
                            const toneClass = pct >= 75
                              ? 'text-success-ink'
                              : pct >= 50
                                ? 'text-warning-ink'
                                : 'text-ink-muted'
                            const barClass = pct >= 75
                              ? 'bg-success'
                              : pct >= 50
                                ? 'bg-warning'
                                : 'bg-ink-subtle'

                            return (
                              <div key={factor.key || factor.label} className="space-y-1.5">
                                <div className="flex items-center justify-between text-sm">
                                  <span className="font-semibold text-ink">{factor.label}</span>
                                  <span className={`font-medium ${toneClass}`}>
                                    {pct}% · {factor.tier}
                                  </span>
                                </div>
                                <div
                                  role="progressbar"
                                  aria-label={factor.label}
                                  aria-valuenow={pct}
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                  className="w-full h-2 bg-surface-sunken rounded-pill overflow-hidden"
                                >
                                  <div
                                    className={`h-full rounded-pill transition-all duration-300 ${barClass}`}
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                                {factor.reason && (
                                  <p className="text-xs text-ink-muted">{factor.reason}</p>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}

                      {
                        // Render key skills: prefer explicit job.required_skills, fallback to recommendation matched/partial skills
                        (() => {
                          const explicit = Array.isArray(selectedJob.required_skills) && selectedJob.required_skills.length > 0
                          const matched = Array.isArray(recommendation?.matched_skills) ? recommendation.matched_skills : []
                          const partial = Array.isArray(recommendation?.partial_skills) ? recommendation.partial_skills : []
                          const fallbackSkills = [...new Set([...matched, ...partial])]
                          const skillsToRender = explicit ? selectedJob.required_skills.slice(0, 8) : fallbackSkills.slice(0, 8)

                          if (!skillsToRender || skillsToRender.length === 0) {
                            return (
                              <div className="rounded-card border border-warning/25 bg-warning/10 p-4">
                                <div className="flex items-start gap-3">
                                  <div className="flex-1 text-sm text-warning-ink">
                                    <div className="font-medium">No role-specific skills available</div>
                                    <div className="text-xs text-warning-ink/90 mt-1">We couldn't find explicit skills for this job. You can refresh your matches or update your profile to surface skill matches.</div>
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
                            <div className="pt-4 border-t border-hairline">
                              <h3 className="text-sm font-semibold text-ink">Key Skills</h3>
                              <div className="mt-3 flex flex-wrap gap-2">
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
                                      {isMatched && <Check className="w-3 h-3 mr-1 text-success-ink shrink-0" aria-hidden="true" />}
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
                  {(selectedJob.locations?.[0] || selectedJob.location_city) && (
                    <div className="rounded-card border border-hairline bg-surface-sunken p-4">
                      <div className="flex items-center gap-2 mb-2">
                        <MapPin className="w-5 h-5 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                        <span className="text-caption text-ink-muted">Location</span>
                      </div>
                      <p className="text-sm font-bold text-ink">
                        {selectedJob.locations?.length
                          ? selectedJob.locations.join(' · ')
                          : `${selectedJob.location_city}${selectedJob.location_state ? `, ${selectedJob.location_state}` : ''}`}
                      </p>
                    </div>
                  )}
                  {(selectedJob.work_type || selectedJob.workplace_type) && (
                    <div className="rounded-card border border-hairline bg-surface-sunken p-4">
                      <div className="flex items-center gap-2 mb-2">
                        <Clock className="w-5 h-5 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                        <span className="text-caption text-ink-muted">Work Type</span>
                      </div>
                      <p className="text-sm font-bold text-ink capitalize">{selectedJob.work_type || selectedJob.workplace_type}</p>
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

                {!recommendationDetailsByJobId[selectedJob.id] &&
                  Array.isArray(selectedJob.required_skills) &&
                  selectedJob.required_skills.length > 0 && (
                    <div>
                      <h3 className="text-sm font-semibold text-ink">Key Skills</h3>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {selectedJob.required_skills.slice(0, 8).map((skill, idx) => {
                          const skillName = typeof skill === 'string'
                            ? skill
                            : (skill?.name || skill?.skill || `Skill ${idx + 1}`)
                          return (
                            <span
                              key={skillName}
                              className="px-3 py-1 rounded-pill text-xs font-medium border border-hairline bg-surface-sunken text-ink-muted inline-flex items-center"
                            >
                              {skillName}
                            </span>
                          )
                        })}
                      </div>
                    </div>
                  )}

                {(selectedJob.description || selectedJob.description_html) && (
                  <div className="surface-card p-5">
                    {/* eslint-disable-next-line no-restricted-syntax -- modal content h3 under Modal.jsx h2 */}
                    <h3 className="app-section-title mb-3">About This Role</h3>
                    <div className="text-body text-ink-muted leading-relaxed">
                      {selectedJob.source_type === 'external' && selectedJob.description_html ? (
                        <SanitizedJobHtml html={selectedJob.description_html} baseHeadingLevel={4} />
                      ) : (
                        <JobDescription baseHeadingLevel={4}>{selectedJob.description}</JobDescription>
                      )}
                    </div>
                  </div>
                )}

                <div className="surface-card p-5">
                  {/* eslint-disable-next-line no-restricted-syntax -- modal content h3 under Modal.jsx h2 */}
                  <h3 className="app-section-title mb-3">Next Steps</h3>
                  <div className={`grid grid-cols-1 ${isStudent ? 'sm:grid-cols-2' : ''} gap-3`}>
                    {isStudent && (
                      <Link
                        to={`/dashboard/interview?job=${selectedJob.id}`}
                        onClick={() => setSelectedJobDetails(null)}
                        className="app-btn-secondary inline-flex items-center justify-center gap-2"
                      >
                        <Mic className="w-4 h-4 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                        <span>Practice interview for this role</span>
                      </Link>
                    )}
                    <Link
                      to={`/job/${selectedJob.id}${location.search}`}
                      state={{ jobsSearch: location.search }}
                      onClick={() => setSelectedJobDetails(null)}
                      className="app-btn-secondary inline-flex items-center justify-center gap-2"
                    >
                      <ExternalLink className="w-4 h-4 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                      <span>View full job page</span>
                    </Link>
                  </div>
                </div>
          </div>
          </Modal>
        </Suspense>
      )}

      {showUploadModal && (
        <Suspense fallback={null}>
          <ResumeUploadModal
            isOpen={showUploadModal}
            onClose={closeUploadModal}
            hasProfile={!needsResume}
            refreshResume={refreshResume}
            refreshRecommendations={refreshRecommendations}
            onLibraryUpdated={refreshResumes}
            onUploadComplete={handleUploadComplete}
            fileInputId="jobs-resume-file"
            noValidate={true}
          />
        </Suspense>
      )}

      {showBypassModal && (
        <Suspense fallback={null}>
          <BypassModal
            open={showBypassModal}
            onClose={() => {
              setBypassError('')
              setBypassCreditError(null)
              setShowBypassModal(false)
            }}
            cooldownExpiresAt={cooldownExpiresAt}
            onCooldownEnd={handleCooldownEnd}
            creditsBalance={creditsBalance}
            bypassCost={bypassCost}
            recalcLoading={recalcLoading}
            onConfirmBypass={() => runRecommendations(true)}
            error={bypassError}
            creditError={bypassCreditError}
          />
        </Suspense>
      )}

      {applyReviewJob && (
        <Suspense fallback={null}>
          <ApplyReviewModal
            isOpen={Boolean(applyReviewJob)}
            job={applyReviewJob}
            resumes={resumes}
            selectedUploadId={selectedUploadId}
            onUploadIdChange={setSelectedUploadId}
            onResumeGenerated={addResume}
            isSubmitting={Boolean(applyReviewJob && applyingIds.has(applyReviewJob.id))}
            submitError={applyError}
            onClose={() => {
              setApplyReviewJob(null)
              setApplyError('')
            }}
            onSubmit={(coverLetter) => {
              if (applyReviewJob) {
                handleApply(applyReviewJob.id, coverLetter, selectedUploadId || null)
              }
            }}
          />
        </Suspense>
      )}

      {showSaveSearchModal && (
        <Suspense fallback={null}>
          <Modal
            isOpen={showSaveSearchModal}
            onClose={handleCloseSaveSearch}
            title="Save job search"
            error={saveSearchError}
            size="sm"
          >
        <form onSubmit={handleSaveSearchSubmit} className="space-y-4">
          <FormField
            id="save-search-name"
            label="Search name"
            type="text"
            maxLength={100}
            required
            placeholder="e.g. Remote React roles"
            value={saveSearchName}
            onChange={(e) => {
              setSaveSearchName(e.target.value)
              if (saveSearchError) setSaveSearchError('')
            }}
            className="app-input w-full"
          />

          <div className="rounded-card border border-hairline bg-surface-sunken p-3.5 text-caption text-ink-muted space-y-2">
            <p className="font-semibold text-ink">Filters included</p>
            {parsedSaveSearchSkills.length > 0 ? (
              <div className="flex items-start justify-between gap-2">
                <span className="shrink-0">Skills (all required):</span>
                <div
                  className="flex flex-wrap justify-end gap-1.5"
                  data-testid="save-search-skill-tags"
                >
                  {parsedSaveSearchSkills.map((skill) => (
                    <span
                      key={skill.toLowerCase()}
                      className="rounded-pill border border-hairline bg-surface-raised px-2.5 py-0.5 text-xs font-medium text-ink"
                    >
                      {skill}
                    </span>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <span>Keyword:</span>
                <span className="text-right font-medium text-ink">{filters.q.trim() || 'Any'}</span>
              </div>
            )}
            <div className="flex items-center justify-between gap-2">
              <span>Location:</span>
              <span className="text-right font-medium text-ink">{filters.location.trim() || 'Any'}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>Work type:</span>
              <span className="text-right font-medium text-ink">{effectiveSaveWorkType || 'All'}</span>
            </div>
            {selectedSaveTiers.length > 0 ? (
              <div className="flex items-start justify-between gap-2">
                <span className="shrink-0">Experience:</span>
                <div
                  className="flex flex-wrap justify-end gap-1.5"
                  data-testid="save-search-tier-tags"
                >
                  {selectedSaveTiers.map((tier) => (
                    <span
                      key={tier}
                      className="rounded-pill border border-primary-500/40 bg-primary-50 px-2.5 py-0.5 text-xs font-medium text-primary-700 dark:bg-primary-500/10 dark:text-primary-300"
                    >
                      {TIER_LABELS[tier] || tier}
                    </span>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-between gap-2">
                <span>Experience:</span>
                <span className="text-right font-medium text-ink">Any</span>
              </div>
            )}
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0">Company:</span>
              <span
                className="min-w-0 truncate text-right font-medium text-ink"
                data-testid="save-search-company"
              >
                {selectedSaveCompanyName || 'All'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span>Sort:</span>
              <span className="text-right font-medium text-ink">{filters.sort || 'recent'}</span>
            </div>
          </div>

          <label className="flex items-start gap-2.5 text-caption text-ink cursor-pointer">
            <input
              type="checkbox"
              checked={saveSearchAlerts}
              onChange={(e) => setSaveSearchAlerts(e.target.checked)}
              className="mt-0.5 rounded border-hairline text-primary-600 focus:ring-primary-500"
            />
            <span>
              Notify me in the bell when new matching jobs are approved
            </span>
          </label>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={handleCloseSaveSearch}
              disabled={savingSearch}
              className="app-btn-secondary app-btn-sm"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingSearch || !saveSearchName.trim()}
              className="app-btn-primary app-btn-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {savingSearch ? 'Saving...' : 'Save search'}
            </button>
          </div>
          </form>
          </Modal>
        </Suspense>
      )}

      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
