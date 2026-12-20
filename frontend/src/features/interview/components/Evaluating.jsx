import { useEffect, useRef, useState } from 'react'
import { Link, useInRouterContext } from 'react-router-dom'
import { AlertTriangle, ArrowLeft, ArrowRight, Ban, Clock, RefreshCw } from 'lucide-react'
import api from '../../../shared/api/api'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import Heading from '../../../shared/components/Heading'
import LiveRegion from '../../../shared/components/LiveRegion'
import { useBusyAction } from '../../../shared/hooks/useBusyAction'
import { getApiError } from '../../../shared/utils/apiError'
import { LIVE_BASE, VALID_MODES } from '../utils/interviewConfig'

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

function normalizeMode(value) {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return VALID_MODES.has(normalized) ? normalized : null
}

function getEvaluationCopy(mode) {
  if (mode === 'coding') {
    return {
      pending: 'Evaluating session, code diffs, and AI collaboration...',
      preservedWork: 'transcript and code',
      preservedVerb: 'are',
    }
  }
  if (mode === 'discussion') {
    return {
      pending: 'Evaluating your system design discussion, architecture notes, and whiteboard...',
      preservedWork: 'transcript, notes, and whiteboard',
      preservedVerb: 'are',
    }
  }
  if (mode === 'behavioral') {
    return {
      pending: 'Evaluating your behavioral interview responses and STAR story notes...',
      preservedWork: 'transcript and story notes',
      preservedVerb: 'are',
    }
  }
  return {
    pending: 'Evaluating your interview session...',
    preservedWork: 'interview session data',
    preservedVerb: 'is',
  }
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
export default function Evaluating({ sid, mode, onReady }) {
  const [phase, setPhase] = useState('pending')
  const [polledMode, setPolledMode] = useState(null)
  const [sessionStatus, setSessionStatus] = useState(null)
  const [terminalStatus, setTerminalStatus] = useState(null)
  const [message, setMessage] = useState('')
  const [pollError, setPollError] = useState('')
  const [retrying, setRetrying] = useState(false)
  const [pollEpoch, setPollEpoch] = useState(0)
  const timerRef = useRef(null)
  const headingRef = useRef(null)
  const prevPhaseRef = useRef(phase)
  const retryAction = useBusyAction(retrying)

  useEffect(() => {
    setPhase('pending')
    setPolledMode(null)
    setSessionStatus(null)
    setTerminalStatus(null)
    setMessage('')
    setPollError('')
  }, [sid])

  useEffect(() => {
    if (prevPhaseRef.current === phase) return
    prevPhaseRef.current = phase
    headingRef.current?.focus({ preventScroll: false })
  }, [phase])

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
        const responseMode = normalizeMode(data?.problem?.mode) || normalizeMode(data?.mode)
        if (responseMode) setPolledMode(responseMode)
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

  const resolvedMode = polledMode || normalizeMode(mode) || null
  const evalCopy = getEvaluationCopy(resolvedMode)
  const isCreated = sessionStatus === 'created'
  const unavailableInfo = phase === 'unavailable' ? unavailableCopy(terminalStatus, message) : null

  const liveAnnouncement = (() => {
    if (phase === 'not_ended') {
      return isCreated
        ? 'Status updated: session has not started yet.'
        : 'Status updated: session is still active. Resume to finish.'
    }
    if (phase === 'abandoned') {
      return 'Status updated: session ended without a debrief.'
    }
    if (phase === 'unavailable') {
      return unavailableInfo
        ? `Status updated: ${unavailableInfo.title}. ${unavailableInfo.body}`
        : 'Status updated: debrief is unavailable.'
    }
    if (phase === 'timeout') {
      return 'Status updated: automatic checking paused after 3 minutes.'
    }
    if (phase === 'error') {
      return retrying
        ? 'Retrying evaluation.'
        : `Evaluation failed. ${message} You can retry - your ${evalCopy.preservedWork} ${evalCopy.preservedVerb} preserved.`
    }
    return 'Status updated: checking evaluation progress.'
  })()

  let content
  if (phase === 'not_ended') {
    content = (
      <div className="flex flex-col items-center gap-lg text-center max-w-md">
        <Clock size={32} className="text-primary-600 dark:text-primary-400" aria-hidden="true" />
        <Heading
          level={1}
          variant="card"
          ref={headingRef}
          tabIndex={-1}
          className="focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 rounded-sm"
        >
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
    )
  } else if (phase === 'abandoned') {
    content = (
      <div className="flex flex-col items-center gap-lg text-center max-w-md">
        <Ban size={32} className="text-ink-muted" aria-hidden="true" />
        <Heading
          level={1}
          variant="card"
          ref={headingRef}
          tabIndex={-1}
          className="focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 rounded-sm"
        >
          Interview abandoned
        </Heading>
        <p className="font-body text-body text-ink-muted text-pretty">
          This session was abandoned before evaluation, so no debrief was generated.
        </p>
        <BackToLobbyLink variant="primary" />
      </div>
    )
  } else if (phase === 'unavailable') {
    content = (
      <div className="flex flex-col items-center gap-lg text-center max-w-md">
        <AlertTriangle size={32} className="text-warning-ink" aria-hidden="true" />
        <Heading
          level={1}
          variant="card"
          ref={headingRef}
          tabIndex={-1}
          className="focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 rounded-sm"
        >
          {unavailableInfo.title}
        </Heading>
        <p className="font-body text-body text-ink-muted text-pretty">{unavailableInfo.body}</p>
        <BackToLobbyLink variant="primary" />
      </div>
    )
  } else if (phase === 'timeout') {
    content = (
      <div className="flex flex-col items-center gap-lg text-center max-w-md">
        <Clock size={32} className="text-warning-ink" aria-hidden="true" />
        <Heading
          level={1}
          variant="card"
          ref={headingRef}
          tabIndex={-1}
          className="focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 rounded-sm"
        >
          Evaluation is taking longer than expected
        </Heading>
        <p className="font-body text-body text-ink-muted text-pretty">
          We paused automatic checking after 3 minutes. Your {evalCopy.preservedWork}{' '}
          {evalCopy.preservedVerb} safe - check again now or come back from Interview Prep in a
          moment.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-sm">
          <button type="button" onClick={onCheckAgain} className="app-btn-primary app-btn-sm">
            <RefreshCw size={16} aria-hidden="true" />
            <span>Check again</span>
          </button>
          <BackToLobbyLink />
        </div>
      </div>
    )
  } else if (phase === 'error') {
    content = (
      <div className="flex flex-col items-center gap-lg text-center max-w-md">
        <AlertTriangle size={32} className="text-warning-ink" aria-hidden="true" />
        <Heading
          level={1}
          variant="card"
          ref={headingRef}
          tabIndex={-1}
          className="focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40 rounded-sm"
        >
          Evaluation failed
        </Heading>
        <p className="font-body text-body text-ink-muted text-pretty">
          {message} You can retry - your {evalCopy.preservedWork} {evalCopy.preservedVerb}{' '}
          preserved.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-sm">
          <button
            type="button"
            {...retryAction.getButtonProps({ onClick: () => void onRetry() })}
            className="app-btn-primary app-btn-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            <RefreshCw size={16} className={retrying ? 'animate-spin' : undefined} aria-hidden="true" />
            <span>{retrying ? 'Retrying.' : 'Retry Evaluation'}</span>
          </button>
          <BackToLobbyLink />
        </div>
      </div>
    )
  } else {
    content = (
      <div className="flex flex-col items-center gap-lg max-w-md w-full">
        <div className="flex flex-col items-center gap-lg text-center">
          <Heading
            level={1}
            ref={headingRef}
            tabIndex={-1}
            className="sr-only focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/40"
          >
            Evaluating interview
          </Heading>
          <div
            className="w-10 h-10 rounded-full border-2 border-hairline-strong border-t-primary eval-spinner"
            aria-hidden="true"
          />
          <p className="font-body text-body text-ink-muted text-pretty">
            {evalCopy.pending}
          </p>
          <BackToLobbyLink />
        </div>
        {pollError && <ErrorNotice className="w-full" message={pollError} />}
      </div>
    )
  }

  return (
    <main className="min-h-screen flex items-center justify-center p-xl bg-canvas">
      <LiveRegion
        message={liveAnnouncement}
        politeness={phase === 'unavailable' || phase === 'error' ? 'assertive' : 'polite'}
      />
      {content}
    </main>
  )
}
