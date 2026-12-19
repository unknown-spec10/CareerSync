import { useCallback, useEffect, useState } from 'react'
import api from '../../../shared/api/api'
import secureStorage from '../../../shared/utils/secureStorage'
import { invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import { PENDING_APPLY_KEY } from '../utils/externalApply'

function readPending() {
  try {
    const raw = sessionStorage.getItem(PENDING_APPLY_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed.jobId !== 'number') return null
    return parsed
  } catch {
    return null
  }
}

function clearPending() {
  try {
    sessionStorage.removeItem(PENDING_APPLY_KEY)
  } catch {
    // ignore storage failures
  }
}

export default function PendingApplyPrompt() {
  const [pending, setPending] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const checkPending = useCallback(() => {
    const user = secureStorage.getItem('user')
    if (!user || user.role !== 'student') return
    const next = readPending()
    if (next) {
      setPending(next)
      setError('')
    }
  }, [])

  useEffect(() => {
    checkPending()
    const onVisible = () => {
      if (document.visibilityState === 'visible') checkPending()
    }
    const onFocus = () => checkPending()
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onFocus)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onFocus)
    }
  }, [checkPending])

  if (!pending) return null

  const update = async (status) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api.patch(`/api/jobs/${pending.jobId}/application`, { status })
      invalidate(CACHE_KEYS.applications)
      clearPending()
      setPending(null)
    } catch (err) {
      setError(err?.response?.data?.detail || 'Could not update this application. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  const dismiss = () => {
    clearPending()
    setPending(null)
    setError('')
  }

  return (
    <div
      role="dialog"
      aria-label="Application follow-up"
      className="fixed inset-x-3 bottom-3 z-[70] mx-auto max-w-xl rounded-panel border border-hairline bg-surface-overlay p-4 shadow-soft-lg sm:inset-x-auto sm:right-6"
    >
      <p className="text-sm font-semibold text-ink">
        Did you apply for {pending.title} at {pending.companyName}?
      </p>
      <p className="mt-1 text-caption text-ink-muted">
        We opened the company site in a new tab. Update your tracker with what happened.
      </p>
      {error && <p role="alert" className="mt-2 text-caption text-error-ink">{error}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => update('applied')}
          disabled={busy}
          className="app-btn-primary app-btn-sm disabled:opacity-50"
        >
          Yes, I applied
        </button>
        <button
          type="button"
          onClick={() => update('saved')}
          disabled={busy}
          className="app-btn-secondary app-btn-sm disabled:opacity-50"
        >
          Save for later
        </button>
        <button
          type="button"
          onClick={dismiss}
          disabled={busy}
          className="app-btn-secondary app-btn-sm disabled:opacity-50"
        >
          No / Dismiss
        </button>
      </div>
    </div>
  )
}
