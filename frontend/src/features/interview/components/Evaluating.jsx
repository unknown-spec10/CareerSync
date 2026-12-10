import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import api from '../../../shared/api/api'

const LIVE_BASE = '/api/live-interview'
// Inline grading inside GET /debrief can take up to ~2 provider calls
// (120s each server-side); the axios default (60s) would abort the first
// grading poll mid-flight. 130s covers one grading attempt comfortably.
const DEBRIEF_POLL_TIMEOUT_MS = 130_000

/**
 * Sequential debrief polling: the next 1.5s tick is scheduled only after
 * the prior response settles (never a blind setInterval), so a slow inline
 * grade cannot stack overlapping polls. PENDING -> keep polling;
 * READY -> done; ERROR -> retry state.
 */
export default function Evaluating({ sid, onReady }) {
  const [failed, setFailed] = useState(false)
  const [message, setMessage] = useState('')
  const [retrying, setRetrying] = useState(false)
  const timerRef = useRef(null)

  useEffect(() => {
    if (retrying) return
    let alive = true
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
        if (data.status === 'READY') {
          onReady(data)
          return
        }
        if (data.status === 'ERROR') {
          setFailed(true)
          setMessage(data.message ?? 'Evaluation failed.')
          return
        }
        if (data.status === 'ABANDONED') {
          setFailed(true)
          setMessage('This session was abandoned before evaluation.')
          return
        }
        timerRef.current = setTimeout(poll, 1500)
      } catch {
        if (alive) timerRef.current = setTimeout(poll, 2500)
      }
    }
    void poll()
    return () => {
      alive = false
      clearTimeout(timerRef.current)
    }
  }, [sid, onReady, retrying])

  const onRetry = async () => {
    setRetrying(true)
    setFailed(false)
    try {
      await api.post(`${LIVE_BASE}/${sid}/retry-eval`)
    } catch {
      setMessage('Could not re-trigger evaluation. Please try again.')
      setFailed(true)
    } finally {
      setRetrying(false)
    }
  }

  if (failed) {
    return (
      <main className="min-h-screen flex items-center justify-center p-xl bg-canvas">
        <div className="flex flex-col items-center gap-lg text-center max-w-md">
          <AlertTriangle size={32} className="text-warning" aria-hidden="true" />
          <p className="font-display text-title text-ink">Evaluation failed</p>
          <p className="font-body text-body text-ink-muted text-pretty">
            {message} You can retry — your transcript and code are preserved.
          </p>
          <button
            type="button"
            onClick={() => void onRetry()}
            className="inline-flex items-center gap-xs px-lg py-sm rounded bg-primary text-white font-body text-body hover:opacity-90 transition-opacity"
          >
            <RefreshCw size={16} aria-hidden="true" />
            <span>Retry Evaluation</span>
          </button>
        </div>
      </main>
    )
  }

  return (
    <main className="min-h-screen flex items-center justify-center p-xl bg-canvas">
      <div className="flex flex-col items-center gap-lg text-center max-w-sm">
        <div className="w-10 h-10 rounded-full border-2 border-hairline-strong border-t-primary eval-spinner" aria-hidden="true" />
        <p className="font-body text-body text-ink-muted text-pretty">
          Evaluating session, code diffs, and AI collaboration...
        </p>
      </div>
    </main>
  )
}
