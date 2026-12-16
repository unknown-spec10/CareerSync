import { useState, useEffect, useCallback } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import {
  Briefcase,
  Clock,
  CheckCircle,
  Upload,
  MapPin,
  Sparkles,
  Play,
  ArrowRight,
  Mic,
  ChevronRight,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react'

import api from '../../../shared/api/api'
import secureStorage from '../../../shared/utils/secureStorage'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import { SkeletonStats } from '../../../shared/components/SkeletonLoader'
import Spinner from '../../../shared/components/Spinner'
import Modal from '../../../shared/components/Modal'
import FormField from '../../../shared/components/FormField'
import StatusBadge from '../../../shared/components/StatusBadge'
import { getApiError } from '../../../shared/utils/apiError'
import { useResumeUpload } from '../../profile/hooks/useResumeUpload'
import {
  useCachedQuery,
  CACHE_KEYS,
} from '../../../shared/hooks/useCachedQuery'
import { loadApplications } from '../../../shared/api/queries'

export default function StudentDashboard() {
  const navigate = useNavigate()
  const toast = useToast()

  // State
  const [applicantData, setApplicantData] = useState(null)
  const [studentProfile, setStudentProfile] = useState(null)
  // The application list is shared with the layout bell, the job board's
  // Applied badges and the applications page — not a dashboard copy.
  const { data: applicationsData, refetch: refetchApplications } =
    useCachedQuery(CACHE_KEYS.applications, loadApplications)
  const jobApplications = applicationsData ?? []
  const [recommendations, setRecommendations] = useState([])
  const [moreTotal, setMoreTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  // Real ATS scorecard (GET /api/student/resume/scorecard) and a banner for
  // reads that failed — a failed read must never look like an empty account.
  const [scorecard, setScorecard] = useState(null)
  const [loadError, setLoadError] = useState('')
  // True only when GET /api/student/applicant *succeeded*. A failed read can
  // leave `applicantData` null, which is not the same as "no profile yet":
  // the onboarding prompt must never render for a failure.
  const [applicantLoaded, setApplicantLoaded] = useState(false)

  // Upload State
  const [showUploadForm, setShowUploadForm] = useState(false)
  const [selectedResume, setSelectedResume] = useState(null)
  const [refreshingRecommendations, setRefreshingRecommendations] =
    useState(false)

  // Interview history rows. The readiness card derives its count and the
  // latest scored debrief from the same read — `null` means the read
  // failed or never ran, which is not the same as "no interviews yet".
  const [interviewSessions, setInterviewSessions] = useState(null)

  const fetchAll = useCallback(
    async ({ showLoader = true } = {}) => {
      try {
        if (showLoader) setLoading(true)
        const storedId = secureStorage.getItem('db_applicant_id')
        let profileId = storedId

        // Wave 1: independent reads fire together so one slow/failed call
        // cannot delay the others (previously five sequential awaits). The
        // applications read is the shared one: `refetchApplications()` joins an
        // in-flight read from the shell (one request for the whole screen) and
        // goes through the same normalisation and error policy as every other
        // consumer.
        const ts = Date.now()
        const [
          applicantResult,
          studentProfileResult,
          appsResult,
          scorecardResult,
        ] = await Promise.allSettled([
          api.get(`/api/student/applicant?t=${ts}`),
          api.get(`/api/student/profile?t=${ts}`),
          refetchApplications(),
          api.get(`/api/student/resume/scorecard?t=${ts}`),
        ])

        const failures = []

        if (applicantResult.status === 'fulfilled') {
          const profile = applicantResult.value?.data || null
          setApplicantData(profile)
          setApplicantLoaded(true)
          if (profile?.id != null) {
            profileId = profile.id
            secureStorage.setItem('db_applicant_id', String(profileId))
          }
        } else {
          // 404 means "no applicant row yet" — a new account, not a failed
          // read. Treat it as a successful empty read so the onboarding prompt
          // shows instead of an error banner with a misleading Retry button.
          const status = applicantResult.reason?.response?.status
          if (status === 404) {
            setApplicantData(null)
            setApplicantLoaded(true)
          } else {
            failures.push('your profile')
          }
        }

        if (studentProfileResult.status === 'fulfilled') {
          setStudentProfile(studentProfileResult.value.data || null)
        } else {
          failures.push('your resume details')
        }

        // `refetch()` resolves the shared read's value: an array on success,
        // `undefined` when the read failed (the failure is already recorded on
        // the entry, with the same message policy as every other read).
        if (!Array.isArray(appsResult.value)) {
          failures.push('your applications')
        }

        if (scorecardResult.status === 'fulfilled') {
          setScorecard(scorecardResult.value?.data || null)
        } else {
          // 404 means "nothing parsed yet" — a real state, not a failure.
          const status = scorecardResult.reason?.response?.status
          if (status !== 404) failures.push('your ATS scorecard')
          setScorecard(null)
        }

        // Wave 2: dependent reads need the resolved profileId, but still run
        // in parallel with each other.
        if (profileId) {
          const recTs = Date.now()
          const [recResult, interviewResult] = await Promise.allSettled([
            api.get(
              `/api/recommendations/${profileId}?more_limit=0&t=${recTs}`,
            ),
            api.get('/api/live-interview/history'),
          ])

          if (recResult.status === 'fulfilled') {
            const data = recResult.value.data || {}
            // Presentation cut: `recommended` top slice plus the paged
            // `more_matches` remainder. The list is served once, never repeated.
            setRecommendations(
              Array.isArray(data.recommended) ? data.recommended : [],
            )
            setMoreTotal(
              data.more_total ??
                (Array.isArray(data.more_matches)
                  ? data.more_matches.length
                  : 0),
            )
          } else {
            failures.push('your recommendations')
          }

          if (interviewResult.status === 'fulfilled') {
            setInterviewSessions(interviewResult.value.data || [])
          } else {
            failures.push('your interview history')
          }
        }

        setLoadError(
          failures.length > 0
            ? `Some dashboard data could not be loaded: ${failures.join(', ')}. Refresh to try again.`
            : '',
        )
      } catch (err) {
        setLoadError(getApiError(err, 'The dashboard could not be loaded.'))
      } finally {
        if (showLoader) setLoading(false)
      }
    },
    [refetchApplications],
  )

  useEffect(() => {
    fetchAll()
  }, [fetchAll])

  // Upload and queued-parse handling has one owner: the same hook the profile
  // page uses. The dashboard adapts it to its own reads — the poll needs the
  // resume payload, and a settled parse re-runs the dashboard's reads.
  const resumeUpload = useResumeUpload({
    refreshResume: async () =>
      (await api.get(`/api/student/profile?t=${Date.now()}`)).data,
    refreshRecommendations: () => fetchAll({ showLoader: false }),
    currentParseUpdatedAt: studentProfile?.parse_updated_at ?? null,
  })
  const { statusMessage, statusType } = resumeUpload.data
  const uploadBusy = resumeUpload.uploading || resumeUpload.parsing

  // A fresh open is a fresh attempt: the hook's last message and the previously
  // picked File must not be re-offered (or re-uploaded) for the next one.
  const openUploadForm = () => {
    setSelectedResume(null)
    setError(null)
    resumeUpload.reset()
    setShowUploadForm(true)
  }

  const closeUploadForm = () => {
    setSelectedResume(null)
    setError(null)
    resumeUpload.reset()
    setShowUploadForm(false)
  }

  const handleRefreshRecommendations = async () => {
    setRefreshingRecommendations(true)
    try {
      await fetchAll({ showLoader: false })
    } finally {
      setRefreshingRecommendations(false)
    }
  }

  const handleFileUpload = async (e) => {
    e.preventDefault()
    setError(null)

    if (!selectedResume) {
      setError('Please select a resume file')
      return
    }

    // Read the optional fields before the first await: React clears
    // `currentTarget` once the submit handler yields.
    const form = e.currentTarget
    const fields = {}
    const location = form.querySelector('input[name="location"]')?.value
    if (location) fields.location = location

    // The hook closes the modal through `onParsed` only after the parse has
    // settled; closing on the parse POST would claim success for a queued job.
    await resumeUpload.upload(selectedResume, {
      fields,
      onParsed: closeUploadForm,
    })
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
  const scoreTotal =
    typeof scorecard?.total === 'number' ? Math.round(scorecard.total) : null
  const formattedScore = scoreTotal ?? 0
  const matchColor =
    scoreTotal == null
      ? 'text-ink-subtle'
      : scoreTotal >= 80
        ? 'text-success-ink'
        : scoreTotal >= 50
          ? 'text-warning-ink'
          : 'text-error-ink'
  const weakestSection = (() => {
    const breakdown = scorecard?.breakdown
    if (!breakdown || typeof breakdown !== 'object') return null
    const entries = Object.entries(breakdown).filter(
      ([, value]) => typeof value === 'number',
    )
    if (entries.length === 0) return null
    const [key, value] = entries.reduce((lowest, entry) =>
      entry[1] < lowest[1] ? entry : lowest,
    )
    return { label: key.replace(/_/g, ' '), score: Math.round(value) }
  })()

  // Readiness is derived from the same history read the page already makes —
  // never invented. History is newest first, so the first scored row is the
  // latest debrief. `ready` is the live engine's completed status; the retired
  // written-flow `completed` no longer exists in this endpoint's rows.
  const completedInterviewsCount = (interviewSessions ?? []).filter(
    (s) => s.status?.toLowerCase() === 'ready',
  ).length
  const latestScored =
    (interviewSessions ?? []).find((s) => s.overall_score != null) ?? null

  // First-run checklist. Every `done` flag is a signal this page already
  // loads — nothing is inferred from the absence of a failed read.
  const onboardingSteps = [
    {
      key: 'resume',
      label: 'Upload your resume',
      hint: 'Upload a resume or build your profile manually for matching, ATS checks and interview prep.',
      done: hasProfile || scoreTotal !== null,
      onClick: () => openUploadForm(),
      actionLabel: 'Upload',
      secondaryTo: '/student/profile?setup=manual',
      secondaryLabel: 'Build Manually',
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
    const matchScore =
      typeof rawMatchScore === 'number' ? Math.round(rawMatchScore) : null
    const scoreColor =
      matchScore == null
        ? 'text-ink-subtle'
        : matchScore >= 90
          ? 'text-success-ink'
          : matchScore >= 75
            ? 'text-primary'
            : 'text-warning-ink'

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
            <h4 className="font-display text-title text-ink group-hover:text-primary-700 dark:group-hover:text-primary-300 transition-colors">
              {rec.job_title || rec.job?.title || 'Untitled role'}
            </h4>
            <div className="flex items-center gap-sm text-ink-muted font-body text-caption mt-1">
              <span className="font-semibold">
                {rec.company || rec.job?.company || 'Company not listed'}
              </span>
              {(rec.location || rec.job?.location) && (
                <>
                  <span aria-hidden="true">•</span>
                  <span className="flex items-center gap-0.5">
                    <MapPin
                      className="w-3.5 h-3.5 text-ink-subtle"
                      aria-hidden="true"
                    />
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
            <span className={`text-overline uppercase ${scoreColor}`}>
              Match
            </span>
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
                ? 'Upload your resume to receive AI-guided matching and interview prep.'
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
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0"
              aria-hidden="true"
            />
            <span>{loadError}</span>
          </span>
          <button
            type="button"
            onClick={fetchAll}
            className="app-btn-secondary app-btn-sm shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* First-run checklist: single onboarding surface while something is still missing. */}
      {!loading &&
        applicantLoaded &&
        onboardingSteps.some((step) => !step.done) && (
          <section
            aria-labelledby="onboarding-heading"
            className="surface-card mb-xl p-lg"
          >
            <div className="mb-md flex items-start justify-between gap-4">
              <div>
                <h2 id="onboarding-heading" className="app-section-title">
                  Get set up
                </h2>
                <p className="mt-1 text-caption text-ink-muted">
                  Three steps, then this dashboard is built from your own data.
                </p>
              </div>
              <span className="text-caption font-medium text-ink-muted shrink-0">
                {onboardingSteps.filter((step) => step.done).length} of{' '}
                {onboardingSteps.length} completed
              </span>
            </div>
            <ul className="flex flex-col divide-y divide-hairline">
              {onboardingSteps.map((step, index) => (
                <li
                  key={step.key}
                  className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-pill text-caption font-semibold ${
                        step.done
                          ? 'bg-success/10 text-success-ink'
                          : 'border border-hairline bg-surface-sunken text-ink-subtle'
                      }`}
                      aria-hidden="true"
                    >
                      {step.done ? (
                        <CheckCircle className="h-4 w-4" />
                      ) : (
                        index + 1
                      )}
                    </span>
                    <div className="min-w-0">
                      <p
                        className={`text-caption font-semibold ${step.done ? 'text-ink-muted line-through' : 'text-ink'}`}
                      >
                        {step.label}
                      </p>
                      {!step.done && (
                        <p className="text-[11px] text-ink-subtle">
                          {step.hint}
                        </p>
                      )}
                    </div>
                  </div>
                  {!step.done && (
                    <div className="flex items-center gap-2 shrink-0">
                      {step.secondaryTo && (
                        <Link
                          to={step.secondaryTo}
                          className="app-btn-secondary app-btn-sm shrink-0"
                        >
                          {step.secondaryLabel}
                        </Link>
                      )}
                      {step.to ? (
                        <Link
                          to={step.to}
                          className="app-btn-secondary app-btn-sm shrink-0"
                        >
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
                  <svg
                    className={`w-full h-full transform -rotate-90 ${matchColor}`}
                    viewBox="0 0 36 36"
                  >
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
                    <span className="text-overline text-ink-subtle">
                      ATS score
                    </span>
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
                  <h2 className="app-section-title mb-sm">
                    Resume Suitability
                  </h2>
                  <p className="text-body text-ink-muted mb-md leading-relaxed">
                    {scoreTotal == null
                      ? 'Upload a resume to run the rule-based ATS check. This card fills in as soon as a scorecard exists.'
                      : `Your latest resume scores ${scoreTotal}/100 on the rule-based ATS check.${
                          weakestSection
                            ? ` Weakest section: ${weakestSection.label} (${weakestSection.score}/100).`
                            : ''
                        }`}
                  </p>
                  <div className="flex flex-wrap gap-sm justify-center md:justify-start">
                    <Link
                      to="/student/profile#resume"
                      state={{ from: '/student/dashboard' }}
                      className="app-btn-secondary app-btn-sm"
                    >
                      Review Scorecard
                    </Link>
                    <Link
                      to="/student/ai-guru"
                      className="px-4 py-2 text-ink-muted hover:text-primary-600 dark:hover:text-primary-400 transition-colors font-body text-caption font-semibold flex items-center gap-1"
                    >
                      <Sparkles className="w-4 h-4 text-primary-600 dark:text-primary-400" />
                      Improve with AI
                    </Link>
                  </div>
                </div>
              </div>
            </div>

            {/* Top Recommendations */}
            <div>
              <div className="flex justify-between items-center mb-md">
                <h3 className="app-section-title">Recommended Match Roles</h3>
                <Link
                  to="/jobs"
                  className="font-body text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline flex items-center gap-0.5"
                >
                  View All <ChevronRight className="w-4 h-4" />
                </Link>
              </div>

              {recommendations.length === 0 ? (
                <div className="surface-card p-lg flex flex-col items-center justify-center text-center gap-md">
                  <div className="w-12 h-12 rounded-pill bg-surface-sunken border border-hairline flex items-center justify-center text-ink-muted">
                    <Briefcase className="w-5 h-5" aria-hidden="true" />
                  </div>
                  <p className="text-body text-ink-muted max-w-md">
                    No match recommendations generated yet. Refresh matches or
                    upload an updated resume.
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
                      <span>
                        {refreshingRecommendations
                          ? 'Refreshing…'
                          : 'Refresh Recommendations'}
                      </span>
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
                <h3 className="font-display text-title text-ink">
                  Interview Readiness
                </h3>
              </div>
              <div className="bg-surface-sunken rounded-card p-sm flex items-center justify-between mb-md">
                <div className="flex items-center gap-sm">
                  <div className="w-8 h-8 bg-interactive-purple/10 rounded-pill flex items-center justify-center text-interactive-purple">
                    <Mic className="w-4 h-4" />
                  </div>
                  <span className="font-body text-caption text-ink">
                    Mock Interviews
                  </span>
                </div>
                <span className="font-display text-title text-ink">
                  {completedInterviewsCount}{' '}
                  <span className="text-ink-subtle text-[11px] font-normal uppercase">
                    Done
                  </span>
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
              <button
                type="button"
                onClick={() => navigate('/dashboard/interview')}
                className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2"
              >
                <Play className="h-4 w-4 shrink-0 fill-current" /> Start
                Practice
              </button>
            </div>

            {/* Recent Applications Card */}
            <div className="surface-card p-md flex-1">
              <h3 className="font-display text-title text-ink mb-md">
                Recent Applications
              </h3>

              {jobApplications.length === 0 ? (
                <div className="text-center py-6 text-caption text-ink-muted">
                  No active applications. Explore jobs to apply.
                </div>
              ) : (
                <div className="divide-y divide-hairline">
                  {jobApplications.slice(0, 3).map((app, index) => {
                    const statusKey = String(
                      app.status || 'applied',
                    ).toLowerCase()
                    const statusStyles = {
                      applied: {
                        label: 'Applied',
                        tone: 'info',
                        dotColor: 'bg-primary-600',
                      },
                      under_review: {
                        label: 'Under review',
                        tone: 'info',
                        dotColor: 'bg-primary-600',
                      },
                      reviewing: {
                        label: 'Under review',
                        tone: 'info',
                        dotColor: 'bg-primary-600',
                      },
                      shortlisted: {
                        label: 'Shortlisted',
                        tone: 'info',
                        dotColor: 'bg-primary-600',
                      },
                      interviewing: {
                        label: 'Interviewing',
                        tone: 'warning',
                        dotColor: 'bg-warning',
                      },
                      interview: {
                        label: 'Interviewing',
                        tone: 'warning',
                        dotColor: 'bg-warning',
                      },
                      offered: {
                        label: 'Offer received',
                        tone: 'success',
                        dotColor: 'bg-success',
                      },
                      accepted: {
                        label: 'Accepted',
                        tone: 'success',
                        dotColor: 'bg-success',
                      },
                      declined: {
                        label: 'Offer declined',
                        tone: 'neutral',
                        dotColor: 'bg-ink-subtle',
                      },
                      rejected: {
                        label: 'Not selected',
                        tone: 'danger',
                        dotColor: 'bg-error',
                      },
                      withdrawn: {
                        label: 'Withdrawn',
                        tone: 'neutral',
                        dotColor: 'bg-ink-subtle',
                      },
                    }
                    const { label, tone, dotColor } = statusStyles[
                      statusKey
                    ] || {
                      label: statusKey.replace(/_/g, ' '),
                      tone: 'info',
                      dotColor: 'bg-primary-600',
                    }

                    const hasJobId = app.job_id != null && app.job_id !== ''
                    const rowContent = (
                      <>
                        <div className="flex min-w-0 items-center gap-sm">
                          <div
                            className={`h-2 w-2 shrink-0 rounded-pill ${dotColor}`}
                          ></div>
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
                          <StatusBadge
                            size="xs"
                            tone={tone}
                            label={label}
                            className="shrink-0"
                          />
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
                      <div
                        key={app.application_id || app.id || index}
                        className="py-1 first:pt-0 last:pb-0"
                      >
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

      {/* Upload Modal — a native <dialog> through the shared Modal primitive. */}
      <Modal
        isOpen={showUploadForm}
        onClose={closeUploadForm}
        size="md"
        title="Upload Resume"
      >
        <form onSubmit={handleFileUpload} className="space-y-4">
          {error && (
            <div
              role="alert"
              className="bg-error/10 text-error-ink p-3 rounded-card text-caption font-semibold border border-error/20"
            >
              {error}
            </div>
          )}
          {statusMessage && (
            <div
              role={statusType === 'error' ? 'alert' : 'status'}
              className={`rounded-card border p-3 text-caption font-semibold ${
                statusType === 'success'
                  ? 'border-success/25 bg-success/10 text-success-ink'
                  : statusType === 'error'
                    ? 'bg-error/10 text-error-ink border-error/25'
                    : 'border-primary-500/25 bg-primary-500/10 text-primary-700 dark:text-primary-300'
              }`}
            >
              {statusMessage}
            </div>
          )}
          <div>
            <label htmlFor="resume-file" className="app-label mb-2 block">
              Resume File (PDF/DOCX/TXT)
            </label>
            <input
              id="resume-file"
              type="file"
              name="resume"
              required
              accept=".pdf,.docx,.txt"
              className="w-full bg-surface-sunken border border-hairline border-dashed rounded-panel p-6 text-center focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 cursor-pointer text-caption font-medium text-ink-muted transition-colors"
              onChange={(e) => setSelectedResume(e.target.files[0])}
            />
          </div>
          {selectedResume && (
            <div className="text-caption text-success-ink font-semibold flex items-center gap-1.5 bg-success/10 p-2.5 border border-success/20 rounded-card">
              <CheckCircle
                className="w-4 h-4 text-success-ink"
                aria-hidden="true"
              />
              <span>Selected: {selectedResume.name}</span>
            </div>
          )}
          <FormField
            label="Preferred Location"
            name="location"
            placeholder="Preferred Location"
            className="app-input"
          />
          <button
            type="submit"
            className="app-btn-primary w-full"
            disabled={uploadBusy}
            aria-busy={uploadBusy}
          >
            {uploadBusy ? (
              <Spinner className="h-4 w-4" />
            ) : (
              <Upload className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span>{uploadBusy ? 'Processing…' : 'Upload & Process'}</span>
          </button>
        </form>
      </Modal>
    </div>
  )
}
