import { useEffect, useRef, useState } from 'react'
import { Link, useInRouterContext } from 'react-router-dom'
import { AlertTriangle, ArrowLeft, ArrowRight, Ban, Clock, RefreshCw } from 'lucide-react'
import api from '../../../shared/api/api'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import Heading from '../../../shared/components/Heading'
import { getApiError } from '../../../shared/utils/apiError'
import { LIVE_BASE } from '../utils/interviewConfig'

// Inline grading inside GET /debrief can take up to ~2 provider calls
// (120s each server-side); the axios default (60s) would abort the first
// grading poll mid-flight. 130s covers one grading attempt comfortably.
const DEBRIEF_POLL_TIMEOUT_MS = 130_000
const MAX_POLL_DURATION_MS = 180_000
// Transient 4xx responses still deserve a retry; other 4xx responses are
// terminal. A 401 is owned by the shared API interceptor (hard redirect to
// /login), so it is handled separately instead of rendering a duplicate screen.
const RETRYABLE_HTTP_STATUSES = new Set([408, 409, 425, 429])

function isTerminalHttpStatus(status) {
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    !RETRYABLE_HTTP_STATUSES.has(status)
  )
}

function unavailableCopy(status, detail) {
  if (status === 404) {
    return {
      title: 'Interview session not found',
      body: 'This interview link does not match an existing session. It may have been removed or the URL may be incomplete.',
    }
  }
  if (status === 403) {
    return {
      title: 'You don’t have access to this debrief',
      body: 'This interview session belongs to another account, so its results can’t be viewed here.',
    }
  }
  return {
    title: 'Unable to load this debrief',
    body: detail || 'This interview link is invalid and cannot be loaded.',
  }
}

function SafeLink({ to, className, children }) {
  const inRouter = useInRouterContext()
  if (inRouter) {
    return (
      <Link to={to} className={className}>
        {children}
      </Link>
    )
  }
  return (
    <a href={to} className={className}>
      {children}
    </a>
  )
}

function BackToLobbyLink({ variant = 'secondary' }) {
  const cls = variant === 'primary' ? 'app-btn-primary app-btn-sm' : 'app-btn-secondary app-btn-sm'
  return (
    <SafeLink to="/dashboard/interview" className={cls}>
      <ArrowLeft size={16} aria-hidden="true" />
      <span>Back to Interview Prep</span>
    </SafeLink>
  )
}

/**
 * Sequential debrief polling: the next 1.5s tick is scheduled only after
 * the prior response settles (never a blind setInterval), so a slow inline
 * grade cannot stack overlapping polls. PENDING -> keep polling (bounded to
 * 180s); READY -> done; NOT_ENDED / ABANDONED / ERROR -> explicit recovery.
 */
