import { useCallback, useEffect } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import Interview from '../components/Interview'
import useLiveInterview from '../hooks/useLiveInterview'

export default function InterviewSessionPage() {
  const { sessionId } = useParams()
  const navigate = useNavigate()
  const iv = useLiveInterview()

  // The workspace owns a page-local hook instance (the lobby's instance
  // unmounted on navigate), so rehydrate from GET /active on mount. This
  // also covers reloads mid-interview. resumeFrom auto-starts a CREATED
  // session, so a refreshed user never hits a 409 on the first turn.
  // No mount-ref guard: StrictMode double-invokes effects in dev and the
  // cleanup's alive flag already discards the first run — a ref guard here
  // blocked the surviving mount from ever resuming (found by real run).
  // resumeFrom is idempotent and sendGreeting is guarded in the hook.
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const state = await iv.refreshActive()
        if (!alive) return
        if (!state || state.status === 'none') {
          navigate('/dashboard/interview', { replace: true })
          return
        }
        await iv.resumeFrom(state)
        if (!(state.transcript || []).length && state.status !== 'paused') iv.sendGreeting()
      } catch {
        if (alive) navigate('/dashboard/interview', { replace: true })
      }
    })()
    return () => {
      alive = false
    }
    // iv is intentionally stable for this mount-only resume.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleEnded = useCallback(
    () => navigate(`/dashboard/interview/results/${sessionId}`),
    [navigate, sessionId]
  )

  return <Interview iv={iv} onEnded={handleEnded} />
}
