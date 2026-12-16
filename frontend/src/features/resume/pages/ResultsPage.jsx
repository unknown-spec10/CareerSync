import { useState, useEffect, useCallback } from 'react'
import { Link, useParams, useLocation, useNavigate } from 'react-router-dom'
import {
  ArrowLeft,
  User,
  Mail,
  Phone,
  GraduationCap,
  Briefcase,
  Award,
  TrendingUp,
  AlertTriangle,
  CheckCircle,
} from 'lucide-react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'
import { translateParseFlags } from '../utils/parseFlags'

export default function ResultsPage() {
  const { applicantId } = useParams()
  const location = useLocation()
  const navigate = useNavigate()
  const [data, setData] = useState(location.state?.parseResult || null)
  const [loading, setLoading] = useState(!data)
  const [error, setError] = useState(null)

  // Stable per applicant so the fetch effect below can list it honestly.
  const fetchResults = useCallback(async () => {
    try {
      setLoading(true)
      setError(null)
      // Fixed endpoint: use /api/applicant instead of /api/results
      const response = await api.get(`/api/applicant/${applicantId}`)
      setData(response.data)
    } catch (error) {
      console.error('Error fetching results:', error)
      setError(getApiError(error, 'Failed to load applicant data'))
    } finally {
      setLoading(false)
    }
  }, [applicantId])

  useEffect(() => {
    if (!data && applicantId) {
      // Fetch data if not provided via navigation state
      fetchResults()
    }
  }, [applicantId, data, fetchResults])

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="w-16 h-16 border-4 border-primary-500 border-t-transparent rounded-pill animate-spin mx-auto mb-4"></div>
          <p className="text-ink-muted">Loading results...</p>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex items-center justify-center py-16">
        <div role="alert" className="surface-card p-6 max-w-md w-full">
          <div className="flex items-center space-x-3 text-error-ink mb-4">
            <AlertTriangle className="w-8 h-8 shrink-0" aria-hidden="true" />
            <h2 className="font-display text-title font-semibold text-error-ink">
              Error Loading Results
            </h2>
          </div>
          <p className="text-ink-muted mb-5">{error}</p>
          <div className="flex flex-wrap gap-3">
            <button
              type="button"
              onClick={fetchResults}
              className="app-btn-primary app-btn-sm"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => navigate('/student/dashboard')}
              className="app-btn-secondary app-btn-sm"
            >
              Back to Dashboard
            </button>
          </div>
        </div>
      </div>
    )
  }

  const parsed = data?.parsed_data || {}
  // Parser schema uses `personal_info`; frontend historically used `personal`.
  // Support both keys and provide sensible fallbacks so student views work.
  const personal = parsed.personal || parsed.personal_info || {}
  const education = parsed.education || []
  const skills = parsed.skills || []
  const experience = parsed.experience || []
  const projects = parsed.projects || []
  // Flags may be returned at top-level or inside parsed_data depending on backend.
  const rawFlags = data?.flags || parsed.flags || data?.parse_flags || []
  const parseNotices = translateParseFlags(rawFlags)
  const needsReview = data?.needs_review || parsed.needs_review || false
  // The applicant read reports `overall_confidence` inside `parsed_data` (and
  // `per_section_confidence` at the top level); it has no `llm_confidence`.
  // The old key is kept only for nav-state payloads from the parse flow. A
  // missing value is "not available" — never a fabricated 0%.
  const rawConfidence =
    parsed.overall_confidence ??
    data?.overall_confidence ??
    parsed.llm_confidence ??
    data?.llm_confidence ??
    null
  const confidence =
    typeof rawConfidence === 'number' &&
    Number.isFinite(rawConfidence) &&
    rawConfidence >= 0 &&
    rawConfidence <= 1
      ? `${(rawConfidence * 100).toFixed(0)}%`
      : null

  return (
    <div className="relative pb-8">
      <div className="mx-auto w-full max-w-container-max">
        {/* Header */}
        <div className="mb-8">
          <button
            type="button"
            onClick={() => navigate('/student/dashboard')}
            className="mb-4 inline-flex items-center gap-2 text-caption font-semibold text-ink-muted transition-colors hover:text-ink"
          >
            <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Back to Dashboard</span>
          </button>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h1 className="app-page-title">Resume Analysis Results</h1>
            <Link
              to="/student/profile#resume"
              className="app-btn-primary app-btn-sm inline-flex items-center gap-2"
            >
              <Award className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>View ATS Scorecard</span>
            </Link>
          </div>
        </div>

        {/* Parse Notices Display */}
        {(parseNotices.length > 0 || needsReview) && (
          <div className="rounded-card bg-warning/10 border border-warning/25 p-6 mb-8">
            <div className="flex items-start space-x-3">
              <AlertTriangle
                className="w-6 h-6 text-warning-ink flex-shrink-0 mt-1"
                aria-hidden="true"
              />
              <div className="flex-1">
                <h3 className="font-semibold text-warning-ink mb-2">
                  Resume Parse Notices
                </h3>
                {parseNotices.length > 0 && (
                  <ul className="space-y-1.5">
                    {parseNotices.map((notice, idx) => (
                      <li
                        key={idx}
                        className="text-caption text-ink-muted flex items-start space-x-2"
                      >
                        <span className="text-warning-ink mt-0.5">•</span>
                        <span>{notice}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {needsReview && (
                  <p
                    className={`text-caption text-ink-muted italic ${parseNotices.length > 0 ? 'mt-3' : ''}`}
                  >
                    Manual review recommended for accuracy
                  </p>
                )}
                <div className="mt-4">
                  <Link
                    to="/student/profile?edit=true"
                    className="app-btn-primary app-btn-sm inline-flex items-center"
                  >
                    Fix Issues in Profile
                  </Link>
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Left Column - Personal & Education — sticky rail on lg+ (static below lg where the layout stacks) */}
          <div className="lg:col-span-1 space-y-6 lg:sticky lg:top-6 self-start">
            {/* Personal Information */}
            <div className="surface-card p-6">
              <div className="flex items-center space-x-2 mb-4">
                <User className="w-5 h-5 text-primary-600" />
                <h2 className="app-section-title">Personal Information</h2>
              </div>
              <div className="space-y-3">
                <div>
                  <p className="text-caption text-ink-muted">Name</p>
                  <p className="font-medium text-ink">
                    {personal.name || 'N/A'}
                  </p>
                </div>
                {personal.email && (
                  <div className="flex items-center space-x-2">
                    <Mail className="w-4 h-4 text-ink-subtle" />
                    <p className="text-caption text-ink">{personal.email}</p>
                  </div>
                )}
                {personal.phone && (
                  <div className="flex items-center space-x-2">
                    <Phone className="w-4 h-4 text-ink-subtle" />
                    <p className="text-caption text-ink">{personal.phone}</p>
                  </div>
                )}
              </div>
            </div>

            {/* Education */}
            {education.length > 0 && (
              <div className="surface-card p-6">
                <div className="flex items-center space-x-2 mb-4">
                  <GraduationCap className="w-5 h-5 text-primary-600" />
                  <h2 className="app-section-title">Education</h2>
                </div>
                <div className="space-y-4">
                  {education.map((edu, idx) => (
                    <div
                      key={idx}
                      className="pb-4 border-b border-hairline last:border-0 last:pb-0"
                    >
                      <p className="font-medium text-ink">{edu.institution}</p>
                      <p className="text-caption text-ink-muted">
                        {edu.degree}
                      </p>
                      {edu.cgpa && (
                        <div className="flex items-center space-x-2 mt-2">
                          <Award className="w-4 h-4 text-primary-400" />
                          <p className="text-caption text-ink">
                            CGPA: {edu.cgpa}
                          </p>
                        </div>
                      )}
                      {edu.year_start && (
                        <p className="text-caption text-ink-muted mt-1">
                          {edu.year_start} - {edu.year_end || 'Present'}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Confidence Score */}
            <div className="surface-card p-6">
              <div className="flex items-center space-x-2 mb-4">
                <TrendingUp className="w-5 h-5 text-primary-600" />
                <h2 className="app-section-title">Analysis Confidence</h2>
              </div>
              <div className="text-center">
                <div className="font-display text-display-lg font-bold text-primary-400 mb-2">
                  {confidence ?? '—'}
                </div>
                <p className="text-caption text-ink-muted">
                  {confidence ? 'Overall Accuracy' : 'Not available'}
                </p>
              </div>
            </div>
          </div>

          {/* Right Column - Skills, Experience, Projects */}
          <div className="lg:col-span-2 space-y-6">
            {/* Skills */}
            {skills.length > 0 && (
              <div className="surface-card p-6">
                <div className="flex items-center space-x-2 mb-4">
                  <CheckCircle className="w-5 h-5 text-primary-600" />
                  <h2 className="app-section-title">Skills</h2>
                </div>
                <div className="flex flex-wrap gap-2">
                  {skills.map((skill, idx) => (
                    <span
                      key={idx}
                      className="px-3 py-1 bg-surface-sunken border border-hairline rounded-pill text-caption text-ink"
                    >
                      {skill.name}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {/* Experience */}
            {experience.length > 0 && (
              <div className="surface-card p-6">
                <div className="flex items-center space-x-2 mb-4">
                  <Briefcase className="w-5 h-5 text-primary-600" />
                  <h2 className="app-section-title">Experience</h2>
                </div>
                <div className="space-y-4">
                  {experience.map((exp, idx) => (
                    <div
                      key={idx}
                      className="pb-4 border-b border-hairline last:border-0 last:pb-0"
                    >
                      <p className="font-medium text-ink">{exp.title}</p>
                      <p className="text-caption text-ink-muted">
                        {exp.company}
                      </p>
                      <p className="text-caption text-ink-subtle mt-1">
                        {exp.duration}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Projects */}
            {projects.length > 0 && (
              <div className="surface-card p-6">
                <div className="flex items-center space-x-2 mb-4">
                  <Award className="w-5 h-5 text-primary-600" />
                  <h2 className="app-section-title">Projects</h2>
                </div>
                <div className="space-y-4">
                  {projects.map((project, idx) => (
                    <div
                      key={idx}
                      className="pb-4 border-b border-hairline last:border-0 last:pb-0"
                    >
                      <p className="font-medium text-ink">{project.name}</p>
                      <p className="text-caption text-ink-muted mt-1">
                        {project.description}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
