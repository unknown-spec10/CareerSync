import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import {
  ArrowLeft, Briefcase, MapPin, Clock, TrendingUp, Award, Building2, ExternalLink,
  Check, AlertCircle, Loader2, CheckCircle, Send, Mic, Bookmark, Lock, X, RotateCcw, BookOpen
} from 'lucide-react'
import api from '../../../shared/api/api'
import secureStorage from '../../../shared/utils/secureStorage'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import CreditLimitNotice from '../../../shared/components/CreditLimitNotice'
import { getApiError, parseCreditError } from '../../../shared/utils/apiError'
import { checkSkillMatch } from '../../../shared/utils/skillMatch'
import {
  useCachedQuery,
  fetchCachedQuery,
  invalidate,
  CACHE_KEYS,
} from '../../../shared/hooks/useCachedQuery'
import { useStudentResumes } from '../../../shared/hooks/useStudentResumes'
import {
  loadApplications,
  loadStudentApplicant,
  loadStudentProfile,
} from '../../../shared/api/queries'
import JobDescription from '../components/JobDescription'
import SanitizedJobHtml from '../components/SanitizedJobHtml'
import ApplyReviewModal from '../components/ApplyReviewModal'
import { startExternalApply } from '../utils/externalApply'
import { isInProgressStatus, isSubmittedApplicationStatus } from '../../../shared/utils/applicationStatus'

