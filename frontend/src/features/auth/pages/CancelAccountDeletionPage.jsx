import { useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { CheckCircle, ShieldAlert, Undo2 } from 'lucide-react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'

/**
 * Public landing page for the emailed account-deletion cancellation link.
 * The user must click a button (not an automatic GET) so mail scanners that
 * prefetch links cannot cancel a deletion without the account owner acting.
 */
export default function CancelAccountDeletionPage() {
  const [searchParams] = useSearchParams()
  const token = (searchParams.get('token') || '').trim()
  const [submitting, setSubmitting] = useState(false)
  const [success, setSuccess] = useState(false)
  const [error, setError] = useState('')
  const submittingRef = useRef(false)

  const handleCancel = async () => {
    if (!token || submittingRef.current) return
    submittingRef.current = true
    setSubmitting(true)
    setError('')
    try {
      await api.post('/api/auth/account/deletion/cancel', { token })
      setSuccess(true)
    } catch (err) {
      setError(getApiError(err, 'Could not cancel account deletion'))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  return (
    <div className="min-h-screen bg-canvas text-ink flex items-center justify-center px-4">
      <div className="app-reveal w-full max-w-md">
        <div className="surface-card overflow-hidden">
          <div className="p-8">
            <div className="text-center mb-8">
              <div className="w-16 h-16 rounded-card border border-hairline bg-surface-sunken flex items-center justify-center mx-auto mb-4">
                {success ? (
                  <CheckCircle className="w-8 h-8 text-success-ink" aria-hidden="true" />
                ) : (
                  <ShieldAlert className="w-8 h-8 text-primary-600 dark:text-primary-400" aria-hidden="true" />
                )}
              </div>
              <h1 className="app-page-title mb-2">
                {success ? 'Account Deletion Cancelled' : 'Cancel Account Deletion'}
              </h1>
              {success ? (
                <p className="text-body text-ink-muted">
                  Your account has been reactivated. You can sign in again with your existing
                  credentials.
                </p>
              ) : (
                <p className="text-body text-ink-muted">
                  If you changed your mind, keep your account before its deletion grace period
                  ends.
                </p>
              )}
            </div>

            {!token && !success ? (
              <div className="space-y-6">
                <p
                  role="alert"
                  className="rounded-card border border-error/25 bg-error/10 p-3 text-caption font-medium text-error-ink"
                >
                  This cancellation link is missing its token. Open the link from your deletion
                  email, or contact support if the email did not arrive.
                </p>
                <Link to="/login" className="app-btn-secondary w-full inline-flex items-center justify-center gap-2">
                  Back to Sign In
                </Link>
              </div>
            ) : success ? (
              <Link to="/login" className="app-btn-primary w-full inline-flex items-center justify-center gap-2">
                Sign In
              </Link>
            ) : (
              <div className="space-y-4">
                {error && (
                  <p
                    role="alert"
                    className="rounded-card border border-error/25 bg-error/10 p-3 text-caption font-medium text-error-ink"
                  >
                    {error}
                  </p>
                )}
                <button
                  type="button"
                  onClick={handleCancel}
                  disabled={submitting}
                  aria-busy={submitting}
                  className="app-btn-primary w-full inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Undo2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{submitting ? 'Cancelling…' : 'Keep My Account'}</span>
                </button>
                <Link to="/login" className="app-btn-secondary w-full inline-flex items-center justify-center gap-2">
                  Back to Sign In
                </Link>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
