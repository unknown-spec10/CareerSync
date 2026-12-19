import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  Sparkles, Award, TrendingUp, Clock, AlertTriangle, ArrowRight,
  Shield, BrainCircuit, UserCheck, MessageSquare, BookOpen, Layers, CheckCircle,
  RefreshCw, ChevronDown, ChevronUp,
} from 'lucide-react'
import api from '../../../shared/api/api'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import LiveRegion from '../../../shared/components/LiveRegion'
import ProgressBar from '../../../shared/components/ProgressBar'
import { SkeletonStats, SkeletonCard } from '../../../shared/components/SkeletonLoader'
import { getApiError } from '../../../shared/utils/apiError'
import Markdown from '../components/Markdown'

// The four behavioural lenses the backend records for each session.
const PATTERN_ROWS = [
  { key: 'explanation_depth', label: 'Explanation depth', Icon: Layers },
  { key: 'example_coverage', label: 'Example coverage', Icon: UserCheck },
  { key: 'time_pressure', label: 'Time & pressure', Icon: Clock },
  { key: 'context_assumption', label: 'Audience assumptions', Icon: Shield },
]

const STARTER_PROMPTS = [
  'How do I avoid rushing edge cases?',
  'What should I focus on in my next mock interview?',
]

const PRE_MOCK_STARTER_PROMPTS = [
  'What should I review first for my target role?',
  'How do I structure a 45-minute coding interview?',
  'Drill me on a project from my resume',
]

function resolvePracticeLink(practiceLinks, weakness, index) {
  if (!Array.isArray(practiceLinks) || practiceLinks.length === 0) return null
  return practiceLinks.find((item) => item?.weakness === weakness) || practiceLinks[index] || null
}

const MODE_LABELS = {
  coding: 'Coding',
  discussion: 'System Design',
  behavioral: 'Behavioral',
}

