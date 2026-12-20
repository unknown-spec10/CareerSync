import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import Interview from '../components/Interview'
import useLiveInterview from '../hooks/useLiveInterview'

const TERMINAL_DEBRIEF_STATUSES = new Set(['evaluating', 'ready'])
const ACTIVE_STATUSES = new Set(['created', 'active', 'paused'])

export default function InterviewSessionPage() {
  const { sessionId } = useParams()
  const navigate = useNavigate()
  const iv = useLiveInterview()
  const [hydrationState, setHydrationState] = useState('loading')
  const [unavailableReason, setUnavailableReason] = useState('missing')
  const [otherActiveSession, setOtherActiveSession] = useState(null)
  const [retrying, setRetrying] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const prevSessionIdRef = useRef(sessionId)

  // Hydrate the exact session requested by the route (:sessionId) rather than
  // blindly pulling GET /active. No mount-ref guard: StrictMode double-invokes
  // effects in dev and the cleanup's alive flag already discards the first run.
  useEffect(() => {
    let alive = true
    const isRetry = prevSessionIdRef.current === sessionId && retryCount > 0
    prevSessionIdRef.current = sessionId

    if (!isRetry) {
      setHydrationState('loading')
      setOtherActiveSession(null)
      setRetrying(false)
    }

    const loadOtherActive = async () => {
      if (typeof iv.refreshActive !== 'function') return null
      try {
        const active = await iv.refreshActive()
        if (
          active &&
          ACTIVE_STATUSES.has(active.status) &&
          active.session_id &&
          active.session_id !== sessionId
        ) {
          return active
        }
      } catch {
        // Best-effort lookup only; never mask the unavailable state.
      }
      return null
    }

    void (async () => {
      if (!sessionId) {
        const active = await loadOtherActive()
        if (!alive) return
        setOtherActiveSession(active)
        setUnavailableReason('missing')
        setHydrationState('unavailable')
        setRetrying(false)
        return
      }

      try {
        const state =
          typeof iv.fetchSession === 'function'
            ? await iv.fetchSession(sessionId)
            : await iv.refreshActive()
        if (!alive) return

        if (!state || state.status === 'none' || !state.session_id) {
          const active = await loadOtherActive()
          if (!alive) return
          setOtherActiveSession(active)
          setUnavailableReason('missing')
          setHydrationState('unavailable')
          setRetrying(false)
          return
        }

        if (TERMINAL_DEBRIEF_STATUSES.has(state.status)) {
          const mode = state.mode || state.problem?.mode || undefined
          navigate(`/dashboard/interview/results/${encodeURIComponent(state.session_id)}`, {
            replace: true,
            state: mode ? { mode } : undefined,
          })
          return
        }

        if (state.status === 'abandoned') {
          const active = await loadOtherActive()
          if (!alive) return
          setOtherActiveSession(active)
          setUnavailableReason('abandoned')
          setHydrationState('unavailable')
          setRetrying(false)
          return
        }

        await iv.resumeFrom(state)
        if (!alive) return
        setOtherActiveSession(null)
        setHydrationState('ready')
        setRetrying(false)
        if (!(state.transcript || []).length && state.status !== 'paused') {
          iv.sendGreeting()
        }
      } catch (err) {
        if (!alive) return
        const status = err?.response?.status ?? err?.status
        if (status === 404 || status === 403) {
          const active = await loadOtherActive()
          if (!alive) return
          setOtherActiveSession(active)
          setUnavailableReason('missing')
          setHydrationState('unavailable')
          setRetrying(false)
          return
        }
        setHydrationState('error')
        setRetrying(false)
      }
    })()

    return () => {
      alive = false
    }
    // iv methods are stable callbacks; effect reruns on sessionId or explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, retryCount])

  const handleRetry = useCallback(() => {
    if (retrying) return
    setRetrying(true)
    setRetryCount((count) => count + 1)
  }, [retrying])

  const handleBackToLobby = useCallback(() => {
    navigate('/dashboard/interview')
  }, [navigate])

  const handleResumeOtherSession = useCallback(
    (targetSessionId) => {
      if (!targetSessionId) return
      navigate(`/dashboard/interview/${encodeURIComponent(targetSessionId)}`, { replace: true })
    },
    [navigate]
  )

  const handleEnded = useCallback(
    (endedSessionId) => {
      const targetId = endedSessionId || iv.session?.session_id || sessionId
      const mode = iv.session?.mode || iv.session?.problem?.mode || iv.mode || undefined
      navigate(`/dashboard/interview/results/${encodeURIComponent(targetId)}`, {
        state: mode ? { mode } : undefined,
      })
    },
    [iv.mode, iv.session?.mode, iv.session?.problem?.mode, iv.session?.session_id, navigate, sessionId]
  )

  return (
    <Interview
      iv={iv}
      hydrationState={hydrationState}
      unavailableReason={unavailableReason}
      otherActiveSession={otherActiveSession}
      retrying={retrying}
      onRetry={handleRetry}
      onBackToLobby={handleBackToLobby}
      onResumeOtherSession={handleResumeOtherSession}
      onEnded={handleEnded}
    />
  )
}