export default function JobDetailsPage() {
  const { jobId } = useParams()
  const navigate = useNavigate()
  const toast = useToast()
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [showApplyModal, setShowApplyModal] = useState(false)
  const [applyError, setApplyError] = useState('')
  const [applying, setApplying] = useState(false)
  const [isSaved, setIsSaved] = useState(false)
  const [isDismissed, setIsDismissed] = useState(false)
  const [triageBusy, setTriageBusy] = useState(false)
  const [buildingPath, setBuildingPath] = useState(false)
  const [learningPathError, setLearningPathError] = useState('')
  const [learningPathCreditError, setLearningPathCreditError] = useState(null)
  // The job the server has confirmed as applied (a 2xx apply, or a 409) while
  // the shared list read is failing. It lives in state so the button flips even
  // when the re-read fails; a successful read clears it. Keying it by job id
  // means moving to another job cannot inherit the previous one's badge.
  const [optimisticAppliedJobId, setOptimisticAppliedJobId] = useState(null)
  // The session user is read once per render; the shared applications read is
  // gated on the student role rather than calling a student-only endpoint with
  // a non-student credential.
  const sessionUser = secureStorage.getItem('user')
  const isStudentSession = sessionUser?.role === 'student'
  // "Already applied" is derived from the shared applications entry — the job
  // board, the applications page and the bell read the same one, and every
  // apply invalidates it.
  const {
    data: applicationsData,
    error: applicationsError,
    refetch: refetchApplications,
  } = useCachedQuery(CACHE_KEYS.applications, loadApplications, {
    enabled: isStudentSession,
  })
  const trackedApplication =
    (applicationsData ?? []).find((app) => app.job_id === Number(jobId)) ||
    data?.application ||
    null
  const hasApplied =
    optimisticAppliedJobId === Number(jobId) ||
    (applicationsData ?? []).some(
      (app) =>
        app.job_id === Number(jobId) &&
        isSubmittedApplicationStatus(app.status) &&
        String(app.status || '').toLowerCase() !== 'withdrawn'
    )
  // Hold the page's skeleton until the auxiliary check settles, so an
  // already-applied job never flashes an Apply button. A failed check does not
  // block the page: Apply still works and reports its own errors.
  const applicationsPending =
    isStudentSession && applicationsData === undefined && applicationsError === null

  // A successful shared read supersedes the optimistic id: the page now has
  // the server's answer, including when that answer is "not applied".
  useEffect(() => {
    if (applicationsData === undefined) return
    setOptimisticAppliedJobId(null)
  }, [applicationsData])

  // The student profile only feeds the skill-match annotations and apply modal
  // summary. It is enrichment shared across job views through the 2-minute
  // cache: it never gates the job, and its failure is reported in its own
  // inline notice instead of on the job's failure screen.
  const {
    data: studentProfileData,
    error: studentProfileError,
    loading: studentProfileLoading,
    refetch: refetchStudentProfile,
  } = useCachedQuery(CACHE_KEYS.studentProfile, loadStudentProfile, {
    enabled: isStudentSession,
  })
  const studentProfile = isStudentSession ? (studentProfileData ?? null) : null
  const candidateSkills = useMemo(() => {
    if (!isStudentSession || !studentProfile) return []
    const skillsData = Array.isArray(studentProfile.skills) ? studentProfile.skills : []
    return skillsData.map((s) => {
      if (typeof s === 'object' && s !== null) {
        return (s.name || s.canonical_name || '').toLowerCase().trim()
      }
      return String(s).toLowerCase().trim()
    })
  }, [isStudentSession, studentProfile])
  const skillsLoading = isStudentSession && studentProfileLoading
  const skillsError =
    isStudentSession && studentProfileError
      ? getApiError(studentProfileError, 'Skill match is unavailable right now.')
      : ''

  // The job read carries an abort controller plus a generation counter keyed on
  // the job, so a response for a job the user has already left (or for a Retry
  // that has since been superseded) is discarded instead of overwriting the
  // current one.
  const jobReadSeq = useRef(0)
  const jobAbortRef = useRef(null)
  // Synchronous double-submit guards: the `applying`/`triageBusy` state drives
  // disabled buttons, but a second click arriving before React re-renders would
  // still reach the handler. The refs close that gap (same pattern as JobsPage).
  const applyingRef = useRef(false)
  const triageInFlightRef = useRef(false)
  const buildingPathRef = useRef(false)

  useEffect(() => {
    setIsSaved(Boolean(data?.recommendation_state?.is_saved))
    setIsDismissed(Boolean(data?.recommendation_state?.is_dismissed))
    setLearningPathError('')
    setLearningPathCreditError(null)
  }, [data, jobId])

  // One loader per job: the mount read and the failure card's Retry.
  const fetchJob = useCallback(async () => {
    const seq = (jobReadSeq.current += 1)
    jobAbortRef.current?.abort()
    const controller = new AbortController()
    jobAbortRef.current = controller

    setLoading(true)
    setLoadError('')
    try {
      const response = await api.get(`/api/job/${jobId}`, { signal: controller.signal })
      if (seq !== jobReadSeq.current) return
      setData(response.data)
      setLoading(false)
    } catch (error) {
      // An aborted read was superseded by a newer job or a Retry: it is not a
      // failure of the read on screen.
      if (seq !== jobReadSeq.current) return
      // A 404 is the server's answer, not an incident: the listing is gone
      // (expired, removed or never approved). It renders the not-found screen
      // and offers no Retry — a retry of a 404 can only answer 404 again.
      if (error?.response?.status === 404) {
        setData(null)
        setLoadError('')
        setLoading(false)
        return
      }
      // The page has nothing to render without the job: surface it, do not
      // leave a blank page with a console message.
      setLoadError(getApiError(error, 'Unable to load this job right now.'))
      setLoading(false)
    }
  }, [jobId])

  useEffect(() => {
    fetchJob()
    return () => {
      jobReadSeq.current += 1
      jobAbortRef.current?.abort()
      jobAbortRef.current = null
    }
  }, [fetchJob])

  // Load active resumes for the resume picker on apply (optional enrichment —
  // failure falls back cleanly to the backend's primary-resume default).
  const { resumes, selectedUploadId, setSelectedUploadId, addResume } = useStudentResumes({
    enabled: isStudentSession && showApplyModal,
  })

  const handleOpenApplyModal = () => {
    const user = secureStorage.getItem('user')
    if (!user) {
      navigate('/login')
      return
    }
    if (user.role !== 'student') {
      toast.error('Only students can apply to jobs.')
      return
    }
    if (data?.job?.source_type === 'external') {
      const companyLabel = data.job.company || data?.employer?.company_name || 'company'
      const result = startExternalApply(
        { ...data.job, company: data.job.company || data?.employer?.company_name },
        {
          onTracked: () => {
            invalidate(CACHE_KEYS.applications)
            refetchApplications()
          },
        }
      )
      if (!result.started) {
        toast.error(result.error || 'Could not open the company site.')
      } else {
        toast.info(
          `Opened ${companyLabel} application in a new tab. Tracked as In Progress.`,
          5000,
          {
            label: 'Open link',
            onClick: () => window.open(result.url, '_blank', 'noopener,noreferrer'),
          }
        )
      }
      return
    }
    if (hasApplied || applyingRef.current) return
    setApplyError('')
    setShowApplyModal(true)
  }

  const handleApplyConflict = (message, numericJobId) => {
    // The server already holds this application. Flip the button now so a
    // second click cannot send another POST that can only answer 409; the
    // re-read below replaces the optimistic id with the server's list when
    // it succeeds.
    toast.error(message)
    setOptimisticAppliedJobId(numericJobId)
    setShowApplyModal(false)
    setApplyError('')
  }

  const handleApply = async (coverLetter = null) => {
    const user = secureStorage.getItem('user')
    if (!user) {
      navigate('/login')
      return
    }
    if (user.role !== 'student') {
      toast.error('Only students can apply to jobs.')
      return
    }

    const numericJobId = Number(jobId)
    if (applyingRef.current) return
    applyingRef.current = true
    setApplying(true)
    setApplyError('')
    try {
      const applyPayload = { job_id: Number(jobId), cover_letter: coverLetter }
      if (selectedUploadId) {
        applyPayload.upload_id = Number(selectedUploadId)
      }
      await api.post(`/api/jobs/${jobId}/apply`, applyPayload)
      // Honest confirmation: the application record exists and is trackable.
      // No email is sent and there is no employer portal to share the profile.
      toast.success('Application submitted. Track it in My Applications.')
      // The POST proved the application exists: hold the badge on through the
      // shared re-read, and keep holding it if that re-read fails.
      setOptimisticAppliedJobId(numericJobId)
      setShowApplyModal(false)
      setApplyError('')
    } catch (error) {
      const status = error?.response?.status ?? null
      const message = getApiError(error, 'Failed to apply')
      if (status === 409) {
        handleApplyConflict(message, numericJobId)
      } else {
        setApplyError(message)
      }
    } finally {
      applyingRef.current = false
      setApplying(false)
    }

    // Every outcome re-reads the shared entry, so this page, the job board's
    // badge, the bell and the dashboard follow the server rather than this
    // request. The optimistic id above survives a failed re-read (state is
    // what renders the button) and is cleared when a read succeeds.
    invalidate(CACHE_KEYS.applications)
    await refetchApplications()
  }

  const resolveApplicantDbId = async () => {
    const cached = secureStorage.getItem('db_applicant_id')
    if (cached) return cached
    try {
      const applicant = await fetchCachedQuery(CACHE_KEYS.studentApplicant, loadStudentApplicant)
      const resolved = applicant?.id ?? null
      if (resolved) {
        secureStorage.setItem('db_applicant_id', String(resolved))
      }
      return resolved
    } catch {
      return null
    }
  }

  const handleToggleSave = async () => {
    const user = secureStorage.getItem('user')
    if (!user) {
      navigate('/login')
      return
    }
    if (user.role !== 'student') {
      toast.error('Only students can save jobs.')
      return
    }
    if (triageInFlightRef.current) return

    if (data?.job?.source_type === 'external') {
      triageInFlightRef.current = true
      setTriageBusy(true)
      const currentlySaved = isInProgressStatus(trackedApplication?.status)
      const nextStatus = currentlySaved ? 'in_progress' : 'saved'
      try {
        await api.patch(`/api/jobs/${jobId}/application`, { status: nextStatus })
        toast.success(nextStatus === 'saved' ? 'Job saved to your tracker.' : 'Job moved to In Progress.')
        invalidate(CACHE_KEYS.applications)
        await refetchApplications()
      } catch (error) {
        toast.error(getApiError(error, 'Failed to save job to your tracker.'))
      } finally {
        triageInFlightRef.current = false
        setTriageBusy(false)
      }
      return
    }

    const appDbId = await resolveApplicantDbId()
    if (!appDbId) {
      toast.error('Please upload your resume first to save jobs.')
      return
    }

    const prevSaved = isSaved
    const prevDismissed = isDismissed
    const nextSaved = !prevSaved

    triageInFlightRef.current = true
    setTriageBusy(true)
    setIsSaved(nextSaved)
    if (nextSaved) setIsDismissed(false)

    try {
      const res = await api.patch(
        `/api/recommendations/${appDbId}/jobs/${jobId}/save`,
        { is_saved: nextSaved }
      )
      invalidate(CACHE_KEYS.dashboardRecommendations)
      setIsSaved(Boolean(res.data?.is_saved ?? nextSaved))
      setIsDismissed(Boolean(res.data?.is_dismissed ?? false))
      toast.success(nextSaved ? 'Job saved to your shortlist.' : 'Removed from saved jobs.')
    } catch (error) {
      setIsSaved(prevSaved)
      setIsDismissed(prevDismissed)
      toast.error(getApiError(error, 'Failed to update saved job.'))
    } finally {
      triageInFlightRef.current = false
      setTriageBusy(false)
    }
  }

  const handleBuildLearningPath = async () => {
    const user = secureStorage.getItem('user')
    if (!user) {
      navigate('/login')
      return
    }
    if (user.role !== 'student') {
      toast.error('Only students can build learning paths.')
      return
    }
    if (buildingPathRef.current) return

    buildingPathRef.current = true
    setBuildingPath(true)
    setLearningPathError('')
    setLearningPathCreditError(null)
    try {
      const { data: resData } = await api.post('/api/learning-paths/generate', {
        job_id: Number(jobId),
      })
      invalidate(CACHE_KEYS.credits)
      if (resData?.already_exists) {
        toast.info('Opening your existing learning path for this job.')
      }
      if (resData?.path_id) {
        navigate(`/dashboard/learning-path/${resData.path_id}`)
      }
    } catch (error) {
      const parsedCreditError = parseCreditError(
        error,
        'Could not build a learning path for this job right now.'
      )
      setLearningPathCreditError(parsedCreditError)
      setLearningPathError(
        parsedCreditError
          ? parsedCreditError.message
          : getApiError(error, 'Could not build a learning path for this job right now.')
      )
    } finally {
      buildingPathRef.current = false
      setBuildingPath(false)
    }
  }

  const handleToggleDismiss = async (nextDismissed) => {
    const user = secureStorage.getItem('user')
    if (!user) {
      navigate('/login')
      return
    }
    if (user.role !== 'student') {
      toast.error('Only students can dismiss recommendations.')
      return
    }
    if (triageInFlightRef.current) return

    const appDbId = await resolveApplicantDbId()
    if (!appDbId) {
      toast.error('Please upload your resume first.')
      return
    }

    const prevSaved = isSaved
    const prevDismissed = isDismissed

    triageInFlightRef.current = true
    setTriageBusy(true)
    setIsDismissed(nextDismissed)
    if (nextDismissed) setIsSaved(false)

    try {
      const res = await api.patch(
        `/api/recommendations/${appDbId}/jobs/${jobId}/dismiss`,
        { dismissed: nextDismissed }
      )
      invalidate(CACHE_KEYS.dashboardRecommendations)
      setIsDismissed(Boolean(res.data?.is_dismissed ?? nextDismissed))
      setIsSaved(Boolean(res.data?.is_saved ?? false))
      if (nextDismissed) {
        toast.info('Role hidden from recommendations', 5000, {
          label: 'Undo',
          onClick: () => handleToggleDismiss(false),
        })
      } else {
        toast.success('Recommendation restored.')
      }
    } catch (error) {
      setIsSaved(prevSaved)
      setIsDismissed(prevDismissed)
      toast.error(getApiError(error, 'Failed to update recommendation status.'))
    } finally {
      triageInFlightRef.current = false
      setTriageBusy(false)
    }
  }

  if (loading || applicationsPending) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center">
        <div className="w-16 h-16 border-4 border-primary-500 border-t-transparent rounded-pill animate-spin"></div>
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center px-4">
        <div role="alert" className="w-full max-w-md rounded-panel border border-error/25 bg-error/10 p-6 text-error-ink shadow-soft-sm">
          <h1 className="font-display text-title text-ink">This job could not be loaded</h1>
          <p className="mt-2 text-caption">{loadError}</p>
          <div className="mt-5 flex flex-wrap gap-3">
            <button type="button" onClick={fetchJob} className="app-btn-primary app-btn-sm">
              Retry
            </button>
            <button type="button" onClick={() => navigate('/jobs')} className="app-btn-secondary app-btn-sm">
              Back to jobs
            </button>
          </div>
        </div>
      </div>
    )
  }

  const job = data?.job

  if (!job) {
    return (
      <div className="min-h-screen bg-canvas flex items-center justify-center px-4">
        <div className="w-full max-w-md rounded-panel border border-hairline bg-surface-raised p-6 shadow-soft-sm">
          <h1 className="font-display text-title text-ink">Job not found</h1>
          <p className="mt-2 text-caption text-ink-muted">
            This listing is no longer available — it may have expired or been rejected in moderation.
          </p>
          <button type="button" onClick={() => navigate('/jobs')} className="app-btn-primary app-btn-sm mt-5">
            Browse open jobs
          </button>
        </div>
      </div>
    )
  }

  const employer = data?.employer
  const metadata = data?.metadata

  const isStudent = isStudentSession
  // Match annotations exist only when a student's skills are actually known:
  // while the read is in flight, and after it failed, no chip is marked
  // matched or missing and no "n / m" count is claimed.
  const skillsReady = isStudent && !skillsLoading && !skillsError

  const matchedCount = job?.required_skills?.filter(skill => {
    const reqName = (typeof skill === 'object' && skill !== null)
      ? (skill.name || '').toLowerCase().trim()
      : String(skill).toLowerCase().trim()
    return checkSkillMatch(candidateSkills, reqName)
  }).length || 0
  
  const totalCount = job?.required_skills?.length || 0

  const isDashboardUser = sessionUser?.role === 'student' || sessionUser?.role === 'admin'
  const canApply = !sessionUser || isStudentSession

  return (
    <div className={`min-h-screen bg-canvas pb-12 ${isDashboardUser ? '' : 'pt-24'}`}>
      <div className="container mx-auto px-4 sm:px-6 lg:px-8">
        <div
          className="mb-8"
        >
          <button type="button"
            onClick={() => navigate('/jobs')}
            className="mb-4 inline-flex items-center gap-2 text-caption font-semibold text-ink-muted transition-colors hover:text-ink"
          >
            <ArrowLeft className="h-4 w-4 shrink-0" />
            <span>Back to Jobs</span>
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Left Column — sticky rail on lg+ (static below lg where the layout stacks to one column) */}
          <div className="lg:col-span-1 space-y-6 lg:sticky lg:top-6 self-start">
            {/* Job Info */}
            <div
              className="surface-card p-6"
            >
              <div className="w-16 h-16 bg-success/10 border border-success/20 rounded-pill flex items-center justify-center mb-4 mx-auto">
                <Briefcase className="w-8 h-8 text-success-ink" />
              </div>
              <h1 className="font-display text-title-lg text-ink text-center mb-2">{job?.title}</h1>
              
              {employer && (
                <div className="text-center mb-4">
                  <p className="text-body-lg text-ink-muted">{employer.company_name}</p>
                  {employer.website && (
                    <a
                      href={employer.website}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-sm text-primary-600 dark:text-primary-400 hover:text-primary-700 dark:hover:text-primary-300 transition-colors mt-2"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>Company Website</span>
                    </a>
                  )}
                </div>
              )}
              
              <div className="space-y-3 pt-4 border-t border-hairline">
                <div className="flex items-center space-x-2 text-ink-muted">
                  <MapPin className="w-4 h-4" />
                  <span>{job?.locations?.length ? job.locations.join(' · ') : job?.location_city}</span>
                </div>
                
                <div className="flex items-center space-x-2 text-ink-muted">
                  <Clock className="w-4 h-4" />
                  <span className="capitalize">{job?.work_type || job?.workplace_type}</span>
                </div>
                {job?.source_type === 'external' && (
                  <div className="flex items-center space-x-2 text-ink-muted">
                    <Briefcase className="w-4 h-4" />
                    <span>External listing · {job?.experience_tier?.replace('_', ' ') || 'Role'}</span>
                  </div>
                )}

                {job?.min_experience_years > 0 && (
                  <div className="flex items-center space-x-2 text-ink-muted">
                    <TrendingUp className="w-4 h-4" />
                    <span>{job.min_experience_years}+ years experience</span>
                  </div>
                )}
              </div>

              {/* Primary Apply & Student Triage Actions — kept above the fold in the sticky rail */}
              <div className="mt-5 pt-4 border-t border-hairline">
                {!canApply ? (
                  <div className="inline-flex h-11 w-full cursor-default select-none items-center justify-center gap-2 rounded-card border border-hairline bg-surface-sunken px-4 text-sm font-medium text-ink-muted">
                    <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>Student accounts only</span>
                  </div>
                ) : job?.source_type === 'external' ? (
                  <button
                    type="button"
                    onClick={handleOpenApplyModal}
                    disabled={job?.is_active === false}
                    className="app-btn-primary inline-flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <ExternalLink className="w-5 h-5 shrink-0" aria-hidden="true" />
                    <span>{job?.is_active === false ? 'Listing closed' : 'Apply on Company Site'}</span>
                  </button>
                ) : hasApplied ? (
                  <button
                    type="button"
                    disabled
                    className="inline-flex h-11 w-full cursor-not-allowed items-center justify-center gap-2 rounded-card border border-success/25 bg-success/10 text-sm font-semibold text-success-ink"
                  >
                    <CheckCircle className="w-5 h-5 text-success-ink shrink-0" />
                    Applied for this Position
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleOpenApplyModal}
                    disabled={applying}
                    aria-busy={applying}
                    className="app-btn-primary inline-flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {applying ? <Loader2 className="h-5 w-5 shrink-0 animate-spin" /> : <Send className="h-5 w-5 shrink-0" />}
                    <span>Apply for this Position</span>
                  </button>
                )}

                {isStudent && (
                  <div className="mt-2.5 grid grid-cols-2 gap-2">
                    {(() => {
                      const savedState = job?.source_type === 'external'
                        ? isInProgressStatus(trackedApplication?.status)
                        : isSaved
                      return (
                        <button
                          type="button"
                          onClick={handleToggleSave}
                          disabled={triageBusy}
                          aria-pressed={savedState}
                          className={`app-btn-secondary app-btn-sm inline-flex h-auto min-h-10 w-full items-center justify-center gap-1.5 px-2.5 py-2 text-center leading-tight disabled:cursor-not-allowed disabled:opacity-50 ${
                            savedState
                              ? 'border-primary-500/40 bg-primary-50 text-primary-700 dark:bg-primary-500/10 dark:text-primary-300'
                              : ''
                          }`}
                        >
                          <Bookmark
                            className="h-4 w-4 shrink-0"
                            fill={savedState ? 'currentColor' : 'none'}
                            aria-hidden="true"
                          />
                          <span>{savedState ? 'Saved' : 'Save Job'}</span>
                        </button>
                      )
                    })()}
                    <button
                      type="button"
                      onClick={() => handleToggleDismiss(!isDismissed)}
                      disabled={triageBusy}
                      aria-pressed={isDismissed}
                      className="app-btn-secondary app-btn-sm inline-flex h-auto min-h-10 w-full items-center justify-center gap-1.5 px-2.5 py-2 text-center leading-tight disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isDismissed ? (
                        <>
                          <RotateCcw className="h-4 w-4 shrink-0" aria-hidden="true" />
                          <span>Restore Recommendation</span>
                        </>
                      ) : (
                        <>
                          <X className="h-4 w-4 shrink-0" aria-hidden="true" />
                          <span>Not Interested</span>
                        </>
                      )}
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Requirements */}
            <div
              className="surface-card p-6"
            >
              <div className="flex items-center space-x-2 mb-4">
                <Award className="w-5 h-5 text-primary" />
                <h2 className="app-section-title">Requirements</h2>
              </div>
              <div className="space-y-3">
                {job?.min_cgpa && (
                  <div>
                    <p className="app-label">Min CGPA</p>
                    <p className="text-lg font-semibold text-primary-600 dark:text-primary-400">{job.min_cgpa}</p>
                  </div>
                )}
                {job?.expires_at && (
                  <div>
                    <p className="app-label">Application Deadline</p>
                    <p className="text-sm text-ink">
                      {new Date(job.expires_at).toLocaleDateString()}
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Employer Info */}
            {employer && (
              <div
                className="surface-card p-6"
              >
                <div className="flex items-center space-x-2 mb-4">
                  <Building2 className="w-5 h-5 text-primary" />
                  <h2 className="app-section-title">About Company</h2>
                </div>
                <div className="space-y-2">
                  <p className="font-semibold text-ink">{employer.company_name}</p>
                  {employer.location_city && (
                    <p className="text-caption text-ink-muted">Based in {employer.location_city}</p>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Right Column - Details */}
          <div className="lg:col-span-2 space-y-6">
            {/* Description */}
            <div
              className="surface-card p-6"
            >
              <h2 className="app-section-title mb-4">Job Description</h2>
              {job?.is_active === false && (
                <p className="mb-3 rounded-card border border-warning/25 bg-warning/10 px-3 py-2 text-caption text-warning-ink">
                  This listing is closed. It stays in your tracker so your application history is preserved.
                </p>
              )}
              <div className="text-body text-ink-muted leading-relaxed">
                {job?.source_type === 'external' && job?.description_html ? (
                  <SanitizedJobHtml html={job.description_html} />
                ) : (
                  <JobDescription baseHeadingLevel={3}>{job?.description || 'No description available.'}</JobDescription>
                )}
              </div>
            </div>

            {/* Required Skills */}
            {job?.required_skills && job.required_skills.length > 0 && (
              <div
                className="surface-card p-6"
              >
                <div className="flex items-center justify-between mb-4">
                  <h2 className="app-section-title">Required Skills</h2>
                  {skillsReady && totalCount > 0 && (
                    <span className="text-caption font-semibold bg-success/10 text-success-ink px-3 py-1 rounded-pill border border-success/25">
                      {matchedCount} / {totalCount} Matched
                    </span>
                  )}
                </div>

                {skillsReady && (
                  <div className="flex items-center space-x-4 mb-4 text-xs">
                    <span className="flex items-center text-success-ink font-medium">
                      <Check className="w-4 h-4 mr-1 text-success-ink shrink-0" /> Matched Skill
                    </span>
                    <span className="flex items-center text-ink-muted font-medium">
                      <AlertCircle className="w-4 h-4 mr-1 text-ink-subtle shrink-0" /> Missing Skill
                    </span>
                  </div>
                )}

                <div className="flex flex-wrap gap-2.5">
                  {job.required_skills.map((skill, idx) => {
                    const skillName = (typeof skill === 'object' && skill !== null)
                      ? (skill.name || '')
                      : String(skill)
                    const skillLevel = (typeof skill === 'object' && skill !== null)
                      ? skill.level
                      : null
                    
                    const reqName = skillName.toLowerCase().trim()
                    const matched = skillsReady && checkSkillMatch(candidateSkills, reqName)
                    
                    return (
                      <span
                        key={idx}
                        className={`inline-flex items-center px-3 py-2 border rounded-pill text-sm font-medium transition-all ${
                          !isStudent 
                            ? 'bg-primary-50 border-primary-100 text-primary-700 dark:border-primary-500/30 dark:bg-primary-500/10 dark:text-primary-300' 
                            : matched
                              ? 'bg-success/10 border-success/25 text-success-ink'
                              : 'bg-surface-sunken border-hairline text-ink-muted'
                        }`}
                      >
                        {skillsReady && (
                          matched 
                            ? <Check className="w-3.5 h-3.5 mr-1.5 text-success-ink shrink-0" />
                            : <AlertCircle className="w-3.5 h-3.5 mr-1.5 text-ink-subtle shrink-0" />
                        )}
                        <span>{skillName}</span>
                        {skillLevel && (
                          <span className="ml-1.5 text-xs font-normal">({skillLevel})</span>
                        )}
                      </span>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Optional Skills */}
            {job?.optional_skills && job.optional_skills.length > 0 && (
              <div
                className="surface-card p-6"
              >
                <h2 className="app-section-title mb-4">Nice to Have</h2>
                <div className="flex flex-wrap gap-2">
                  {job.optional_skills.map((skill, idx) => {
                    const skillName = (typeof skill === 'object' && skill !== null)
                      ? (skill.name || '')
                      : String(skill)
                    const skillLevel = (typeof skill === 'object' && skill !== null)
                      ? skill.level
                      : null
                    return (
                      <span
                        key={idx}
                        className="px-3 py-2 bg-surface-sunken border border-hairline rounded-pill text-caption text-ink-muted inline-flex items-center"
                      >
                        <span>{skillName}</span>
                        {skillLevel && (
                          <span className="ml-1.5 text-xs font-normal">({skillLevel})</span>
                        )}
                      </span>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Tags */}
            {metadata?.tags && metadata.tags.length > 0 && (
              <div
                className="surface-card p-6"
              >
                <h2 className="app-section-title mb-4">Tags</h2>
                <div className="flex flex-wrap gap-2">
                  {metadata.tags.map((tag, idx) => (
                    <span
                      key={idx}
                      className="px-3 py-1 bg-success/10 border border-success/20 rounded-pill text-sm text-success-ink"
                    >
                      #{tag}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Skills enrichment failure — the job itself loaded, so this is a
                notice beside it, never the job failure screen. */}
            {isStudent && skillsError && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-hairline bg-surface-sunken p-4"
              >
                <p className="text-caption text-ink-muted">
                  <span className="font-semibold text-ink">Skill match unavailable.</span>{' '}
                  {skillsError}
                </p>
                <button
                  type="button"
                  onClick={() => refetchStudentProfile()}
                  className="app-btn-secondary app-btn-sm"
                >
                  Retry skills
                </button>
              </div>
            )}

            {/* Secondary career-prep links — kept below the main description so the sticky rail stays focused */}
            {isStudent && (
              <div className="space-y-3">
                {/* Job→interview bridge: the interview engine is job-blind at
                    create time, so this link is a *suggestion* — the lobby
                    pre-picks a problem whose skills match this role, and the
                    student can still choose any problem before joining. */}
                <button type="button"
                  onClick={() => navigate(`/dashboard/interview?job=${jobId}`)}
                  className="app-btn-secondary inline-flex h-11 w-full items-center justify-center gap-2"
                >
                  <Mic className="h-5 w-5 shrink-0" aria-hidden="true" />
                  <span>Practice interview for this role</span>
                </button>
                {skillsReady && totalCount > matchedCount && (
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={handleBuildLearningPath}
                      disabled={buildingPath}
                      aria-busy={buildingPath}
                      className="app-btn-secondary inline-flex h-11 w-full items-center justify-center gap-2 border-primary-500/40 bg-primary-50/70 text-primary-700 hover:bg-primary-100/80 dark:bg-primary-500/10 dark:text-primary-300 dark:hover:bg-primary-500/20 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {buildingPath ? (
                        <Loader2 className="h-5 w-5 shrink-0 animate-spin" aria-hidden="true" />
                      ) : (
                        <BookOpen className="h-5 w-5 shrink-0" aria-hidden="true" />
                      )}
                      <span>
                        {buildingPath
                          ? 'Building Learning Path...'
                          : 'Build Learning Path for Missing Skills'}
                      </span>
                      {!buildingPath && (
                        <span className="text-caption font-normal text-ink-muted">(10 credits)</span>
                      )}
                    </button>
                    {learningPathCreditError ? (
                      <CreditLimitNotice error={learningPathCreditError} />
                    ) : learningPathError ? (
                      <ErrorNotice message={learningPathError} />
                    ) : null}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      <ApplyReviewModal
        isOpen={showApplyModal}
        job={
          job
            ? {
                ...job,
                company: job.company || employer?.company_name || '',
              }
            : null
        }
        initialProfile={studentProfile}
        resumes={resumes}
        selectedUploadId={selectedUploadId}
        onUploadIdChange={setSelectedUploadId}
        onResumeGenerated={addResume}
        isSubmitting={applying}
        submitError={applyError}
        onClose={() => {
          setShowApplyModal(false)
          setApplyError('')
        }}
        onSubmit={(coverLetter) => handleApply(coverLetter)}
      />
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