export default function Evaluating({ sid, onReady }) {
  const [phase, setPhase] = useState('pending')
  const [sessionStatus, setSessionStatus] = useState(null)
  const [terminalStatus, setTerminalStatus] = useState(null)
  const [message, setMessage] = useState('')
  const [pollError, setPollError] = useState('')
  const [retrying, setRetrying] = useState(false)
  const [pollEpoch, setPollEpoch] = useState(0)
  const timerRef = useRef(null)

  useEffect(() => {
    setPhase('pending')
    setSessionStatus(null)
    setTerminalStatus(null)
    setMessage('')
    setPollError('')
  }, [sid])

  useEffect(() => {
    if (retrying || phase !== 'pending') return
    let alive = true
    const startedAt = Date.now()

    const scheduleNext = (delayMs) => {
      const elapsed = Date.now() - startedAt
      if (elapsed >= MAX_POLL_DURATION_MS) {
        setPhase('timeout')
        return
      }
      const nextDelay = Math.min(delayMs, MAX_POLL_DURATION_MS - elapsed)
      timerRef.current = setTimeout(() => {
        if (!alive) return
        if (Date.now() - startedAt >= MAX_POLL_DURATION_MS) {
          setPhase('timeout')
          return
        }
        void poll()
      }, nextDelay)
    }

    const poll = async () => {
      try {
        const { data } = await api.get(`${LIVE_BASE}/${sid}/debrief`, {
          timeout: DEBRIEF_POLL_TIMEOUT_MS,
          // Sequential manual polling owns its cadence; bypass the read
          // coalescing cache so every tick is a real poll.
          cacheFor: 0,
          signal: undefined,
        })
        if (!alive) return
        setPollError('')
        if (data.status === 'READY') {
          onReady(data)
          return
        }
        if (data.status === 'NOT_ENDED') {
          setSessionStatus(data.session_status ?? null)
          setPhase('not_ended')
          return
        }
        if (data.status === 'ABANDONED') {
          setPhase('abandoned')
          return
        }
        if (data.status === 'ERROR') {
          setMessage(data.message ?? 'Evaluation failed.')
          setPhase('error')
          return
        }
        scheduleNext(1500)
      } catch (err) {
        if (!alive) return
        const status = err?.response?.status ?? err?.status ?? null
        if (status === 401) {
          // The global API interceptor clears the session and redirects to
          // /login; stop polling and let that teardown own the navigation.
          setPollError('Your session has expired. Redirecting to sign in...')
          return
        }
        if (isTerminalHttpStatus(status)) {
          setPollError('')
          setTerminalStatus(status)
          setMessage(getApiError(err, ''))
          setPhase('unavailable')
          return
        }
        setPollError(
          getApiError(err, 'Connection problem while checking the evaluation. Retrying...')
        )
        scheduleNext(2500)
      }
    }
    void poll()
    return () => {
      alive = false
      clearTimeout(timerRef.current)
    }
  }, [sid, onReady, retrying, phase, pollEpoch])

  const onRetry = async () => {
    setRetrying(true)
    try {
      await api.post(`${LIVE_BASE}/${sid}/retry-eval`)
      setMessage('')
      setPhase('pending')
      setPollEpoch((n) => n + 1)
    } catch {
      setMessage('Could not re-trigger evaluation. Please try again.')
      setPhase('error')
    } finally {
      setRetrying(false)
    }
  }

  const onCheckAgain = () => {
    setPhase('pending')
    setPollEpoch((n) => n + 1)
  }

  if (phase === 'not_ended') {
    const isCreated = sessionStatus === 'created'
    return (
      <main className="min-h-screen flex items-center justify-center p-xl bg-canvas">
        <div className="flex flex-col items-center gap-lg text-center max-w-md">
          <Clock size={32} className="text-primary-600 dark:text-primary-400" aria-hidden="true" />
          <Heading level={1} variant="card">
            {isCreated ? 'Interview not started yet' : 'Interview still in progress'}
          </Heading>
          <p className="font-body text-body text-ink-muted text-pretty">
            This session has not been ended yet, so evaluation has not started. Resume the
            interview to finish and receive your debrief.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-sm">
            <SafeLink to={`/dashboard/interview/${sid}`} className="app-btn-primary app-btn-sm">
              <span>Resume interview</span>
              <ArrowRight size={16} aria-hidden="true" />
            </SafeLink>
            <BackToLobbyLink />
          </div>
        </div>
      </main>
    )
  }

  if (phase === 'abandoned') {
    return (
      <main className="min-h-screen flex items-center justify-center p-xl bg-canvas">
        <div className="flex flex-col items-center gap-lg text-center max-w-md">
          <Ban size={32} className="text-ink-muted" aria-hidden="true" />
          <Heading level={1} variant="card">Interview abandoned</Heading>
          <p className="font-body text-body text-ink-muted text-pretty">
            This session was abandoned before evaluation, so no debrief was generated.
          </p>
          <BackToLobbyLink variant="primary" />
        </div>
      </main>
    )
  }

  if (phase === 'unavailable') {
    const copy = unavailableCopy(terminalStatus, message)
    return (
      <main className="min-h-screen flex items-center justify-center p-xl bg-canvas">
        <div role="alert" className="flex flex-col items-center gap-lg text-center max-w-md">
          <AlertTriangle size={32} className="text-warning-ink" aria-hidden="true" />
          <Heading level={1} variant="card">{copy.title}</Heading>
          <p className="font-body text-body text-ink-muted text-pretty">{copy.body}</p>
          <BackToLobbyLink variant="primary" />
        </div>
      </main>
    )
  }

  if (phase === 'timeout') {
    return (
      <main className="min-h-screen flex items-center justify-center p-xl bg-canvas">
        <div className="flex flex-col items-center gap-lg text-center max-w-md">
          <Clock size={32} className="text-warning-ink" aria-hidden="true" />
          <Heading level={1} variant="card">
            Evaluation is taking longer than expected
          </Heading>
          <p className="font-body text-body text-ink-muted text-pretty">
            We paused automatic checking after 3 minutes. Your transcript and code are safe — check
            again now or come back from Interview Prep in a moment.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-sm">
            <button
              type="button"
              onClick={onCheckAgain}
              className="app-btn-primary app-btn-sm"
            >
              <RefreshCw size={16} aria-hidden="true" />
              <span>Check again</span>
            </button>
            <BackToLobbyLink />
          </div>
        </div>
      </main>
    )
  }

  if (phase === 'error') {
    return (
      <main className="min-h-screen flex items-center justify-center p-xl bg-canvas">
        <div role="alert" className="flex flex-col items-center gap-lg text-center max-w-md">
          <AlertTriangle size={32} className="text-warning-ink" aria-hidden="true" />
          <Heading level={1} variant="card">Evaluation failed</Heading>
          <p className="font-body text-body text-ink-muted text-pretty">
            {message} You can retry — your transcript and code are preserved.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-sm">
            <button
              type="button"
              onClick={() => void onRetry()}
              disabled={retrying}
              className="app-btn-primary app-btn-sm"
            >
              <RefreshCw size={16} aria-hidden="true" />
              <span>Retry Evaluation</span>
            </button>
            <BackToLobbyLink />
          </div>
        </div>
      </main>
    )
  }

  return (
    <main className="min-h-screen flex items-center justify-center p-xl bg-canvas">
      <div className="flex flex-col items-center gap-lg max-w-md w-full">
        <Heading level={1} className="sr-only">Evaluating interview</Heading>
        <div role="status" className="flex flex-col items-center gap-lg text-center">
          <div className="w-10 h-10 rounded-full border-2 border-hairline-strong border-t-primary eval-spinner" aria-hidden="true" />
          <p className="font-body text-body text-ink-muted text-pretty">
            Evaluating session, code diffs, and AI collaboration...
          </p>
          <BackToLobbyLink />
        </div>
        {pollError && <ErrorNotice className="w-full" message={pollError} />}
      </div>
    </main>
  )
}
