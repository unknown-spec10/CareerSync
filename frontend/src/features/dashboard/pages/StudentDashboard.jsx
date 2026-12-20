import { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import {
  Briefcase, Clock, CheckCircle, Upload, MapPin, FileText,
  Play, ArrowRight, Mic, ChevronRight, AlertTriangle, RefreshCw
} from 'lucide-react'

import api from '../../../shared/api/api'
import secureStorage from '../../../shared/utils/secureStorage'
import { getApiError } from '../../../shared/utils/apiError'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import { SkeletonStats } from '../../../shared/components/SkeletonLoader'
import ResumeUploadModal from '../../../shared/components/ResumeUploadModal'
import StatusBadge from '../../../shared/components/StatusBadge'
import Heading from '../../../shared/components/Heading'
import { useCachedQuery, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import { isInProgressStatus } from '../../../shared/utils/applicationStatus'
import { hasAnyJobPreferences } from '../../profile/utils/profileDraft'
import {
  loadApplications,
  loadDashboardRecommendations,
  loadLiveInterviewHistory,
  loadResumeScorecard,
  loadStudentApplicant,
  loadStudentProfile,
} from '../../../shared/api/queries'

const readStoredApplicantId = () => {
  const stored = secureStorage.getItem('db_applicant_id')
  return stored != null && stored !== '' ? String(stored) : null
}

export default function StudentDashboard() {
  const navigate = useNavigate()
  const toast = useToast()

  // Seed profileId from secureStorage so recommendations fire in Wave 1 on cold
  // load when available, and fall back to the resolved applicant id otherwise.
  const [profileId, setProfileId] = useState(readStoredApplicantId)
  const profileIdRef = useRef(profileId)
  profileIdRef.current = profileId

  // All six dashboard reads share the app's TTL cache and start in parallel on
  // cold load. Return navigation within TTL renders immediately with 0 GETs.
  const applicantQuery = useCachedQuery(CACHE_KEYS.studentApplicant, loadStudentApplicant)
  const profileQuery = useCachedQuery(CACHE_KEYS.studentProfile, loadStudentProfile)
  // The application list is shared with the layout bell, the job board's
  // Applied badges and the applications page — not a dashboard copy.
  const applicationsQuery = useCachedQuery(CACHE_KEYS.applications, loadApplications)
  const scorecardQuery = useCachedQuery(CACHE_KEYS.resumeScorecard, loadResumeScorecard)
  // Live interview history resolves the student from the JWT server-side, so it
  // starts immediately in Wave 1 without waiting for /api/student/applicant.
  const interviewHistoryQuery = useCachedQuery(
    CACHE_KEYS.liveInterviewHistory,
    loadLiveInterviewHistory
  )
  const fetchRecommendations = useCallback(
    () => loadDashboardRecommendations(profileIdRef.current),
    []
  )
  const recommendationsQuery = useCachedQuery(
    CACHE_KEYS.dashboardRecommendations,
    fetchRecommendations,
    { enabled: Boolean(profileId) }
  )

  const resolvedApplicantId =
    applicantQuery.data?.id != null ? String(applicantQuery.data.id) : null

  useEffect(() => {
    if (!resolvedApplicantId) return
    if (secureStorage.getItem('db_applicant_id') !== resolvedApplicantId) {
      secureStorage.setItem('db_applicant_id', resolvedApplicantId)
    }
    if (resolvedApplicantId !== profileIdRef.current) {
      const hadPreviousId = profileIdRef.current != null
      profileIdRef.current = resolvedApplicantId
      setProfileId(resolvedApplicantId)
      if (hadPreviousId) {
        invalidate(CACHE_KEYS.dashboardRecommendations)
      }
    }
  }, [resolvedApplicantId])

  // Upload State
  const [showUploadForm, setShowUploadForm] = useState(false)
  const [refreshingRecommendations, setRefreshingRecommendations] = useState(false)
  const [importingLinkedIn, setImportingLinkedIn] = useState(false)
  const linkedInInputRef = useRef(null)

  const { refetch: refetchApplicant } = applicantQuery
  const { refetch: refetchProfile } = profileQuery
  const { refetch: refetchApplications } = applicationsQuery
  const { refetch: refetchScorecard } = scorecardQuery
  const { refetch: refetchInterviewHistory } = interviewHistoryQuery
  const { refetch: refetchRecommendations } = recommendationsQuery

  const refreshDashboard = useCallback(async () => {
    invalidate(CACHE_KEYS.studentApplicant)
    invalidate(CACHE_KEYS.studentProfile)
    invalidate(CACHE_KEYS.applications)
    invalidate(CACHE_KEYS.resumeScorecard)
    invalidate(CACHE_KEYS.liveInterviewHistory)
    invalidate(CACHE_KEYS.dashboardRecommendations)

    const refetches = [
      refetchApplicant(),
      refetchProfile(),
      refetchApplications(),
      refetchScorecard(),
      refetchInterviewHistory(),
    ]
    if (profileIdRef.current) {
      refetches.push(refetchRecommendations())
    }

    const [freshApplicant] = await Promise.all(refetches)
    const freshId = freshApplicant?.id != null ? String(freshApplicant.id) : null
    if (freshId && freshId !== profileIdRef.current) {
      profileIdRef.current = freshId
      secureStorage.setItem('db_applicant_id', freshId)
      setProfileId(freshId)
      invalidate(CACHE_KEYS.dashboardRecommendations)
      await refetchRecommendations()
    }
  }, [
    refetchApplicant,
    refetchProfile,
    refetchApplications,
    refetchScorecard,
    refetchInterviewHistory,
    refetchRecommendations,
  ])

  const refreshResume = useCallback(() => loadStudentProfile(), [])
  const refreshRecommendations = useCallback(() => refreshDashboard(), [refreshDashboard])

  const openUploadForm = useCallback(() => {
    setShowUploadForm(true)
  }, [])

  const closeUploadForm = useCallback(() => {
    setShowUploadForm(false)
  }, [])

  const handleUploadComplete = useCallback(
    ({ libraryOnly }) => {
      if (libraryOnly) {
        toast.success(
          'Resume added to your library. Your master profile was not modified.',
          6000,
          {
            label: 'View in Library',
            onClick: () => navigate('/student/profile#resume'),
          }
        )
        return
      }
      toast.success('Resume uploaded and your master profile has been updated.')
    },
    [toast, navigate]
  )

  const handleRefreshRecommendations = async () => {
    setRefreshingRecommendations(true)
    try {
      await refreshDashboard()
    } finally {
      setRefreshingRecommendations(false)
    }
  }

  // Render SkeletonStats only on cold load before the initial queries settle.
  // Warm return visits, background revalidations, manual refreshes, and retries
  // keep rendered cards visible instead of flashing a full-page skeleton.
  const anyEnabledLoading =
    applicantQuery.loading ||
    profileQuery.loading ||
    applicationsQuery.loading ||
    scorecardQuery.loading ||
    interviewHistoryQuery.loading ||
    (Boolean(profileId) && recommendationsQuery.loading)

  const hasSettledRef = useRef(!anyEnabledLoading)
  if (!anyEnabledLoading) {
    hasSettledRef.current = true
  }
  const loading = !hasSettledRef.current && anyEnabledLoading

  const applicantData = applicantQuery.data ?? null
  // True only when GET /api/student/applicant *succeeded* (including 404 -> null).
  // A failed read leaves `applicantQuery.error` set, so the onboarding prompt
  // never renders for a failure.
  const applicantLoaded = applicantQuery.data !== undefined && !applicantQuery.error
  const studentProfile = profileQuery.data ?? null
  const jobApplications = (applicationsQuery.data ?? []).filter((app) => !isInProgressStatus(app.status))
  const scorecard = scorecardQuery.data ?? null
  const recommendations = recommendationsQuery.data?.recommended ?? []
  const moreTotal = recommendationsQuery.data?.moreTotal ?? 0
  // `null` means the read failed or never ran, which is not the same as "no interviews yet".
  const interviewSessions = interviewHistoryQuery.data ?? null

  const failures = []
  if (applicantQuery.error) failures.push('your profile')
  if (profileQuery.error) failures.push('your resume details')
  if (applicationsQuery.error) failures.push('your applications')
  if (scorecardQuery.error) failures.push('your ATS scorecard')
  if (profileId && applicantQuery.data !== null && recommendationsQuery.error) {
    failures.push('your recommendations')
  }
  if (interviewHistoryQuery.error) failures.push('your interview history')

  const loadError =
    failures.length > 0
      ? `Some dashboard data could not be loaded: ${failures.join(', ')}. Refresh to try again.`
      : ''

  const handleLinkedInImport = async (event) => {
    const file = event.target?.files?.[0]
    if (event.target) event.target.value = ''
    if (!file || importingLinkedIn) return
    setImportingLinkedIn(true)
    try {
      const formData = new FormData()
      formData.append('file', file)
      formData.append('generate_pdf', 'true')
      formData.append('template', 'classic')
      const response = await api.post('/api/student/resumes/import-linkedin', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      })
      const generated = response?.data?.generated_resume
      invalidate(CACHE_KEYS.studentResumes)
      toast.success(
        generated
          ? 'LinkedIn profile imported and primary PDF resume created!'
          : 'LinkedIn profile imported.'
      )
      await refreshDashboard()
    } catch (err) {
      toast.error(getApiError(err, 'Could not import LinkedIn PDF.'))
    } finally {
      setImportingLinkedIn(false)
    }
  }

  if (loading) {
    return (
      <div className="min-h-[40vh] pt-8 px-4">
        <SkeletonStats />
      </div>
    )
  }

  // A successful response with no body means "no profile yet"; a failed read
  // means we do not know, so the onboarding prompt stays hidden.
  const hasProfile = !!applicantData && Object.keys(applicantData).length > 0
  const totalRecommendations = recommendations.length + moreTotal
  const greetingName = (
    studentProfile?.personal_info?.name ||
    applicantData?.display_name ||
    studentProfile?.display_name ||
    ''
  ).split(' ')[0]

  // Real ATS scorecard. `null` means "no scorecard yet": render an em dash, not
  // a plausible-looking default, and never describe the resume in prose we did
  // not compute.
  const scoreTotal = typeof scorecard?.total === 'number' ? Math.round(scorecard.total) : null
  const formattedScore = scoreTotal ?? 0
  const matchColor =
    scoreTotal == null ? 'text-ink-subtle' : scoreTotal >= 80 ? 'text-success-ink' : scoreTotal >= 50 ? 'text-warning-ink' : 'text-error-ink'
  const weakestSection = (() => {
    const breakdown = scorecard?.breakdown
    if (!breakdown || typeof breakdown !== 'object') return null
    const entries = Object.entries(breakdown).filter(([, value]) => typeof value === 'number')
    if (entries.length === 0) return null
    const [key, value] = entries.reduce((lowest, entry) => (entry[1] < lowest[1] ? entry : lowest))
    return { label: key.replace(/_/g, ' '), score: Math.round(value) }
  })()
  const actionableSuggestionCount = Array.isArray(scorecard?.suggestions)
    ? scorecard.suggestions.filter((sugg) => {
        const text = typeof sugg === 'string' ? sugg.trim().toLowerCase() : ''
        return text.length > 0 && !text.includes('excellent') && !text.includes('great job')
      }).length
    : 0

  // Readiness is derived from the same history read the page already makes —
  // never invented. History is newest first, so the first scored row is the
  // latest debrief. `ready` is the live engine's completed status; the retired
  // written-flow `completed` no longer exists in this endpoint's rows.
  const completedInterviewsCount = (interviewSessions ?? []).filter(
    (s) => s.status?.toLowerCase() === 'ready'
  ).length
  const latestScored = (interviewSessions ?? []).find((s) => s.overall_score != null) ?? null

  const hasJobPreferences = hasAnyJobPreferences(studentProfile?.job_preferences)

  // First-run checklist. Every `done` flag is a signal this page already
  // loads — nothing is inferred from the absence of a failed read.
  const onboardingSteps = [
    {
      key: 'resume',
      label: 'Upload your resume',
      hint: 'Upload a file, import a LinkedIn PDF, or start from a role template to generate an ATS-ready PDF.',
      done: hasProfile || scoreTotal !== null,
      onClick: () => openUploadForm(),
      actionLabel: 'Upload',
      secondaryTo: '/student/profile?setup=manual',
      secondaryLabel: 'Build Manually',
      templateTo: '/student/profile?setup=manual&template=software_engineer',
      templateLabel: 'Use Starter Template',
      onImportLinkedIn: () => linkedInInputRef.current?.click(),
    },
    {
      key: 'preferences',
      label: 'Set your job preferences',
      hint: 'Choose target roles, locations, work types, and experience tiers to personalize your matches.',
      done: hasJobPreferences,
      to: '/student/profile#job-preferences',
      actionLabel: 'Set preferences',
    },
    {
      key: 'matches',
      label: 'Review your recommended roles',
      hint: 'See which roles fit your skills and location.',
      done: totalRecommendations > 0,
      to: '/jobs',
      actionLabel: 'View',
    },
    {
      key: 'mock',
      label: 'Run your first mock interview',
      hint: 'Get a debrief, a rubric score and a learning path.',
      done: completedInterviewsCount > 0,
      to: '/dashboard/interview',
      actionLabel: 'Start',
    },
  ]

  const renderRecommendationCard = (rec, index) => {
    // Never invent a match percentage: a missing score renders as "—".
    const rawMatchScore = rec.match_score ?? rec.score
    const matchScore = typeof rawMatchScore === 'number' ? Math.round(rawMatchScore) : null
    const scoreColor = matchScore == null
      ? 'text-ink-subtle'
      : matchScore >= 90 ? 'text-success-ink' : matchScore >= 75 ? 'text-primary' : 'text-warning-ink'

    return (
      <Link
        key={rec.id || index}
        to={`/job/${rec.job_id || rec.job?.id}`}
        className="surface-card surface-card-interactive p-md group flex flex-col sm:flex-row justify-between sm:items-center gap-md"
      >
        <div className="flex gap-md items-start">
          <div className="w-12 h-12 bg-surface-sunken rounded-card flex items-center justify-center shrink-0">
            <Briefcase className="w-6 h-6 text-secondary" />
          </div>
          <div>
            <Heading level={3} variant="card" className="group-hover:text-primary-700 dark:group-hover:text-primary-300 transition-colors">
              {rec.job_title || rec.job?.title || 'Untitled role'}
            </Heading>
            <div className="flex items-center gap-sm text-ink-muted font-body text-caption mt-1">
              <span className="font-semibold">{rec.company || rec.job?.company || 'Company not listed'}</span>
              {(rec.location || rec.job?.location) && (
                <>
                  <span aria-hidden="true">•</span>
                  <span className="flex items-center gap-0.5">
                    <MapPin className="w-3.5 h-3.5 text-ink-subtle" aria-hidden="true" />
                    {rec.location || rec.job?.location}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between sm:justify-end gap-lg sm:w-auto w-full border-t sm:border-t-0 border-hairline pt-sm sm:pt-0 mt-sm sm:mt-0">
          <div className="flex flex-col items-end">
            <span className={`font-display text-title ${scoreColor} font-bold`}>
              {matchScore == null ? '—' : `${matchScore}%`}
            </span>
            <span className={`text-overline uppercase ${scoreColor}`}>Match</span>
          </div>
          <span
            aria-hidden="true"
            className="w-8 h-8 rounded-pill border border-hairline bg-surface-raised flex items-center justify-center text-primary-600 dark:text-primary-400 group-hover:bg-primary-600 group-hover:text-white group-hover:border-primary-600 transition-colors"
          >
            <ArrowRight className="w-4 h-4" aria-hidden="true" />
          </span>
        </div>
      </Link>
    )
  }

  return (
    <div className="relative">
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />

      {/* Welcome Header */}
      <div className="mb-xl flex flex-col md:flex-row md:items-end justify-between gap-md relative z-10">
        <div>
          <p className="eyebrow mb-2">Student Dashboard</p>
          <h1 className="app-page-title">
            Welcome back, {greetingName || 'Scholar'}!
          </h1>
          <p className="app-page-subtitle">
            {hasProfile
              ? `You have ${jobApplications.length} application${jobApplications.length === 1 ? '' : 's'} tracked and ${totalRecommendations} recommendation${totalRecommendations === 1 ? '' : 's'}.`
              : applicantLoaded
                ? "Upload your resume to receive AI-guided matching and interview prep."
                : 'Your profile could not be loaded right now. Retry below.'}
          </p>
        </div>
        {hasProfile && (
          <div>
            <button
              type="button"
              onClick={openUploadForm}
              className="app-btn-primary app-btn-sm inline-flex items-center justify-center gap-2 whitespace-nowrap"
            >
              <Upload className="h-4 w-4 shrink-0" />
              <span>Upload New Resume</span>
            </button>
          </div>
        )}
      </div>

      {/* Reads that failed: say so instead of rendering an empty-looking account */}
      {loadError && (
        <div
          role="alert"
          className="mb-lg flex flex-col gap-3 rounded-card border border-error/25 bg-error/10 p-4 text-caption text-error-ink sm:flex-row sm:items-center sm:justify-between"
        >
          <span className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{loadError}</span>
          </span>
          <button type="button" onClick={refreshDashboard} className="app-btn-secondary app-btn-sm shrink-0">
            Retry
          </button>
        </div>
      )}

      {/* First-run checklist: single onboarding surface while something is still missing. */}
      {!loading && applicantLoaded && onboardingSteps.some((step) => !step.done) && (
        <section aria-labelledby="onboarding-heading" className="surface-card mb-xl p-lg">
          <div className="mb-md flex items-start justify-between gap-4">
            <div>
              <h2 id="onboarding-heading" className="app-section-title">Get set up</h2>
              <p className="mt-1 text-caption text-ink-muted">
                Four steps, then this dashboard is built from your own data.
              </p>
            </div>
            <span className="text-caption font-medium text-ink-muted shrink-0">
              {onboardingSteps.filter((step) => step.done).length} of {onboardingSteps.length} completed
            </span>
          </div>
          <ul className="flex flex-col divide-y divide-hairline">
            {onboardingSteps.map((step, index) => (
              <li key={step.key} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                <div className="flex min-w-0 items-center gap-3">
                  <span
                    className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-pill text-caption font-semibold ${
                      step.done
                        ? 'bg-success/10 text-success-ink'
                        : 'border border-hairline bg-surface-sunken text-ink-subtle'
                    }`}
                    aria-hidden="true"
                  >
                    {step.done ? <CheckCircle className="h-4 w-4" /> : index + 1}
                  </span>
                  <div className="min-w-0">
                    <p className={`text-caption font-semibold ${step.done ? 'text-ink-muted line-through' : 'text-ink'}`}>
                      {step.label}
                    </p>
                    {!step.done && <p className="text-[11px] text-ink-subtle">{step.hint}</p>}
                  </div>
                </div>
                {!step.done && (
                  <div className="flex flex-wrap items-center justify-end gap-2 shrink-0">
                    {step.onImportLinkedIn && (
                      <>
                        <input
                          ref={linkedInInputRef}
                          type="file"
                          accept=".pdf"
                          onChange={handleLinkedInImport}
                          className="sr-only"
                          aria-label="Import LinkedIn PDF"
                        />
                        <button
                          type="button"
                          onClick={step.onImportLinkedIn}
                          disabled={importingLinkedIn}
                          className="app-btn-secondary app-btn-sm inline-flex items-center gap-1 shrink-0 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{importingLinkedIn ? 'Importing…' : 'Import LinkedIn PDF'}</span>
                        </button>
                      </>
                    )}
                    {step.templateTo && (
                      <Link to={step.templateTo} className="app-btn-secondary app-btn-sm shrink-0">
                        {step.templateLabel}
                      </Link>
                    )}
                    {step.secondaryTo && (
                      <Link to={step.secondaryTo} className="app-btn-secondary app-btn-sm shrink-0">
                        {step.secondaryLabel}
                      </Link>
                    )}
                    {step.to ? (
                      <Link to={step.to} className="app-btn-secondary app-btn-sm shrink-0">
                        {step.actionLabel}
                      </Link>
                    ) : (
                      <button
                        type="button"
                        onClick={step.onClick}
                        className={`${step.key === 'resume' ? 'app-btn-primary' : 'app-btn-secondary'} app-btn-sm shrink-0`}
                      >
                        {step.actionLabel}
                      </button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Bento Grid Layout: rendered once the student has a profile. */}
      {hasProfile && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-lg mb-xl items-start">
          
          {/* Main Pane (8/12 width) */}
          <div className="lg:col-span-8 flex flex-col gap-lg">
            
            {/* Resume Health Score Card */}
            <div className="surface-card p-lg relative overflow-hidden group">
              <div className="flex flex-col md:flex-row items-center gap-lg relative z-10">
                {/* Circular Score Indicator */}
                <div className="w-36 h-36 shrink-0 relative flex items-center justify-center">
                  <svg className={`w-full h-full transform -rotate-90 ${matchColor}`} viewBox="0 0 36 36">
                    <path 
                      className="text-surface-sunken" 
                      strokeWidth="3" 
                      stroke="currentColor" 
                      fill="none" 
                      d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831" 
                    />
                    <path 
                      strokeDasharray={`${formattedScore}, 100`} 
                      strokeWidth="3.5" 
                      strokeLinecap="round" 
                      stroke="currentColor" 
                      fill="none" 
                      d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831" 
                    />
                  </svg>
                  <div className="absolute flex flex-col items-center justify-center">
                    <span className="font-display text-display-lg font-bold text-ink">
                      {scoreTotal == null ? '—' : scoreTotal}
                    </span>
                    <span className="text-overline text-ink-subtle">ATS score</span>
                  </div>
                </div>

                {/* Content */}
                <div className="flex-1 text-center md:text-left">
                  {scoreTotal == null ? (
                    <div className="inline-flex items-center gap-1.5 bg-surface-sunken text-ink-muted px-2.5 py-0.5 rounded-pill font-body text-caption font-semibold mb-sm">
                      <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                      No ATS scorecard yet
                    </div>
                  ) : (
                    <div className="inline-flex items-center gap-1.5 bg-success/10 text-success-ink px-2.5 py-0.5 rounded-pill font-body text-caption font-semibold mb-sm">
                      <CheckCircle className="w-3.5 h-3.5" aria-hidden="true" />
                      ATS scorecard ready
                    </div>
                  )}
                  <h2 className="app-section-title mb-sm">Resume Suitability</h2>
                  <p className={`text-body text-ink-muted leading-relaxed ${scoreTotal != null && actionableSuggestionCount > 0 ? 'mb-1.5' : 'mb-md'}`}>
                    {scoreTotal == null
                      ? 'Upload a resume to run the rule-based ATS check. This card fills in as soon as a scorecard exists.'
                      : `Your latest resume scores ${scoreTotal}/100 on the rule-based ATS check.${
                          weakestSection
                            ? ` Weakest section: ${weakestSection.label} (${weakestSection.score}/100).`
                            : ''
                        }`}
                  </p>
                  {scoreTotal != null && actionableSuggestionCount > 0 && (
                    <p className="text-caption text-ink-subtle mb-md">
                      {actionableSuggestionCount === 1
                        ? '1 actionable item is ready in your ATS checklist.'
                        : `${actionableSuggestionCount} actionable items are ready in your ATS checklist.`}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-sm justify-center md:justify-start">
                    {scoreTotal == null ? (
                      <>
                        <button
                          type="button"
                          onClick={openUploadForm}
                          className="app-btn-primary app-btn-sm inline-flex items-center justify-center gap-1.5"
                        >
                          <Upload className="w-4 h-4 shrink-0" aria-hidden="true" />
                          <span>Upload Resume</span>
                        </button>
                        <Link
                          to="/student/profile?setup=manual"
                          className="app-btn-secondary app-btn-sm"
                        >
                          Build Profile Manually
                        </Link>
                      </>
                    ) : (
                      <>
                        <Link
                          to="/student/profile#resume"
                          state={{ from: '/student/dashboard' }}
                          className="app-btn-secondary app-btn-sm"
                        >
                          Review Scorecard
                        </Link>
                        <button
                          type="button"
                          onClick={openUploadForm}
                          className="inline-flex h-9 items-center justify-center gap-1.5 rounded-card bg-surface-sunken px-3 font-body text-xs font-semibold text-ink transition-colors hover:text-primary-600 dark:hover:text-primary-400"
                        >
                          <Upload className="w-4 h-4 shrink-0" aria-hidden="true" />
                          <span>Upload Updated Resume</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Top Recommendations */}
            <div>
              <div className="flex justify-between items-center mb-md">
                <Heading level={2} variant="section">Recommended Match Roles</Heading>
                <Link to="/jobs" className="font-body text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline flex items-center gap-0.5">
                  View All <ChevronRight className="w-4 h-4" />
                </Link>
              </div>

              {recommendations.length === 0 ? (
                <div className="surface-card p-lg flex flex-col items-center justify-center text-center gap-md">
                  <div className="w-12 h-12 rounded-pill bg-surface-sunken border border-hairline flex items-center justify-center text-ink-muted">
                    <Briefcase className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <p className="text-body text-ink-muted max-w-md">
                    No match recommendations generated yet. Refresh matches or upload an updated resume.
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-3">
                    <button
                      type="button"
                      onClick={handleRefreshRecommendations}
                      disabled={refreshingRecommendations}
                      aria-busy={refreshingRecommendations}
                      className="app-btn-secondary app-btn-sm inline-flex items-center justify-center gap-2"
                    >
                      <RefreshCw
                        className={`h-4 w-4 shrink-0 ${refreshingRecommendations ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      <span>{refreshingRecommendations ? 'Refreshing…' : 'Refresh Recommendations'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={openUploadForm}
                      className="app-btn-primary app-btn-sm inline-flex items-center justify-center gap-2"
                    >
                      <Upload className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>Upload Resume</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col gap-sm">
                  {recommendations.slice(0, 5).map(renderRecommendationCard)}
                </div>
              )}
            </div>

          </div>

          {/* Right Sidebar Pane (4/12 width) — sticky on lg+ so it stays
              visible while the main pane scrolls. `lg:` prefix disables it
              below the lg breakpoint where the layout collapses to one column.
              `self-start` keeps the grid item from stretching (required for
              sticky to engage) and `lg:top-6` offsets it below the header. */}
          <div className="lg:col-span-4 flex flex-col gap-lg lg:sticky lg:top-6 self-start">
            
            {/* Interview Readiness Card */}
            <div className="surface-card p-md">
              <div className="flex items-center gap-sm mb-md">
                <Mic className="w-5 h-5 text-interactive-purple" />
                <Heading level={2} variant="card">Interview Readiness</Heading>
              </div>
              <div className="bg-surface-sunken rounded-card p-sm flex items-center justify-between mb-md">
                <div className="flex items-center gap-sm">
                  <div className="w-8 h-8 bg-interactive-purple/10 rounded-pill flex items-center justify-center text-interactive-purple">
                    <Mic className="w-4 h-4" />
                  </div>
                  <span className="font-body text-caption text-ink">Mock Interviews</span>
                </div>
                <span className="font-display text-title text-ink">
                  {completedInterviewsCount} <span className="text-ink-subtle text-[11px] font-normal uppercase">Done</span>
                </span>
              </div>
              <p className="font-body text-caption text-ink-muted mb-md leading-relaxed">
                {interviewSessions == null
                  ? 'Your interview history is unavailable right now.'
                  : interviewSessions.length === 0
                    ? 'No live interviews yet. A scored session feeds your matches and learning paths.'
                    : latestScored
                      ? `Latest scored debrief: ${Math.round(latestScored.overall_score * 100)}% on ${latestScored.problem_title ?? 'your last session'}.`
                      : 'No scored debrief yet — your latest session has not been graded.'}
              </p>
              {latestScored && (
                <Link
                  to={`/dashboard/interview/results/${latestScored.session_id}`}
                  className="mb-md block px-4 py-2 text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline flex items-center gap-1"
                >
                  Open latest debrief
                </Link>
              )}
              <button type="button"
                onClick={() => navigate('/dashboard/interview')}
                className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2"
              >
                <Play className="h-4 w-4 shrink-0 fill-current" /> Start Practice
              </button>
            </div>

            {/* Recent Applications Card */}
            <div className="surface-card p-md flex-1">
              <Heading level={2} variant="card" className="mb-md">Recent Applications</Heading>
              
              {jobApplications.length === 0 ? (
                <div className="text-center py-6 text-caption text-ink-muted">No active applications. Explore jobs to apply.</div>
              ) : (
                <div className="divide-y divide-hairline">
                  {jobApplications.slice(0, 3).map((app, index) => {
                    const statusKey = String(app.status || 'applied').toLowerCase()
                    const statusStyles = {
                      applied: { label: 'Applied', tone: 'info', dotColor: 'bg-primary-600' },
                      under_review: { label: 'Under review', tone: 'info', dotColor: 'bg-primary-600' },
                      reviewing: { label: 'Under review', tone: 'info', dotColor: 'bg-primary-600' },
                      shortlisted: { label: 'Shortlisted', tone: 'info', dotColor: 'bg-primary-600' },
                      interviewing: { label: 'Interviewing', tone: 'warning', dotColor: 'bg-warning' },
                      interview: { label: 'Interviewing', tone: 'warning', dotColor: 'bg-warning' },
                      offered: { label: 'Offer received', tone: 'success', dotColor: 'bg-success' },
                      accepted: { label: 'Accepted', tone: 'success', dotColor: 'bg-success' },
                      declined: { label: 'Offer declined', tone: 'neutral', dotColor: 'bg-ink-subtle' },
                      rejected: { label: 'Not selected', tone: 'danger', dotColor: 'bg-error' },
                      withdrawn: { label: 'Withdrawn', tone: 'neutral', dotColor: 'bg-ink-subtle' },
                    }
                    const { label, tone, dotColor } = statusStyles[statusKey] || {
                      label: statusKey.replace(/_/g, ' '),
                      tone: 'info',
                      dotColor: 'bg-primary-600',
                    }

                    const hasJobId = app.job_id != null && app.job_id !== ''
                    const rowContent = (
                      <>
                        <div className="flex min-w-0 items-center gap-sm">
                          <div className={`h-2 w-2 shrink-0 rounded-pill ${dotColor}`}></div>
                          <div className="min-w-0">
                            <p className="truncate font-body text-caption font-semibold text-ink">
                              {app.company || app.job?.company || 'Company'}
                            </p>
                            <p className="truncate text-[11px] text-ink-muted">
                              {app.job_title || app.job?.title || 'Job Title'}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <StatusBadge size="xs" tone={tone} label={label} className="shrink-0" />
                          {hasJobId && (
                            <ChevronRight
                              className="w-4 h-4 text-ink-subtle group-hover:text-ink transition-colors shrink-0"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                      </>
                    )

                    return (
                      <div key={app.application_id || app.id || index} className="py-1 first:pt-0 last:pb-0">
                        {hasJobId ? (
                          <Link
                            to={`/job/${app.job_id}`}
                            className="flex items-center justify-between gap-3 py-2 -mx-2 px-2 rounded-card hover:bg-surface-sunken/70 transition-colors group"
                          >
                            {rowContent}
                          </Link>
                        ) : (
                          <div className="flex items-center justify-between gap-3 py-2">
                            {rowContent}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
              
              <div className="mt-md pt-sm border-t border-hairline flex items-center justify-between gap-3">
                <Link
                  to="/student/applications"
                  className="font-body text-caption text-primary-600 dark:text-primary-400 hover:underline font-semibold"
                >
                  View All Applications
                </Link>
                <Link
                  to="/jobs"
                  className="font-body text-caption text-ink-muted hover:text-ink hover:underline font-medium"
                >
                  Browse Job Board
                </Link>
              </div>
            </div>

          </div>

        </div>
      )}

      <ResumeUploadModal
        isOpen={showUploadForm}
        onClose={closeUploadForm}
        hasProfile={hasProfile}
        refreshResume={refreshResume}
        refreshRecommendations={refreshRecommendations}
        onUploadComplete={handleUploadComplete}
        currentParseUpdatedAt={studentProfile?.parse_updated_at ?? null}
        fileInputId="resume-file"
      />

    </div>
  )
}
