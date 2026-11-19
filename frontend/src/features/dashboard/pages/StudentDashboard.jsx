import { useState, useEffect } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { motion } from 'framer-motion'
import {
  Briefcase, Clock, CheckCircle, Upload, MapPin,
  Sparkles, Play, ArrowRight, Mic, ChevronRight, AlertTriangle
} from 'lucide-react'

import api from '../../../shared/api/api'
import secureStorage from '../../../shared/utils/secureStorage'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import { SkeletonStats } from '../../../shared/components/SkeletonLoader'
import Spinner from '../../../shared/components/Spinner'
import Modal from '../../../shared/components/Modal'
import { getApiError } from '../../../shared/utils/apiError'

export default function StudentDashboard() {
  const navigate = useNavigate()
  const toast = useToast()

  // State
  const [applicantData, setApplicantData] = useState(null)
  const [studentProfile, setStudentProfile] = useState(null)
  const [jobApplications, setJobApplications] = useState([])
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
  const [uploadLoading, setUploadLoading] = useState(false)
  const [showUploadForm, setShowUploadForm] = useState(false)
  const [selectedResume, setSelectedResume] = useState(null)

  // Interview Stats
  const [completedInterviewsCount, setCompletedInterviewsCount] = useState(0)

  const fetchAll = async () => {
    try {
      setLoading(true)
      const storedId = secureStorage.getItem('db_applicant_id')
      let profileId = storedId

      // Wave 1: independent reads fire together so one slow/failed call
      // cannot delay the others (previously five sequential awaits).
      const ts = Date.now()
      const [applicantResult, studentProfileResult, appsResult, scorecardResult] = await Promise.allSettled([
        api.get(`/api/student/applicant?t=${ts}`),
        api.get(`/api/student/profile?t=${ts}`),
        api.get(`/api/student/applications/jobs?t=${ts}`),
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
        failures.push('your profile')
      }

      if (studentProfileResult.status === 'fulfilled') {
        setStudentProfile(studentProfileResult.value.data || null)
      } else {
        failures.push('your resume details')
      }

      if (appsResult.status === 'fulfilled') {
        setJobApplications(appsResult.value.data?.applications || [])
      } else {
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
          api.get(`/api/recommendations/${profileId}?t=${recTs}`),
          api.get('/api/interview/history'),
        ])

        if (recResult.status === 'fulfilled') {
          const data = recResult.value.data || {}
          // Presentation cut: `recommended` top slice plus the
          // `more_matches` remainder; older responses carry only
          // `job_recommendations`, used as-is for backward compatibility.
          setRecommendations(
            Array.isArray(data.recommended) ? data.recommended : (data.job_recommendations || [])
          )
          setMoreTotal(data.more_total ?? (Array.isArray(data.more_matches) ? data.more_matches.length : 0))
        } else {
          failures.push('your recommendations')
        }

        if (interviewResult.status === 'fulfilled') {
          const sessions = interviewResult.value.data || []
          const completed = sessions.filter(s => s.status?.toLowerCase() === 'completed').length
          setCompletedInterviewsCount(completed)
        } else {
          failures.push('your interview history')
        }
      }

      setLoadError(
        failures.length > 0
          ? `Some dashboard data could not be loaded: ${failures.join(', ')}. Refresh to try again.`
          : ''
      )
    } catch (err) {
      setLoadError(getApiError(err, 'The dashboard could not be loaded.'))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchAll()
  }, [])

  const handleFileUpload = async (e) => {
    e.preventDefault()
    setUploadLoading(true)
    setError(null)

    if (!selectedResume) {
      setError('Please select a resume file')
      setUploadLoading(false)
      return
    }

    try {
      const formData = new FormData()
      formData.append('resume', selectedResume)

      const form = e.currentTarget
      const locationInput = form.querySelector('input[name="location"]')
      const jeeRankInput = form.querySelector('input[name="jee_rank"]')

      if (locationInput && locationInput.value) {
        formData.append('location', locationInput.value)
      }
      if (jeeRankInput && jeeRankInput.value) {
        formData.append('jee_rank', jeeRankInput.value)
      }

      const response = await api.post('/upload', formData, {
        timeout: 120000
      })

      if (response.data.applicant_id) {
        const parseRes = await api.post(`/parse/${response.data.applicant_id}`, null, {
          timeout: 120000
        })
        toast.success('Resume uploaded and parsed successfully!')
        setShowUploadForm(false)

        const dbId = parseRes.data?.db_applicant_id
        if (dbId) {
          secureStorage.setItem('db_applicant_id', String(dbId))
        }
        fetchAll()
      }
    } catch (err) {
      // The upload dialog renders this inline; a toast would duplicate it.
      setError(getApiError(err, 'Upload or parsing failed.'))
    } finally {
      setUploadLoading(false)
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
  const showCreateProfile = applicantLoaded && !hasProfile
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
    scoreTotal == null ? 'text-ink-subtle' : scoreTotal >= 80 ? 'text-success' : scoreTotal >= 50 ? 'text-warning' : 'text-error'
  const weakestSection = (() => {
    const breakdown = scorecard?.breakdown
    if (!breakdown || typeof breakdown !== 'object') return null
    const entries = Object.entries(breakdown).filter(([, value]) => typeof value === 'number')
    if (entries.length === 0) return null
    const [key, value] = entries.reduce((lowest, entry) => (entry[1] < lowest[1] ? entry : lowest))
    return { label: key.replace(/_/g, ' '), score: Math.round(value) }
  })()

  const renderRecommendationCard = (rec, index) => {
    // Never invent a match percentage: a missing score renders as "—".
    const rawMatchScore = rec.match_score ?? rec.score
    const matchScore = typeof rawMatchScore === 'number' ? Math.round(rawMatchScore) : null
    const scoreColor = matchScore == null
      ? 'text-ink-subtle'
      : matchScore >= 90 ? 'text-success' : matchScore >= 75 ? 'text-primary' : 'text-warning'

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
        <div>
          <button type="button" 
            onClick={() => setShowUploadForm(true)}
            className="app-btn-primary app-btn-sm inline-flex items-center justify-center gap-2"
          >
            <Upload className="h-4 w-4 shrink-0" />
            <span>Upload New Resume</span>
          </button>
        </div>
      </div>

      {/* Reads that failed: say so instead of rendering an empty-looking account */}
      {loadError && (
        <div
          role="alert"
          className="mb-lg flex flex-col gap-3 rounded-card border border-red-200 bg-red-50 p-4 text-caption text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300 sm:flex-row sm:items-center sm:justify-between"
        >
          <span className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{loadError}</span>
          </span>
          <button type="button" onClick={fetchAll} className="app-btn-secondary app-btn-sm shrink-0">
            Retry
          </button>
        </div>
      )}

      {/* Bento Grid Layout. The onboarding prompt is only for a successful,
          genuinely empty applicant read — a failed read shows the alert above
          and never contradicts it with "Create Your Profile". */}
      {!hasProfile ? (
        showCreateProfile && (
          <motion.div
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            className="my-8 p-12 rounded-panel border border-dashed border-hairline-strong bg-surface-raised text-center shadow-soft-sm"
          >
            <div className="w-16 h-16 rounded-panel border border-hairline bg-surface-sunken flex items-center justify-center mx-auto mb-4">
              <Upload className="w-8 h-8 text-primary-600 dark:text-primary-400" />
            </div>
            <h3 className="font-display text-title font-bold text-ink mb-2">Create Your Profile</h3>
            <p className="text-body text-ink-muted mb-6 max-w-md mx-auto">
              Upload your resume so our AI engine can identify your skills, calculate ATS suitability, suggest learning pathways, and customize mock interviews.
            </p>
            <button type="button" 
              onClick={() => setShowUploadForm(true)} 
              className="app-btn-primary"
            >
              Get Started
            </button>
          </motion.div>
        )
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-lg mb-xl items-start">
          
          {/* Main Pane (8/12 width) */}
          <div className="lg:col-span-8 flex flex-col gap-lg">
            
            {/* Resume Health Score Card */}
            <div className="surface-card p-lg relative overflow-hidden group">
              <div className="absolute -top-24 -right-24 w-64 h-64 bg-primary-fixed-dim/20 rounded-pill blur-[80px] opacity-20 group-hover:opacity-40 transition-opacity duration-500"></div>
              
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
                    <div className="inline-flex items-center gap-1.5 bg-success/10 text-success px-2.5 py-0.5 rounded-pill font-body text-caption font-semibold mb-sm">
                      <CheckCircle className="w-3.5 h-3.5" aria-hidden="true" />
                      ATS scorecard ready
                    </div>
                  )}
                  <h2 className="app-section-title mb-sm">Resume Suitability</h2>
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
                      to={`/results/${applicantData.applicant_id}`}
                      className="app-btn-secondary app-btn-sm"
                    >
                      Review Scorecard
                    </Link>
                    <Link
                      to="/student/intelligence"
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
                <Link to="/jobs" className="font-body text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline flex items-center gap-0.5">
                  View All <ChevronRight className="w-4 h-4" />
                </Link>
              </div>

              {recommendations.length === 0 ? (
                <div className="surface-card p-lg text-center text-body text-ink-muted">
                  No match recommendations generated yet. Try refreshing or upload a different resume.
                </div>
              ) : (
                <>
                  <div className="flex flex-col gap-sm">
                    {recommendations.slice(0, 10).map(renderRecommendationCard)}
                  </div>
                  <button type="button"
                    onClick={() => navigate('/jobs')}
                    className="w-full py-2 text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline"
                  >
                    See more
                  </button>
                </>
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
                <h3 className="font-display text-title text-ink">Interview Readiness</h3>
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
                Your communication index is climbing! The AI recommends practicing behavioral questions and system scalability concepts.
              </p>
              <button type="button" 
                onClick={() => navigate('/dashboard/interview')}
                className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2"
              >
                <Play className="h-4 w-4 shrink-0 fill-current" /> Start Practice
              </button>
            </div>

            {/* Recent Applications Card */}
            <div className="surface-card p-md flex-1">
              <h3 className="font-display text-title text-ink mb-md">Recent Applications</h3>
              
              {jobApplications.length === 0 ? (
                <div className="text-center py-6 text-caption text-ink-muted">No active applications. Explore jobs to apply.</div>
              ) : (
                <div className="flex flex-col gap-sm">
                  {jobApplications.slice(0, 3).map((app, index) => {
                    const status = app.status || 'applied'
                    let badgeStyle = 'bg-primary-500/10 text-primary-700 dark:text-primary-300'
                    let dotColor = 'bg-primary-600'
                    if (status.toLowerCase() === 'interviewing') {
                      badgeStyle = 'bg-warning/10 text-warning border border-warning/20'
                      dotColor = 'bg-warning'
                    } else if (status.toLowerCase() === 'accepted') {
                      badgeStyle = 'bg-success/10 text-success border border-success/20'
                      dotColor = 'bg-success'
                    } else if (status.toLowerCase() === 'rejected') {
                      badgeStyle = 'bg-surface-sunken text-ink-subtle border border-hairline'
                      dotColor = 'bg-ink-subtle'
                    }

                    return (
                      <div key={app.id || index} className="flex items-center justify-between py-2 border-b border-hairline pb-sm last:border-0 last:pb-0">
                        <div className="flex items-center gap-sm">
                          <div className={`w-2 h-2 rounded-pill ${dotColor}`}></div>
                          <div>
                            <p className="font-body text-caption font-semibold text-ink truncate max-w-[120px]">
                              {app.company || app.job?.company || 'Company'}
                            </p>
                            <p className="text-[11px] text-ink-muted truncate max-w-[120px]">
                              {app.job_title || app.job?.title || 'Job Title'}
                            </p>
                          </div>
                        </div>
                        <span className={`px-2 py-0.5 rounded-pill text-[10px] font-bold uppercase tracking-[0.1em] ${badgeStyle}`}>
                          {status}
                        </span>
                      </div>
                    )
                  })}
                </div>
              )}
              
              <div className="mt-md pt-sm border-t border-hairline text-center">
                <Link to="/jobs" className="font-body text-caption text-primary-600 dark:text-primary-400 hover:underline font-semibold">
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
        onClose={() => setShowUploadForm(false)}
        size="md"
        title="Upload Resume"
      >
        <form onSubmit={handleFileUpload} className="space-y-4">
          {error && (
            <div
              role="alert"
              className="bg-rose-500/10 text-rose-600 dark:text-rose-400 p-3 rounded-card text-caption font-semibold border border-rose-500/20"
            >
              {error}
            </div>
          )}
          <div>
            <label htmlFor="resume-file" className="app-label mb-2 block">Resume File (PDF/DOCX)</label>
            <input 
              id="resume-file"
              type="file" 
              name="resume" 
              required 
              accept=".pdf,.docx"
              className="w-full bg-surface-sunken border border-hairline border-dashed rounded-panel p-6 text-center focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 cursor-pointer text-caption font-medium text-ink-muted transition-colors"
              onChange={(e) => setSelectedResume(e.target.files[0])}
            />
          </div>
          {selectedResume && (
            <div className="text-caption text-success font-semibold flex items-center gap-1.5 bg-success/10 p-2.5 border border-success/20 rounded-card">
              <CheckCircle className="w-4 h-4 text-success" aria-hidden="true" />
              <span>Selected: {selectedResume.name}</span>
            </div>
          )}
          <div className="grid grid-cols-2 gap-4">
            <input name="location" placeholder="Preferred Location" className="app-input" />
            <input name="jee_rank" type="number" placeholder="JEE Rank (Optional)" className="app-input" />
          </div>
          <button 
            type="submit" 
            className="app-btn-primary w-full" 
            disabled={uploadLoading}
            aria-busy={uploadLoading}
          >
            {uploadLoading ? <Spinner className="h-4 w-4" /> : <Upload className="h-4 w-4 shrink-0" aria-hidden="true" />}
            <span>Upload &amp; Process</span>
          </button>
        </form>
      </Modal>

    </div>
  )
}
