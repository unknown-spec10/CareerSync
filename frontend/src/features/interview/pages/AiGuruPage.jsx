import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Sparkles,
  Award,
  TrendingUp,
  Clock,
  AlertTriangle,
  ArrowRight,
  Shield,
  BrainCircuit,
  UserCheck,
  MessageSquare,
  Zap,
  BookOpen,
  Layers,
  CheckCircle,
} from 'lucide-react'
import api from '../../../shared/api/api'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import ProgressBar from '../../../shared/components/ProgressBar'
import {
  SkeletonStats,
  SkeletonCard,
} from '../../../shared/components/SkeletonLoader'
import { getApiError } from '../../../shared/utils/apiError'

// The four behavioural lenses the backend records for each session.
const PATTERN_ROWS = [
  { key: 'explanation_depth', label: 'Explanation depth', Icon: Layers },
  { key: 'example_coverage', label: 'Example coverage', Icon: UserCheck },
  { key: 'time_pressure', label: 'Time & pressure', Icon: Clock },
  { key: 'context_assumption', label: 'Audience assumptions', Icon: Shield },
]

export default function AiGuruPage() {
  const navigate = useNavigate()
  const toast = useToast()

  const [profile, setProfile] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  useEffect(() => {
    fetchAiGuru()
  }, [])

  const fetchAiGuru = async () => {
    try {
      setLoading(true)
      setError(null)
      const res = await api.get('/api/interview/ai-guru')
      if (res.data && res.data.status !== 'no_sessions') {
        setProfile(res.data)
      } else {
        setProfile(null)
      }
    } catch (err) {
      // A failed read is not "no sessions": keep it visible and retryable.
      setError(getApiError(err, 'Failed to fetch AI Guru insights.'))
    } finally {
      setLoading(false)
    }
  }

  if (loading) {
    return (
      <div className="relative py-8">
        <div className="mx-auto max-w-5xl py-8 space-y-6">
          <div className="h-12 w-1/3 bg-surface-sunken animate-pulse rounded-card" />
          <SkeletonStats />
          <SkeletonCard />
        </div>
      </div>
    )
  }

  return (
    <div className="relative pb-8">
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />

      <div className="mx-auto max-w-5xl">
        <header className="mb-8 flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="eyebrow mb-2">Interview intelligence</p>
            <h1 className="app-page-title">AI Guru</h1>
            <p className="app-page-subtitle">
              How you interview, learned from your own mock sessions — not from
              a score alone.
            </p>
          </div>
          {profile && Number(profile.sessions_count) > 0 && (
            <div className="flex items-center gap-3 rounded-card border border-hairline bg-surface-raised px-4 py-3">
              <Award
                className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400"
                aria-hidden="true"
              />
              <div>
                <p className="text-overline uppercase text-ink-subtle">
                  Sessions analyzed
                </p>
                <p className="font-display text-title font-bold tabular-nums text-ink">
                  {profile.sessions_count}
                </p>
              </div>
            </div>
          )}
        </header>

        {error && !profile ? (
          <ErrorNotice
            className="mx-auto my-8 max-w-2xl"
            title="AI Guru insights could not be loaded"
            message={error}
            onRetry={fetchAiGuru}
          />
        ) : !profile ? (
          <section className="mx-auto my-8 max-w-xl rounded-panel border border-dashed border-hairline-strong bg-surface-raised p-10 text-center">
            <BrainCircuit
              className="mx-auto mb-4 h-12 w-12 text-primary-500/60"
              aria-hidden="true"
            />
            <h2 className="text-title text-ink">Unlock your AI Guru</h2>
            <p className="mx-auto mt-2 max-w-md text-caption leading-relaxed text-ink-muted">
              Complete a mock interview and AI Guru builds a living analysis of
              how you explain concepts, handle pressure, and work with AI — from
              your own sessions.
            </p>
            <button
              type="button"
              onClick={() => navigate('/dashboard/interview')}
              className="app-btn-primary mt-6 inline-flex items-center justify-center gap-2"
            >
              <Zap className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Start your first mock session</span>
              <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
            </button>
          </section>
        ) : (
          <div className="flex flex-col gap-6">
            {/* Persona */}
            <section className="surface-card p-6 md:p-8">
              <h2 className="app-section-title mb-4 flex items-center gap-2">
                <Sparkles
                  className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400"
                  aria-hidden="true"
                />
                Persona analysis
              </h2>
              <p className="max-w-3xl text-body leading-relaxed text-ink">
                {profile.summary ||
                  'No written summary was produced for these sessions.'}
              </p>
              {profile.last_updated && (
                <p className="mt-4 flex items-center gap-1.5 text-caption text-ink-subtle">
                  <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Last analyzed{' '}
                  {new Date(profile.last_updated).toLocaleString()}
                </p>
              )}
            </section>

            {/* Interview patterns */}
            <section className="surface-card p-6 md:p-8">
              <h2 className="app-section-title mb-6 flex items-center gap-2">
                <MessageSquare
                  className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400"
                  aria-hidden="true"
                />
                Interview patterns
              </h2>
              <dl className="divide-y divide-hairline">
                {PATTERN_ROWS.map(({ key, label, Icon }) => (
                  <div
                    key={key}
                    className="grid gap-1 py-4 first:pt-0 last:pb-0 sm:grid-cols-[14rem_1fr] sm:items-start sm:gap-6"
                  >
                    <dt className="flex items-center gap-2 text-caption font-semibold text-ink">
                      <Icon
                        className="h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400"
                        aria-hidden="true"
                      />
                      {label}
                    </dt>
                    <dd className="text-caption leading-relaxed text-ink-muted">
                      {profile.answer_patterns?.[key] ||
                        'No pattern recorded for this area yet.'}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>

            {/* Strengths & improvement areas */}
            <section className="surface-card p-6 md:p-8">
              <div className="grid gap-8 md:grid-cols-2">
                <div>
                  <h2 className="mb-3 flex items-center gap-2 text-caption font-semibold uppercase tracking-[0.12em] text-success-ink">
                    <CheckCircle
                      className="h-4 w-4 shrink-0"
                      aria-hidden="true"
                    />
                    Strengths
                  </h2>
                  <ul className="flex flex-col gap-2">
                    {profile.strengths?.length ? (
                      profile.strengths.map((strength, index) => (
                        <li
                          key={index}
                          className="flex items-start gap-2 text-caption leading-relaxed text-ink-muted"
                        >
                          <span
                            className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-pill bg-success"
                            aria-hidden="true"
                          />
                          <span>{strength}</span>
                        </li>
                      ))
                    ) : (
                      <li className="text-caption italic text-ink-subtle">
                        No strengths were listed for these sessions.
                      </li>
                    )}
                  </ul>
                </div>
                <div className="md:border-l md:border-hairline md:pl-8">
                  <h2 className="mb-3 flex items-center gap-2 text-caption font-semibold uppercase tracking-[0.12em] text-warning-ink">
                    <AlertTriangle
                      className="h-4 w-4 shrink-0"
                      aria-hidden="true"
                    />
                    Improvement areas
                  </h2>
                  <ul className="flex flex-col gap-2">
                    {profile.weaknesses?.length ? (
                      profile.weaknesses.map((weakness, index) => (
                        <li
                          key={index}
                          className="flex items-start gap-2 text-caption leading-relaxed text-ink-muted"
                        >
                          <span
                            className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-pill bg-warning"
                            aria-hidden="true"
                          />
                          <span>{weakness}</span>
                        </li>
                      ))
                    ) : (
                      <li className="text-caption italic text-ink-subtle">
                        No improvement areas were listed for these sessions.
                      </li>
                    )}
                  </ul>
                </div>
              </div>
            </section>

            {/* Readiness */}
            <section className="surface-card p-6 md:p-8">
              <h2 className="app-section-title mb-5 flex items-center gap-2">
                <TrendingUp
                  className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400"
                  aria-hidden="true"
                />
                Role readiness
              </h2>
              {profile.role_readiness ? (
                <>
                  <div className="grid gap-5 sm:grid-cols-3">
                    {[
                      {
                        label: 'Junior roles',
                        value: profile.role_readiness.junior || 0,
                      },
                      {
                        label: 'Mid-level roles',
                        value: profile.role_readiness.mid_level || 0,
                      },
                      {
                        label: 'Senior roles',
                        value: profile.role_readiness.senior || 0,
                      },
                    ].map(({ label, value }) => (
                      <div key={label}>
                        <div className="mb-1.5 flex items-baseline justify-between">
                          <span className="text-caption text-ink-muted">
                            {label}
                          </span>
                          <span className="text-caption font-semibold tabular-nums text-ink">
                            {value}%
                          </span>
                        </div>
                        <ProgressBar
                          value={value}
                          label={label}
                          className="h-2 w-full overflow-hidden rounded-pill bg-surface-sunken"
                          barClassName="h-full rounded-pill bg-primary-600 transition-[width] duration-700 dark:bg-primary-500"
                        />
                      </div>
                    ))}
                  </div>
                  {profile.role_readiness.verdict && (
                    <div className="mt-6 border-t border-hairline pt-4">
                      <p className="mb-1 text-overline uppercase text-ink-subtle">
                        AI verdict
                      </p>
                      <p className="max-w-3xl text-caption leading-relaxed text-ink-muted">
                        {profile.role_readiness.verdict}
                      </p>
                    </div>
                  )}
                </>
              ) : (
                <p className="text-caption italic text-ink-subtle">
                  No role-readiness estimate was produced for these sessions.
                </p>
              )}
            </section>

            {/* Skill trajectories */}
            <section className="surface-card p-6 md:p-8">
              <h2 className="app-section-title mb-5 flex items-center gap-2">
                <BookOpen
                  className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400"
                  aria-hidden="true"
                />
                Skill trajectories
              </h2>
              {Object.keys(profile.technical_skills || {}).length > 0 ? (
                <div className="grid gap-x-10 gap-y-6 md:grid-cols-2">
                  {Object.entries(profile.technical_skills).map(
                    ([skill, data]) => {
                      const label = data.level || 'Good'
                      const tone =
                        label === 'Strong'
                          ? 'border-success/25 bg-success/10 text-success-ink'
                          : label === 'Moderate'
                            ? 'border-warning/25 bg-warning/10 text-warning-ink'
                            : label === 'Needs Work' || label === 'Weak'
                              ? 'border-error/25 bg-error/10 text-error-ink'
                              : 'border-primary-500/25 bg-primary-500/10 text-primary-700 dark:text-primary-300'

                      return (
                        <div key={skill}>
                          <div className="flex items-start justify-between gap-3">
                            <p className="text-caption font-semibold text-ink">
                              {skill}
                            </p>
                            <span
                              className={`shrink-0 rounded-pill border px-2 py-0.5 text-overline font-semibold ${tone}`}
                            >
                              {label}
                            </span>
                          </div>
                          {data.score_history?.length > 0 && (
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              {data.score_history.map((score, index) => (
                                <span
                                  key={index}
                                  className="flex items-center gap-1.5"
                                >
                                  {index > 0 && (
                                    <span
                                      className="text-caption text-ink-subtle"
                                      aria-hidden="true"
                                    >
                                      →
                                    </span>
                                  )}
                                  <span className="rounded-card border border-hairline bg-surface-sunken px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-ink">
                                    {Math.round(score * 100)}%
                                  </span>
                                </span>
                              ))}
                            </div>
                          )}
                          {data.trend_summary && (
                            <p className="mt-2 text-caption leading-relaxed text-ink-muted">
                              {data.trend_summary}
                            </p>
                          )}
                        </div>
                      )
                    },
                  )}
                </div>
              ) : (
                <p className="text-caption italic text-ink-subtle">
                  No skill trajectories were recorded for these sessions.
                </p>
              )}
            </section>
          </div>
        )}
      </div>
    </div>
  )
}
