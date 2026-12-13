import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, ClipboardCheck, Mic, MessageSquare, Play, Scale, Square, Volume2 } from 'lucide-react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'
import EmptyState from '../../../shared/components/EmptyState'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import StatusBadge from '../../../shared/components/StatusBadge'

const LANGS = [
  { value: 'python', label: 'Python 3' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'cpp', label: 'C++' },
]

// The API's own vocabulary is not the student's: "ready" means graded (the
// debrief is up), not "about to start". Translate it here rather than teaching
// the lobby's readers a session-state enum.
const SESSION_STATE = {
  ready: { label: 'Debrief ready', tone: 'success' },
  evaluating: { label: 'Grading', tone: 'warning' },
  active: { label: 'In progress', tone: 'info' },
  created: { label: 'Not started', tone: 'neutral' },
  abandoned: { label: 'Abandoned', tone: 'neutral' },
}

const EXPECTATIONS = [
  {
    icon: Scale,
    title: 'One problem, on its own clock',
    body: 'You choose the problem. Easy screens run 30 minutes, medium and hard 45.',
  },
  {
    icon: MessageSquare,
    title: 'Spoken, not typed',
    body: 'Talk through the approach — the interviewer probes your reasoning and offers a hint instead of letting you stall.',
  },
  {
    icon: Mic,
    title: 'A coach in the sidebar',
    body: 'Ask the copilot for hints; it never hands you the solution, and the interviewer can see every prompt you send.',
  },
  {
    icon: ClipboardCheck,
    title: 'A debrief worth acting on',
    body: 'Afterwards: rubric scores, the moments that moved them, and a study path. Grading runs when you open the debrief.',
  },
]

