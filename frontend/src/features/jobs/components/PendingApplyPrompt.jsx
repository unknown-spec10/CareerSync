import { useCallback, useEffect, useRef, useState } from 'react'
import api from '../../../shared/api/api'
import secureStorage from '../../../shared/utils/secureStorage'
import { invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import Modal from '../../../shared/components/Modal'
import LiveRegion from '../../../shared/components/LiveRegion'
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
  const [statusMessage, setStatusMessage] = useState('')
  const pendingJobIdRef = useRef(null)

  const checkPending = useCallback(() => {
    const user = secureStorage.getItem('user')
    if (!user || user.role !== 'student') return
    const next = readPending()
    if (!next) return
    if (pendingJobIdRef.current === next.jobId) return
    pendingJobIdRef.current = next.jobId
    setPending(next)
    setError('')
    setStatusMessage('')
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

  const update = async (status) => {
    if (busy || !pending) return
    const { jobId, title, companyName } = pending
    setBusy(true)
    setError('')
    setStatusMessage(
      status === 'applied'
        ? 'Recording application as applied…'
        : 'Saving job for later…'
    )
    try {
      await api.patch(`/api/jobs/${jobId}/application`, { status })
      invalidate(CACHE_KEYS.applications)
      clearPending()
      pendingJobIdRef.current = null
      setPending(null)
      setStatusMessage(
        status === 'applied'
          ? `Marked ${title} at ${companyName} as applied.`
          : `Saved ${title} at ${companyName} for later.`
      )
    } catch (err) {
      setStatusMessage('')
      setError(err?.response?.data?.detail || 'Could not update this application. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  const dismiss = () => {
    if (busy) return
    clearPending()
    pendingJobIdRef.current = null
    setPending(null)
    setError('')
    setStatusMessage('')
  }

  return (
    <>
      <Modal
        isOpen={Boolean(pending)}
        onClose={dismiss}
        title="Application follow-up"
        error={error}
        closeOnOverlayClick={!busy}
        closeOnEscape={!busy}
        showCloseButton={!busy}
        footer={
          <div className="flex flex-wrap gap-2">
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
        }
      >
        {pending && (
          <>
            <p className="text-sm font-semibold text-ink">
              Did you apply for {pending.title} at {pending.companyName}?
            </p>
            <p className="mt-1 text-caption text-ink-muted">
              We opened the company site in a new tab. Update your tracker with what happened.
            </p>
          </>
        )}
      </Modal>
      <LiveRegion message={statusMessage} />
    </>
  )
}