function formatModeLabel(mode) {
  if (!mode) return null
  return MODE_LABELS[mode] || mode.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

function formatShortDate(iso) {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function resolveSkillEntries(data) {
  if (Array.isArray(data?.entries) && data.entries.length > 0) {
    return data.entries.filter((entry) => typeof entry?.score === 'number')
  }
  if (Array.isArray(data?.score_history)) {
    return data.score_history
      .filter((score) => typeof score === 'number')
      .map((score) => ({ score }))
  }
  return []
}

function resolveSkillModeBadge(data, entries) {
  const modes = []
  const sources = Array.isArray(data?.modes) && data.modes.length > 0
    ? data.modes
    : entries.map((entry) => entry?.mode).filter(Boolean)
  for (const mode of sources) {
    if (mode && !modes.includes(mode)) modes.push(mode)
  }
  if (modes.length === 0) return null
  if (modes.length > 1) return 'All modes'
  return formatModeLabel(modes[0])
}

function buildPillMeta(entry) {
  const parts = []
  if (entry?.problem_title) parts.push(entry.problem_title)
  const modeLabel = formatModeLabel(entry?.mode)
  if (modeLabel) parts.push(modeLabel)
  const shortDate = formatShortDate(entry?.completed_at)
  if (shortDate) parts.push(shortDate)
  return parts
}

export default function AiGuruPage() {
  const navigate = useNavigate()
  const toast = useToast()

  const [profile, setProfile] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [refreshing, setRefreshing] = useState(false)
  const refreshingRef = useRef(false)

  // Persisted inline coaching chat state.
  const [coachOpen, setCoachOpen] = useState(true)
  const [coachInput, setCoachInput] = useState('')
  const [coachMessages, setCoachMessages] = useState([])
  const [coachBusy, setCoachBusy] = useState(false)
  const [coachAnnouncement, setCoachAnnouncement] = useState('')
  const coachBusyRef = useRef(false)
  const [clearingHistory, setClearingHistory] = useState(false)
  const clearingHistoryRef = useRef(false)

  useEffect(() => {
    fetchAiGuru()
  }, [])

  const fetchAiGuru = async () => {
    try {
      setLoading(true)
      setError(null)
      const res = await api.get('/api/interview/ai-guru')
      const data = res.data
      if (data && data.status === 'generation_failed') {
        setProfile(null)
        setError(data.message || 'AI Guru insights could not be generated right now. Please try again.')
        return
      }
      if (data && data.status !== 'no_sessions') {
        setProfile(data)
      } else {
        setProfile(null)
      }
      try {
        const historyRes = await api.get('/api/interview/ai-guru/coach/messages')
        const saved = historyRes?.data?.messages
        setCoachMessages(Array.isArray(saved) ? saved : [])
      } catch {
        // Keep the page usable if saved thread hydration is transiently unavailable.
      }
    } catch (err) {
      // A failed read is not "no sessions": keep it visible and retryable.
      setError(getApiError(err, 'Failed to fetch AI Guru insights.'))
    } finally {
      setLoading(false)
    }
  }

  const handleRefresh = async () => {
    if (refreshingRef.current) return
    refreshingRef.current = true
    try {
      setRefreshing(true)
      const res = await api.post('/api/interview/ai-guru/refresh')
      const data = res.data
      if (data && data.status !== 'no_sessions') {
        setProfile(data)
        toast.success('AI Guru insights refreshed.')
      }
    } catch (err) {
      toast.error(getApiError(err, 'Could not refresh AI Guru insights right now.'))
    } finally {
      refreshingRef.current = false
      setRefreshing(false)
    }
  }

  const submitCoachQuestion = async (rawQuestion) => {
    const question = (rawQuestion || '').trim()
    if (!question || coachBusyRef.current) return
    coachBusyRef.current = true
    const nextHistory = coachMessages.slice(-6).map(({ role, text }) => ({ role, text }))
    const userMsg = { id: `u-${Date.now()}`, role: 'user', text: question }
    setCoachMessages((prev) => [...prev, userMsg])
    setCoachInput('')
    setCoachBusy(true)
    setCoachAnnouncement('AI Guru is thinking…')
    try {
      const res = await api.post('/api/interview/ai-guru/coach', {
        question,
        history: nextHistory,
      })
      const answer = (res.data?.answer || '').trim()
      if (Array.isArray(res.data?.messages)) {
        setCoachMessages(res.data.messages)
        setCoachAnnouncement(answer)
      } else if (answer) {
        setCoachMessages((prev) => [
          ...prev,
          { id: `a-${Date.now()}`, role: 'assistant', text: answer },
        ])
        setCoachAnnouncement(answer)
      } else {
        setCoachAnnouncement('')
      }
    } catch (err) {
      setCoachMessages((prev) => prev.filter((m) => m.id !== userMsg.id))
      setCoachInput(question)
      setCoachAnnouncement('')
      toast.error(getApiError(err, 'AI Guru could not answer right now.'))
    } finally {
      coachBusyRef.current = false
      setCoachBusy(false)
    }
  }

  const handleClearHistory = async () => {
    if (clearingHistoryRef.current || coachBusyRef.current || coachMessages.length === 0) return
    clearingHistoryRef.current = true
    setClearingHistory(true)
    try {
      await api.delete('/api/interview/ai-guru/coach/messages')
      setCoachMessages([])
      toast.success('Coaching history cleared.')
    } catch (err) {
      toast.error(getApiError(err, 'Could not clear coaching history right now.'))
    } finally {
      clearingHistoryRef.current = false
      setClearingHistory(false)
    }
  }

  const handleCoachSubmit = (event) => {
    event.preventDefault()
    void submitCoachQuestion(coachInput)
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

  const practiceLinks = Array.isArray(profile?.practice_links) ? profile.practice_links : []
  const starterPrompts = profile ? STARTER_PROMPTS : PRE_MOCK_STARTER_PROMPTS

  const coachCard = (
    <section className="surface-card p-6 md:p-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="app-section-title flex items-center gap-2">
          <Sparkles className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
          Ask AI Guru
        </h2>
        <div className="flex items-center gap-3">
          {coachMessages.length > 0 && (
            <button
              type="button"
              onClick={handleClearHistory}
              disabled={coachBusy || clearingHistory}
              className="rounded-card px-2.5 py-1 text-caption font-medium text-ink-muted hover:bg-surface-sunken hover:text-ink transition-colors disabled:opacity-60"
            >
              {clearingHistory ? 'Clearing…' : 'Clear history'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setCoachOpen((open) => !open)}
            aria-expanded={coachOpen}
            aria-controls="ai-guru-coach-panel"
            className="inline-flex items-center gap-1 rounded-card px-2.5 py-1 text-caption font-medium text-ink-muted hover:bg-surface-sunken hover:text-ink transition-colors"
          >
            <span>{coachOpen ? 'Collapse' : 'Expand'}</span>
            {coachOpen ? (
              <ChevronUp className="h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      <LiveRegion message={coachAnnouncement} />

      {coachOpen && (
        <div id="ai-guru-coach-panel" className="mt-4 space-y-4">
          <div
            role="log"
            aria-label="AI Guru conversation"
            aria-live="off"
            className="rounded-card border border-hairline bg-surface-sunken p-4 md:p-5 space-y-4"
          >
            {coachMessages.length === 0 ? (
              <p className="text-caption leading-relaxed text-ink-muted">
                {profile
                  ? 'Ask a follow-up grounded in your mock sessions and latest debrief.'
                  : 'Ask a question grounded in your resume and upcoming interviews.'}
              </p>
            ) : (
              coachMessages.map((msg) => (
                <div
                  key={msg.id}
                  className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                >
                  {msg.role === 'user' ? (
                    <div className="max-w-xl rounded-card bg-primary-600 px-4 py-2.5 text-white">
                      <p className="text-caption leading-relaxed">{msg.text}</p>
                    </div>
                  ) : (
                    <div className="max-w-2xl rounded-card border border-hairline bg-surface-raised px-4 py-3.5 space-y-2">
                      <div className="flex items-center gap-1.5 text-caption font-semibold text-ink">
                        <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                        <span>AI Guru</span>
                      </div>
                      <div className="text-caption leading-relaxed text-ink-muted">
                        <Markdown text={msg.text} />
                      </div>
                    </div>
                  )}
                </div>
              ))
            )}
            {coachBusy && (
              <div className="flex justify-start">
                <div className="rounded-card border border-hairline bg-surface-raised px-4 py-2.5 text-caption text-ink-subtle">
                  AI Guru is thinking…
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            {starterPrompts.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                disabled={coachBusy}
                onClick={() => void submitCoachQuestion(suggestion)}
                className="rounded-pill border border-hairline bg-surface-sunken px-3.5 py-1.5 text-caption text-ink-muted hover:border-primary-600 hover:text-primary-600 dark:hover:border-primary-400 dark:hover:text-primary-400 transition-colors disabled:opacity-60"
              >
                {suggestion}
              </button>
            ))}
          </div>

          <form
            onSubmit={handleCoachSubmit}
            className="flex flex-col gap-3 sm:flex-row sm:items-center"
          >
            <input
              type="text"
              value={coachInput}
              onChange={(e) => {
                if (!coachBusy) setCoachInput(e.target.value)
              }}
              readOnly={coachBusy}
              aria-busy={coachBusy}
              aria-label="Ask AI Guru a follow-up question"
              placeholder={
                profile
                  ? 'Ask a follow-up about your interview habits...'
                  : 'Ask a question about your resume or upcoming interviews...'
              }
              className={`app-input flex-1 ${coachBusy ? 'opacity-60' : ''}`}
            />
            <button
              type="submit"
              disabled={coachBusy || !coachInput.trim()}
              className="app-btn-primary shrink-0 px-6"
            >
              {coachBusy ? 'Asking…' : 'Ask'}
            </button>
          </form>
        </div>
      )}
    </section>
  )

  return (
    <div className="relative pb-8">
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />

      <div className="mx-auto max-w-5xl">
        <header className="mb-8 flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="eyebrow mb-2">Interview intelligence</p>
            <h1 className="app-page-title">AI Guru</h1>
            <p className="app-page-subtitle">
              {profile
                ? 'How you interview, learned from your own mock sessions — not from a score alone.'
                : 'Prep with AI Guru using your resume now, and unlock deeper session insights after your first mock.'}
            </p>
          </div>
          {profile && (
            <div className="flex flex-wrap items-center gap-3">
              {Number(profile.sessions_count) > 0 && (
                <div className="flex items-center gap-3 rounded-card border border-hairline bg-surface-raised px-4 py-2.5">
                  <Award className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                  <div>
                    <p className="text-overline uppercase text-ink-subtle">Sessions analyzed</p>
                    <p className="font-display text-title font-bold tabular-nums text-ink">{profile.sessions_count}</p>
                  </div>
                </div>
              )}
              <button
                type="button"
                onClick={handleRefresh}
                disabled={refreshing}
                className="app-btn-secondary inline-flex items-center gap-2"
              >
                <RefreshCw
                  className={`h-4 w-4 shrink-0 ${refreshing ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{refreshing ? 'Refreshing…' : 'Refresh insights'}</span>
              </button>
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
          <div className="flex flex-col gap-6">
            <section className="flex flex-col gap-4 rounded-panel border border-dashed border-hairline-strong bg-surface-raised p-5 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-4 sm:items-center">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-card bg-primary-500/10 text-primary-600 dark:text-primary-400">
                  <BrainCircuit className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="space-y-0.5">
                  <h2 className="text-body font-semibold text-ink">Unlock full session insights</h2>
                  <p className="text-caption leading-relaxed text-ink-muted">
                    Completing a mock interview adds persona analysis, strengths, and skill trajectories.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => navigate('/dashboard/interview')}
                className="app-btn-primary inline-flex shrink-0 items-center justify-center gap-2"
              >
                <span>Start your first mock session</span>
                <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
              </button>
            </section>

            {coachCard}
          </div>
        ) : (
          <div className="flex flex-col gap-6">
            {/* Persona */}
            <section className="surface-card p-6 md:p-8">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <h2 className="app-section-title flex items-center gap-2">
                  <Sparkles className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                  Persona analysis
                </h2>
                {profile.last_updated && (
                  <p className="flex items-center gap-1.5 font-mono text-caption text-ink-subtle">
                    <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    Last analyzed {new Date(profile.last_updated).toLocaleDateString()}
                  </p>
                )}
              </div>
              <p className="max-w-3xl text-body leading-relaxed text-ink">
                {profile.summary || 'No written summary was produced for these sessions.'}
              </p>
            </section>

            {/* Inline collapsible Ask AI Guru coaching card */}
            {coachCard}

            {/* Strengths & improvement areas */}
            <section className="surface-card p-6 md:p-8">
              <h2 className="app-section-title mb-5">Strengths &amp; Improvement areas</h2>
              <div className="grid gap-6 md:grid-cols-2">
                <div className="space-y-3">
                  <h3 className="flex items-center gap-2 border-b border-hairline pb-2 text-caption font-semibold uppercase tracking-[0.12em] text-success-ink">
                    <CheckCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                    Strengths
                  </h3>
                  <ul className="flex flex-col gap-2.5">
                    {profile.strengths?.length ? (
                      profile.strengths.map((strength, index) => (
                        <li
                          key={index}
                          className="flex items-start gap-2.5 rounded-card border border-success/20 bg-success/10 p-3 text-caption leading-relaxed text-ink"
                        >
                          <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-success-ink" aria-hidden="true" />
                          <span>{strength}</span>
                        </li>
                      ))
                    ) : (
                      <li className="text-caption italic text-ink-subtle">No strengths were listed for these sessions.</li>
                    )}
                  </ul>
                </div>
                <div className="space-y-3">
                  <h3 className="flex items-center gap-2 border-b border-hairline pb-2 text-caption font-semibold uppercase tracking-[0.12em] text-warning-ink">
                    <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                    Improvement areas
                  </h3>
                  <ul className="flex flex-col gap-2.5">
                    {profile.weaknesses?.length ? (
                      profile.weaknesses.map((weakness, index) => {
                        const practiceLink = resolvePracticeLink(practiceLinks, weakness, index)
                        return (
                          <li
                            key={index}
                            className="flex items-start justify-between gap-3 rounded-card border border-warning/25 bg-warning/10 p-3 text-caption leading-relaxed text-ink"
                          >
                            <div className="flex items-start gap-2.5 min-w-0">
                              <TrendingUp className="mt-0.5 h-4 w-4 shrink-0 text-warning-ink" aria-hidden="true" />
                              <span>{weakness}</span>
                            </div>
                            {practiceLink?.url && (
                              <Link
                                to={practiceLink.url}
                                title={`Practice: ${practiceLink.problem_title}`}
                                className="shrink-0 whitespace-nowrap font-semibold text-primary-600 hover:text-primary-700 hover:underline dark:text-primary-400 dark:hover:text-primary-300"
                              >
                                Practice now →
                              </Link>
                            )}
                          </li>
                        )
                      })
                    ) : (
                      <li className="text-caption italic text-ink-subtle">No improvement areas were listed for these sessions.</li>
                    )}
                  </ul>
                </div>
              </div>
            </section>

            {/* Interview patterns */}
            <section className="surface-card p-6 md:p-8">
              <h2 className="app-section-title mb-6 flex items-center gap-2">
                <MessageSquare className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                Interview patterns
              </h2>
              <dl className="divide-y divide-hairline">
                {PATTERN_ROWS.map(({ key, label, Icon }) => (
                  <div
                    key={key}
                    className="grid gap-1 py-4 first:pt-0 last:pb-0 sm:grid-cols-[14rem_1fr] sm:items-start sm:gap-6"
                  >
                    <dt className="flex items-center gap-2 text-caption font-semibold text-ink">
                      <Icon className="h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                      {label}
                    </dt>
                    <dd className="text-caption leading-relaxed text-ink-muted">
                      {profile.answer_patterns?.[key] || 'No pattern recorded for this area yet.'}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>

            {/* Readiness */}
            <section className="surface-card p-6 md:p-8">
              <h2 className="app-section-title mb-5 flex items-center gap-2">
                <TrendingUp className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                Role readiness
              </h2>
              {profile.role_readiness ? (
                <>
                  <div className="grid gap-5 sm:grid-cols-3">
                    {[
                      { label: 'Junior roles', value: profile.role_readiness.junior || 0 },
                      { label: 'Mid-level roles', value: profile.role_readiness.mid_level || 0 },
                      { label: 'Senior roles', value: profile.role_readiness.senior || 0 },
                    ].map(({ label, value }) => (
                      <div key={label}>
                        <div className="mb-1.5 flex items-baseline justify-between">
                          <span className="text-caption text-ink-muted">{label}</span>
                          <span className="text-caption font-semibold tabular-nums text-ink">{value}%</span>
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
                      <p className="mb-1 text-overline uppercase text-ink-subtle">AI verdict</p>
                      <p className="max-w-3xl text-caption leading-relaxed text-ink-muted">{profile.role_readiness.verdict}</p>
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
              <div className="mb-5 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                <h2 className="app-section-title flex items-center gap-2">
                  <BookOpen className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                  Skill trajectories
                </h2>
                {Object.values(profile.technical_skills || {}).some((data) =>
                  resolveSkillEntries(data).some((entry) => Boolean(entry?.url))
                ) && (
                  <p className="text-caption text-ink-subtle">
                    Click any score to open its exact session debrief
                  </p>
                )}
              </div>
              {Object.keys(profile.technical_skills || {}).length > 0 ? (
                <div className="grid gap-5 md:grid-cols-2">
                  {Object.entries(profile.technical_skills).map(([skill, data]) => {
                    const label = data.level || 'Good'
                    const tone = label === 'Strong'
                      ? 'border-success/25 bg-success/10 text-success-ink'
                      : label === 'Moderate'
                        ? 'border-warning/25 bg-warning/10 text-warning-ink'
                        : label === 'Needs Work' || label === 'Weak'
                          ? 'border-error/25 bg-error/10 text-error-ink'
                          : 'border-primary-500/25 bg-primary-500/10 text-primary-700 dark:text-primary-300'
                    const entries = resolveSkillEntries(data)
                    const modeBadge = resolveSkillModeBadge(data, entries)

                    return (
                      <article
                        key={skill}
                        className="rounded-card border border-hairline bg-surface-sunken/60 p-4 space-y-2.5"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-caption font-semibold text-ink">{skill}</h3>
                            {modeBadge && (
                              <span className="rounded-pill border border-hairline bg-surface-raised px-2.5 py-0.5 text-overline font-medium text-ink-muted">
                                {modeBadge}
                              </span>
                            )}
                          </div>
                          <span className={`shrink-0 rounded-pill border px-2.5 py-0.5 text-overline font-semibold ${tone}`}>
                            {label}
                          </span>
                        </div>
                        {entries.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            {entries.map((entry, index) => {
                              const pct = `${Math.round(entry.score * 100)}%`
                              const metaParts = buildPillMeta(entry)
                              const titleText = metaParts.length > 0
                                ? `${metaParts.join(' · ')} · Open debrief`
                                : 'Open session debrief'
                              const popoverAlign = index === 0
                                ? 'left-0'
                                : 'left-1/2 -translate-x-1/2'
                              const caretAlign = index === 0
                                ? 'left-5'
                                : 'left-1/2 -translate-x-1/2'

                              return (
                                <span
                                  key={entry.session_id ? `${entry.session_id}-${index}` : index}
                                  className="flex items-center gap-1.5"
                                >
                                  {index > 0 && (
                                    <span className="text-caption text-ink-subtle" aria-hidden="true">→</span>
                                  )}
                                  {entry.url ? (
                                    <span className="group/pill relative inline-flex">
                                      <Link
                                        to={entry.url}
                                        title={titleText}
                                        className="rounded-pill border border-hairline bg-surface-raised px-2.5 py-0.5 font-mono text-caption font-semibold tabular-nums text-ink hover:border-primary-600 hover:text-primary-600 focus-visible:border-primary-600 focus-visible:text-primary-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 dark:hover:border-primary-400 dark:hover:text-primary-400 transition-colors"
                                      >
                                        {pct}
                                      </Link>
                                      <span
                                        role="tooltip"
                                        className={`pointer-events-none invisible absolute bottom-full ${popoverAlign} z-20 mb-2 w-max max-w-xs rounded-card border border-hairline bg-surface-raised px-3 py-1.5 text-caption text-ink opacity-0 shadow-md transition-opacity duration-150 group-hover/pill:visible group-hover/pill:opacity-100 group-focus-within/pill:visible group-focus-within/pill:opacity-100`}
                                      >
                                        <span className="whitespace-nowrap">
                                          {metaParts.length > 0 ? `${metaParts.join(' · ')} · ` : ''}
                                          <span className="font-medium text-primary-600 dark:text-primary-400">Open debrief</span>
                                        </span>
                                        <span
                                          aria-hidden="true"
                                          className={`absolute top-full ${caretAlign} -mt-1 h-2 w-2 rotate-45 border-b border-r border-hairline bg-surface-raised`}
                                        />
                                      </span>
                                    </span>
                                  ) : (
                                    <span className="rounded-pill border border-hairline bg-surface-raised/70 px-2.5 py-0.5 font-mono text-caption font-semibold tabular-nums text-ink-muted">
                                      {pct}
                                    </span>
                                  )}
                                </span>
                              )
                            })}
                          </div>
                        )}
                        {data.trend_summary && (
                          <p className="text-caption leading-relaxed text-ink-muted">{data.trend_summary}</p>
                        )}
                      </article>
                    )
                  })}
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
