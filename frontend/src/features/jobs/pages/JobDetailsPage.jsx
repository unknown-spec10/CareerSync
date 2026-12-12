import { useState, useEffect, useCallback, useRef } from 'react'
import { motion } from 'framer-motion'
import { useParams, useNavigate } from 'react-router-dom'
import {
  ArrowLeft, Briefcase, MapPin, Clock, TrendingUp, Award, Building2, ExternalLink,
  Check, AlertCircle, Loader2, CheckCircle, Send
} from 'lucide-react'
import api from '../../../shared/api/api'
import secureStorage from '../../../shared/utils/secureStorage'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import { getApiError } from '../../../shared/utils/apiError'
import { checkSkillMatch } from '../../../shared/utils/skillMatch'
import { useCachedQuery, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import { loadApplications } from '../../../shared/api/queries'
import JobDescription from '../components/JobDescription'

export default function JobDetailsPage() {
  const { jobId } = useParams()
  const navigate = useNavigate()
  const toast = useToast()
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [candidateSkills, setCandidateSkills] = useState([])
  // The student profile only feeds the skill-match annotations. It is
  // enrichment: it never gates the job, and its failure is reported in its own
  // inline notice instead of on the job's failure screen.
  const [skillsLoading, setSkillsLoading] = useState(true)
  const [skillsError, setSkillsError] = useState('')
  const [skillsReload, setSkillsReload] = useState(0)
  const [applying, setApplying] = useState(false)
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
  const hasApplied =
    optimisticAppliedJobId === Number(jobId) ||
    (applicationsData ?? []).some((app) => app.job_id === Number(jobId))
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

  // The job and the skills profile are two independent reads. The job is the
  // page: it paints as soon as it resolves, and only its failure replaces the
  // content with the failure card. Each read carries an abort controller plus a
  // generation counter keyed on the job, so a response for a job the user has
  // already left (or for a Retry that has since been superseded) is discarded
  // instead of overwriting the current one.
  const jobReadSeq = useRef(0)
  const jobAbortRef = useRef(null)
  const skillsReadSeq = useRef(0)
  const skillsAbortRef = useRef(null)
  // Synchronous double-submit guard: the `applying` state drives the disabled
  // button, but a second click arriving before React re-renders would still
  // reach this handler. The ref closes that gap (same pattern as JobsPage).
  const applyingRef = useRef(false)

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

  // The skills read runs beside the job and is keyed on the same job id: the
  // job the user is looking at changes, so the match annotations are evaluated
  // against a read that belongs to that view. A failure here clears the match
  // data (no judgement from missing data) and sets `skillsError` only — never
  // the job's `loadError`.
  useEffect(() => {
    const seq = (skillsReadSeq.current += 1)
    skillsAbortRef.current?.abort()
    const controller = new AbortController()
    skillsAbortRef.current = controller

    const user = secureStorage.getItem('user')
    if (user?.role !== 'student') {
      setCandidateSkills([])
      setSkillsError('')
      setSkillsLoading(false)
      return () => {
        skillsReadSeq.current += 1
        controller.abort()
      }
    }

    setSkillsError('')
    setSkillsLoading(true)
    api.get('/api/student/profile', { signal: controller.signal }).then(
      (profileResponse) => {
        if (seq !== skillsReadSeq.current) return
        const skillsData = profileResponse.data?.skills || []
        const skillNames = skillsData.map(s => {
          if (typeof s === 'object' && s !== null) {
            return (s.name || s.canonical_name || '').toLowerCase().trim()
          }
          return String(s).toLowerCase().trim()
        })
        setCandidateSkills(skillNames)
        setSkillsLoading(false)
      },
      (error) => {
        if (seq !== skillsReadSeq.current) return
        setCandidateSkills([])
        setSkillsError(getApiError(error, 'Skill match is unavailable right now.'))
        setSkillsLoading(false)
      }
    )

    return () => {
      skillsReadSeq.current += 1
      controller.abort()
    }
  }, [jobId, skillsReload])

  const handleApply = async () => {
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
    try {
      await api.post(`/api/jobs/${jobId}/apply`, { job_id: Number(jobId) })
      // Honest confirmation: the application record exists and is trackable.
      // No email is sent and there is no employer portal to share the profile.
      toast.success('Application submitted. Track it in My Applications.')
      // The POST proved the application exists: hold the badge on through the
      // shared re-read, and keep holding it if that re-read fails.
      setOptimisticAppliedJobId(numericJobId)
    } catch (error) {
      const status = error?.response?.status ?? null
      toast.error(getApiError(error, 'Failed to apply'))
      if (status === 409) {
        // The server already holds this application. Flip the button now so a
        // second click cannot send another POST that can only answer 409; the
        // re-read below replaces the optimistic id with the server's list when
        // it succeeds.
        setOptimisticAppliedJobId(numericJobId)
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
        <div role="alert" className="w-full max-w-md rounded-panel border border-red-200 bg-red-50 p-6 text-red-700 shadow-soft-sm dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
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

  const isAuthenticated = !!sessionUser

  return (
    <div className={`min-h-screen bg-canvas pb-12 ${isAuthenticated ? '' : 'pt-24'}`}>
      <div className="container mx-auto px-4 sm:px-6 lg:px-8">
        <motion.div
          initial={{ opacity: 0, y: -20 }}
          animate={{ opacity: 1, y: 0 }}
          className="mb-8"
        >
          <button type="button"
            onClick={() => navigate('/jobs')}
            className="mb-4 inline-flex items-center gap-2 text-caption font-semibold text-ink-muted transition-colors hover:text-ink"
          >
            <ArrowLeft className="h-4 w-4 shrink-0" />
            <span>Back to Jobs</span>
          </button>
        </motion.div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Left Column — sticky rail on lg+ (static below lg where the layout stacks to one column) */}
          <div className="lg:col-span-1 space-y-6 lg:sticky lg:top-6 self-start">
            {/* Job Info */}
            <motion.div
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              className="surface-card p-6"
            >
              <div className="w-16 h-16 bg-success/10 border border-success/20 rounded-pill flex items-center justify-center mb-4 mx-auto">
                <Briefcase className="w-8 h-8 text-success" />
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
                  <span>{job?.location_city}</span>
                </div>
                
                <div className="flex items-center space-x-2 text-ink-muted">
                  <Clock className="w-4 h-4" />
                  <span className="capitalize">{job?.work_type}</span>
                </div>

                {job?.min_experience_years > 0 && (
                  <div className="flex items-center space-x-2 text-ink-muted">
                    <TrendingUp className="w-4 h-4" />
                    <span>{job.min_experience_years}+ years experience</span>
                  </div>
                )}
              </div>
            </motion.div>

            {/* Requirements */}
            <motion.div
              initial={{ opacity: 0, x: -20 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: 0.1 }}
              className="surface-card p-6"
            >
              <div className="flex items-center space-x-2 mb-4">
                <Award className="w-5 h-5 text-primary-400" />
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
            </motion.div>

            {/* Employer Info */}
            {employer && (
              <motion.div
                initial={{ opacity: 0, x: -20 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: 0.2 }}
                className="surface-card p-6"
              >
                <div className="flex items-center space-x-2 mb-4">
                  <Building2 className="w-5 h-5 text-primary-400" />
                  <h2 className="app-section-title">About Company</h2>
                </div>
                <div className="space-y-2">
                  <p className="font-semibold text-ink">{employer.company_name}</p>
                  {employer.location_city && (
                    <p className="text-caption text-ink-muted">Based in {employer.location_city}</p>
                  )}
                </div>
              </motion.div>
            )}
          </div>

          {/* Right Column - Details */}
          <div className="lg:col-span-2 space-y-6">
            {/* Description */}
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.3 }}
              className="surface-card p-6"
            >
              <h2 className="app-section-title mb-4">Job Description</h2>
              <div className="text-body text-ink-muted leading-relaxed bg-surface-sunken rounded-card p-5 border border-hairline">
                <JobDescription>{job?.description || 'No description available.'}</JobDescription>
              </div>
            </motion.div>

            {/* Required Skills */}
            {job?.required_skills && job.required_skills.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.4 }}
                className="surface-card p-6"
              >
                <div className="flex items-center justify-between mb-4">
                  <h2 className="app-section-title">Required Skills</h2>
                  {skillsReady && totalCount > 0 && (
                    <span className="text-caption font-semibold bg-emerald-50 text-emerald-700 px-3 py-1 rounded-pill border border-emerald-200 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300">
                      {matchedCount} / {totalCount} Matched
                    </span>
                  )}
                </div>

                {skillsReady && (
                  <div className="flex items-center space-x-4 mb-4 text-xs">
                    <span className="flex items-center text-emerald-600 dark:text-emerald-400 font-medium">
                      <Check className="w-4 h-4 mr-1 text-emerald-600 dark:text-emerald-400 flex-shrink-0" /> Matched Skill
                    </span>
                    <span className="flex items-center text-ink-muted font-medium">
                      <AlertCircle className="w-4 h-4 mr-1 text-ink-subtle flex-shrink-0" /> Missing Skill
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
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-700 shadow-soft-xs dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300'
                              : 'bg-surface-sunken border-hairline text-ink-muted'
                        }`}
                      >
                        {skillsReady && (
                          matched 
                            ? <Check className="w-3.5 h-3.5 mr-1.5 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
                            : <AlertCircle className="w-3.5 h-3.5 mr-1.5 text-ink-subtle flex-shrink-0" />
                        )}
                        <span>{skillName}</span>
                        {skillLevel && (
                          <span className="ml-1.5 text-xs opacity-80 font-normal">({skillLevel})</span>
                        )}
                      </span>
                    )
                  })}
                </div>
              </motion.div>
            )}

            {/* Optional Skills */}
            {job?.optional_skills && job.optional_skills.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.5 }}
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
                          <span className="ml-1.5 text-xs opacity-80 font-normal">({skillLevel})</span>
                        )}
                      </span>
                    )
                  })}
                </div>
              </motion.div>
            )}

            {/* Tags */}
            {metadata?.tags && metadata.tags.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.6 }}
                className="surface-card p-6"
              >
                <h2 className="app-section-title mb-4">Tags</h2>
                <div className="flex flex-wrap gap-2">
                  {metadata.tags.map((tag, idx) => (
                    <span
                      key={idx}
                      className="px-3 py-1 bg-success/10 border border-success/20 rounded-pill text-sm text-success"
                    >
                      #{tag}
                    </span>
                  ))}
                </div>
              </motion.div>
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
                  onClick={() => setSkillsReload((count) => count + 1)}
                  className="app-btn-secondary app-btn-sm"
                >
                  Retry skills
                </button>
              </div>
            )}

            {/* Apply Button */}
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.7 }}
            >
              {hasApplied ? (
                <button type="button"
                  disabled
                  className="inline-flex h-11 w-full cursor-not-allowed items-center justify-center gap-2 rounded-card border border-emerald-200 bg-emerald-50 text-sm font-semibold text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
                >
                  <CheckCircle className="w-5 h-5 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
                  Applied for this Position
                </button>
              ) : (
                <button type="button"
                  onClick={handleApply}
                  disabled={applying}
                  aria-busy={applying}
                  className="app-btn-primary inline-flex w-full items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {applying ? <Loader2 className="h-5 w-5 shrink-0 animate-spin" /> : <Send className="h-5 w-5 shrink-0" />}
                  <span>Apply for this Position</span>
                </button>
              )}
            </motion.div>
          </div>
        </div>
      </div>
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