function MicMeter({ state, level, db, onStart, onStop, onTestVoice }) {
  const lit = Math.round(level * 8)
  const message =
    state === 'live'
      ? 'Mic active — say something'
      : state === 'denied'
        ? 'Microphone permission denied'
        : state === 'unsupported'
          ? 'Voice not supported in this browser'
          : 'Voice enabled — run a quick check'
  return (
    <div className="rounded-card border border-hairline bg-surface-sunken p-4">
      <div className="flex items-center gap-3">
        <Mic className="h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
        <div className="flex h-4 flex-1 items-center gap-1" aria-hidden="true">
          {Array.from({ length: 8 }, (_, i) => (
            <span
              key={i}
              className={`h-full flex-1 rounded-pill transition-colors ${
                i < lit ? 'bg-primary-500' : 'bg-hairline'
              }`}
            />
          ))}
        </div>
        <span className="w-12 shrink-0 text-right font-mono text-caption tabular-nums text-ink-muted">{db}</span>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <p className="text-caption text-ink-muted">{message}</p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={state === 'live' ? onStop : onStart}
            className="app-btn-secondary app-btn-sm"
          >
            {state === 'live'
              ? <Square className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              : <Play className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            <span>{state === 'live' ? 'Stop Test' : 'Test Mic'}</span>
          </button>
          <button type="button" onClick={onTestVoice} className="app-btn-secondary app-btn-sm">
            <Volume2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Test Voice</span>
          </button>
        </div>
      </div>
    </div>
  )
}

export default function Lobby({ iv, onJoin, jobId = null }) {
  const [language, setLanguage] = useState('python')
  const [problemSlug, setProblemSlug] = useState('rate-limiter')
  const [error, setError] = useState('')
  const [resumable, setResumable] = useState(null)
  const [micTest, setMicTest] = useState('idle')
  const [level, setLevel] = useState(0)
  const [db, setDb] = useState('-- dB')
  const streamRef = useRef(null)
  const ctxRef = useRef(null)
  const rafRef = useRef(0)

  const refreshResumable = useCallback(async () => {
    try {
      const state = await iv.refreshActive()
      setResumable(state && state.status !== 'none' ? state : null)
    } catch {
      setResumable(null)
    }
  }, [iv])

  useEffect(() => {
    void refreshResumable()
    // A job id in the URL means the student arrived through the
    // "Practice for this role" bridge: the backend derives the suggestion
    // from the job's skills, and the label says so.
    void iv.loadProblems(jobId).then((data) => {
      const list = data?.problems || []
      if (data?.suggested_slug) setProblemSlug(data.suggested_slug)
      else if (list.length && !list.some((p) => p.id === problemSlug)) setProblemSlug(list[0].id)
    })
    void iv.refreshHistory()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId])

  const stopMeter = useCallback(() => {
    cancelAnimationFrame(rafRef.current)
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    void ctxRef.current?.close().catch(() => {})
    ctxRef.current = null
    setMicTest('idle')
    setLevel(0)
    setDb('-- dB')
  }, [])

  const startMeter = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicTest('unsupported')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream
      const ctx = new AudioContext()
      ctxRef.current = ctx
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      ctx.createMediaStreamSource(stream).connect(analyser)
      const samples = new Float32Array(analyser.fftSize)
      setMicTest('live')
      const tick = () => {
        analyser.getFloatTimeDomainData(samples)
        let sum = 0
        for (const v of samples) sum += v * v
        const rms = Math.sqrt(sum / samples.length)
        setLevel(Math.min(1, rms * 4))
        setDb(rms > 0.001 ? `${(20 * Math.log10(rms)).toFixed(0)} dB` : '-- dB')
        rafRef.current = requestAnimationFrame(tick)
      }
      rafRef.current = requestAnimationFrame(tick)
    } catch {
      setMicTest('denied')
    }
  }, [])

  useEffect(() => () => stopMeter(), [stopMeter])

  const onJoinClick = async () => {
    setError('')
    try {
      const created = await iv.join(language, problemSlug)
      onJoin?.(created.session_id)
    } catch (err) {
      setError(getApiError(err, 'Could not start the interview. Please try again.'))
    }
  }

  const selectedProblem = iv.problems.find((p) => p.id === problemSlug)

  const onDiscard = async () => {
    if (!resumable?.session_id) return
    try {
      await api.post(`/api/live-interview/${resumable.session_id}/abandon`)
    } catch {
      /* refresh below surfaces the true state either way */
    }
    await refreshResumable()
    void iv.refreshHistory()
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 text-ink">
      <header className="mb-8 border-b border-hairline pb-6">
        <p className="eyebrow mb-2">Practice</p>
        <h1 className="app-page-title flex items-center gap-3">
          <Mic className="text-primary-600 dark:text-primary-400" size={28} aria-hidden="true" />
          Live coding interview
        </h1>
        <p className="app-page-subtitle">
          A spoken technical round against the clock: you solve one problem out loud while an AI
          interviewer follows your reasoning, with a coach you can ask for hints in the sidebar.
        </p>
      </header>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] xl:items-start">
        <section aria-labelledby="setup-heading" className="surface-card p-6 md:p-8">
          <h2 id="setup-heading" className="app-section-title mb-1">Set up your round</h2>
          <p className="mb-6 text-caption text-ink-muted">
            You pick the problem and the language; everything else is spoken.
          </p>

          {resumable && (
            <div
              role="status"
              className="mb-6 rounded-card border border-hairline bg-surface-sunken p-4"
            >
              <p className="text-body text-ink">
                You have an interview in progress
                {resumable.problem?.title ? `: ${resumable.problem.title}` : ''}
                {resumable.status === 'created' ? ' (not started yet)' : ''}.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Link
                  to={`/dashboard/interview/${resumable.session_id}`}
                  className="app-btn-primary app-btn-sm"
                >
                  Resume interview
                  <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                </Link>
                <button
                  type="button"
                  onClick={() => void onDiscard()}
                  className="app-btn-secondary app-btn-sm"
                >
                  Discard
                </button>
              </div>
            </div>
          )}

          <div className="mb-6 flex flex-col gap-4">
            <label className="flex flex-col gap-1.5">
              <span className="app-label">Problem</span>
              <select
                aria-label="Problem"
                value={problemSlug}
                onChange={(e) => setProblemSlug(e.target.value)}
                className="app-input-sm w-full"
              >
                {iv.problems.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title} ({p.difficulty})
                    {iv.suggestedSlug === p.id
                      ? iv.suggestionSource === 'job'
                        ? ' — suggested for this role'
                        : ' — suggested for you'
                      : ''}
                  </option>
                ))}
              </select>
            </label>
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
              <label className="flex flex-col gap-1.5">
                <span className="app-label">Language</span>
                <select
                  aria-label="Programming language"
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  className="app-input-sm w-full"
                >
                  {LANGS.map((l) => (
                    <option key={l.value} value={l.value}>{l.label}</option>
                  ))}
                </select>
              </label>
              {selectedProblem?.duration_sec ? (
                <p className="rounded-card border border-hairline bg-surface-sunken px-4 py-2 text-caption text-ink-muted">
                  <span className="font-semibold text-ink">
                    {Math.round(selectedProblem.duration_sec / 60)} min
                  </span>{' '}
                  on the clock
                </p>
              ) : null}
            </div>
          </div>

          <MicMeter
            state={micTest}
            level={level}
            db={db}
            onStart={() => void startMeter()}
            onStop={stopMeter}
            onTestVoice={() => iv.testVoice()}
          />

          {!iv.executionEnabled && iv.problems.length > 0 && (
            <p className="mt-4 text-caption text-ink-subtle">
              Code execution is not available in this demo yet — the interview runs without a Run
              button.
            </p>
          )}

          {error && (
            <ErrorNotice className="mt-4" message={error} />
          )}

          <div className="mt-6 flex flex-wrap items-center gap-4 border-t border-hairline pt-6">
            <button
              type="button"
              onClick={() => void onJoinClick()}
              className="app-btn-primary"
            >
              Start the interview
              <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
            </button>
            <p className="text-caption text-ink-muted">
              10 credits, charged once — turns and coach prompts are free.
            </p>
          </div>
        </section>

        <aside className="flex flex-col gap-6">
          <section aria-labelledby="expect-heading" className="surface-card p-6">
            <h2 id="expect-heading" className="app-section-title mb-4">What to expect</h2>
            <ul className="flex flex-col gap-4">
              {EXPECTATIONS.map(({ icon: Icon, title, body }) => (
                <li key={title} className="flex items-start gap-3">
                  <Icon
                    className="mt-0.5 h-4 w-4 shrink-0 text-primary-600 dark:text-primary-400"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="text-caption font-semibold text-ink">{title}</p>
                    <p className="mt-0.5 text-caption text-ink-muted">{body}</p>
                  </div>
                </li>
              ))}
            </ul>
          </section>

          <section aria-labelledby="history-heading" className="surface-card p-6">
            <h2 id="history-heading" className="app-section-title mb-4">Recent interviews</h2>
            {iv.history.length === 0 ? (
              <EmptyState
                title="No interviews yet"
                description="Your first round will appear here with its score and debrief."
                className="flex flex-col items-start px-0 py-2 text-left"
              />
            ) : (
              <ul className="flex flex-col divide-y divide-hairline">
                {iv.history.slice(0, 5).map((row) => {
                  const state = SESSION_STATE[row.status] || { label: row.status, tone: 'neutral' }
                  return (
                    <li key={row.session_id} className="py-3 first:pt-0 last:pb-0">
                      <Link
                        to={`/dashboard/interview/results/${row.session_id}`}
                        className="group flex items-start justify-between gap-3"
                      >
                        <span className="text-body text-ink group-hover:text-primary-600 dark:group-hover:text-primary-400">
                          {row.problem_title}
                        </span>
                        <span className="flex shrink-0 items-center gap-2">
                          {row.overall_score != null && (
                            <span className="text-caption font-semibold tabular-nums text-ink">
                              {Math.round(row.overall_score * 100)}%
                            </span>
                          )}
                          <StatusBadge size="xs" tone={state.tone} label={state.label} />
                        </span>
                      </Link>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  )
}
