import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Mic, Play, Square, Volume2 } from 'lucide-react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'

const LANGS = [
  { value: 'python', label: 'Python 3' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'cpp', label: 'C++' },
]

function MicMeter({ state, level, db, onStart, onStop, onTestVoice }) {
  const lit = Math.round(level * 8)
  return (
    <>
      <div className="flex items-center gap-md bg-canvas border border-hairline rounded px-md py-sm">
        <Mic size={18} className="text-primary shrink-0" aria-hidden="true" />
        <div className="flex-1 flex items-center gap-xs h-4" aria-hidden="true">
          {Array.from({ length: 8 }, (_, i) => (
            <div
              key={i}
              className={`h-full flex-1 rounded-xs transition-colors ${i < lit ? 'bg-primary/80' : 'bg-surface-raised'}`}
            />
          ))}
        </div>
        <span className="font-mono text-caption text-ink-muted tabular-nums w-12 text-right">{db}</span>
      </div>
      <div className="flex items-center justify-between gap-md flex-wrap">
        <span className="font-body text-caption text-ink-muted">
          {state === 'live'
            ? 'Mic active — say something'
            : state === 'denied'
              ? 'Microphone permission denied'
              : state === 'unsupported'
                ? 'Voice not supported in this browser'
                : 'Voice enabled — run a quick check'}
        </span>
        <div className="flex items-center gap-sm">
          <button
            type="button"
            onClick={state === 'live' ? onStop : onStart}
            className={`inline-flex items-center gap-xs px-sm py-xs rounded border font-body text-caption transition-colors ${
              state === 'live'
                ? 'bg-surface-raised border-interactive-purple/60 text-interactive-purple'
                : 'bg-surface-raised border-hairline text-ink hover:bg-surface-overlay'
            }`}
          >
            {state === 'live' ? <Square size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
            <span>{state === 'live' ? 'Stop Test' : 'Test Mic'}</span>
          </button>
          <button
            type="button"
            onClick={onTestVoice}
            className="inline-flex items-center gap-xs px-sm py-xs rounded-sm border bg-surface-raised border-hairline text-ink font-body text-caption hover:bg-surface-overlay transition-colors"
          >
            <Volume2 size={14} aria-hidden="true" />
            <span>Test Voice</span>
          </button>
        </div>
      </div>
    </>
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
    <main className="min-h-screen flex items-center justify-center p-xl bg-canvas">
      <section className="w-full max-w-lg bg-surface-raised border border-hairline rounded-lg p-xl flex flex-col gap-xl shadow-soft">
        <header className="flex flex-col gap-sm">
          <div className="flex items-center justify-between gap-md">
            <span className="font-body text-caption text-ink-muted uppercase tracking-wider">
              Technical Assessment
            </span>
          </div>
          <h1 className="font-display text-title-lg text-ink">Live coding interview</h1>
          <p className="font-body text-body text-ink-muted">
            A 45-minute spoken technical round: solve a coding problem live with an AI
            interviewer, with an AI assistant visible to them in the sidebar.
          </p>
        </header>

        {resumable && (
          <div className="border border-hairline bg-canvas rounded p-md flex flex-col gap-sm" role="status">
            <p className="font-body text-body text-ink">
              You have an interview in progress
              {resumable.problem?.title ? `: ${resumable.problem.title}` : ''}
              {resumable.status === 'created' ? ' (not started yet)' : ''}.
            </p>
            <div className="flex items-center gap-sm flex-wrap">
              <Link
                to={`/dashboard/interview/${resumable.session_id}`}
                className="inline-flex items-center px-md py-sm rounded bg-primary text-white font-body text-body hover:opacity-90 transition-opacity"
              >
                Resume interview
              </Link>
              <button
                type="button"
                onClick={() => void onDiscard()}
                className="px-md py-sm rounded border border-hairline bg-surface-raised text-ink font-body text-body hover:bg-surface-overlay transition-colors"
              >
                Discard
              </button>
            </div>
          </div>
        )}

        <div className="flex flex-col gap-md">
          <label className="flex flex-col gap-xs">
            <span className="font-body text-caption text-ink-muted">Problem</span>
            <select
              aria-label="Problem"
              value={problemSlug}
              onChange={(e) => setProblemSlug(e.target.value)}
              className="rounded border border-hairline bg-canvas px-md py-sm font-body text-body text-ink focus:border-primary focus:outline-none"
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
          <label className="flex flex-col gap-xs">
            <span className="font-body text-caption text-ink-muted">Language</span>
            <select
              aria-label="Programming language"
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              className="rounded border border-hairline bg-canvas px-md py-sm font-body text-body text-ink focus:border-primary focus:outline-none"
            >
              {LANGS.map((l) => (
                <option key={l.value} value={l.value}>{l.label}</option>
              ))}
            </select>
          </label>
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
          <p className="font-body text-caption text-ink-subtle">
            Code execution is not available in this demo yet — the interview runs without a Run button.
          </p>
        )}

        {error && (
          <p role="alert" className="font-body text-body text-error">
            {error}
          </p>
        )}

        <button
          type="button"
          onClick={() => void onJoinClick()}
          className="inline-flex items-center justify-center gap-xs px-lg py-sm rounded bg-primary text-white font-body text-body hover:opacity-90 transition-opacity"
        >
          Join Interview
        </button>
        <p className="font-body text-caption text-ink-subtle">
          Costs 10 credits. Your AI assistant use is visible to the interviewer.
        </p>

        {iv.history.length > 0 && (
          <div className="flex flex-col gap-sm border-t border-hairline pt-md">
            <h2 className="font-display text-title text-ink">Recent interviews</h2>
            <ul className="flex flex-col gap-xs">
              {iv.history.slice(0, 5).map((row) => (
                <li key={row.session_id}>
                  <Link
                    to={`/dashboard/interview/results/${row.session_id}`}
                    className="font-body text-body text-primary hover:underline"
                  >
                    {row.problem_title}
                  </Link>{' '}
                  <span className="font-body text-caption text-ink-muted">
                    — {row.status}
                    {row.overall_score != null ? ` · ${Math.round(row.overall_score * 100)}%` : ''}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
    </main>
  )
}
