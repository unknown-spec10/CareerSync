import { useState, useEffect, useRef } from 'react'
import { useNavigate, Link, useSearchParams } from 'react-router-dom'
import { CheckCircle, AlertTriangle, ArrowLeft, Mail, KeyRound } from 'lucide-react'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'
import { establishSession } from '../../../shared/utils/session'
import { consumePostLoginRedirect, getDashboardPath } from '../../../shared/utils/navigation'
import Spinner from '../../../shared/components/Spinner'
import FormField from '../../../shared/components/FormField'

export default function VerifyCodePage() {
  const navigate = useNavigate()
  // Email is carried in the query string so the code screen survives a refresh
  // or a link from the login error banner.
  const [searchParams] = useSearchParams()
  const [email, setEmail] = useState(() => searchParams.get('email') || '')
  const [code, setCode] = useState('')
  const [status, setStatus] = useState('idle') // idle, loading, success, error
  const [message, setMessage] = useState('')
  // The redirect timer must not fire after the page is gone.
  const redirectTimerRef = useRef(null)

  useEffect(
    () => () => {
      if (redirectTimerRef.current) clearTimeout(redirectTimerRef.current)
    },
    []
  )

  const handleSubmit = async (e) => {
    e.preventDefault()
    setStatus('loading')
    setMessage('')
    try {
      const resp = await api.post('/api/auth/verify-code', { email, code })
      const { access_token: accessToken, user } = resp.data || {}
      if (accessToken && user) {
        establishSession(accessToken, user)
        const destination =
          consumePostLoginRedirect(user.role) || getDashboardPath(user.role, '/no-portal')
        navigate(destination, { replace: true })
        return
      }

      setStatus('success')
      setMessage(resp.data?.message || 'Email verified successfully!')
      redirectTimerRef.current = setTimeout(() => {
        navigate('/login', {
          state: {
            message: 'Email verified! Please login.',
            email,
          }
        })
      }, 1500)
    } catch (err) {
      setStatus('error')
      setMessage(getApiError(err, 'Invalid or expired code'))
    }
  }

  const handleResend = async () => {
    setStatus('loading')
    setMessage('')
    try {
      const resp = await api.post('/api/auth/resend-verification', { email })
      setStatus('success')
      setMessage(resp.data?.message || 'New verification code sent!')
    } catch (err) {
      setStatus('error')
      setMessage(getApiError(err, 'Failed to resend code'))
    }
  }

  return (
    <div className="min-h-screen bg-canvas text-ink flex items-center justify-center px-4">
      <div className="app-reveal w-full max-w-md">
        <div className="text-center mb-8">
          <KeyRound className="w-16 h-16 text-primary-600 dark:text-primary-400 mx-auto mb-4" />
          <h1 className="app-page-title mb-2">Verify Your Email</h1>
          <p className="text-body text-ink-muted">Enter the verification code sent to your email</p>
        </div>

        <div className="surface-card p-6">
          {status === 'error' && (
            <div role="alert" className="mb-4 p-3 bg-error/10 border border-error/20 rounded-card flex items-center space-x-2">
              <AlertTriangle className="w-5 h-5 text-error-ink" />
              <span className="text-error-ink text-caption font-medium">{message}</span>
            </div>
          )}
          {status === 'success' && (
            <div role="status" className="mb-4 p-3 bg-success/10 border border-success/20 rounded-card flex items-center space-x-2">
              <CheckCircle className="w-5 h-5 text-success-ink" />
              <span className="text-success-ink text-caption font-medium">{message}</span>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <FormField
              id="verify-email"
              label="Email Address"
              type="email"
              required
              autoComplete="email"
              startIcon={<Mail className="w-5 h-5" />}
              className="app-input pl-10"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="your-email@example.com"
            />

            <FormField
              id="verify-code"
              label="Verification Code"
              type="text"
              required
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={12}
              autoComplete="one-time-code"
              startIcon={<KeyRound className="w-5 h-5" />}
              className="app-input pl-10 tracking-widest"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\s/g, ''))}
              placeholder="Enter 6-digit code"
            />

            <button
              type="submit"
              disabled={status === 'loading'}
              aria-busy={status === 'loading'}
              className="app-btn-primary w-full"
            >
              {status === 'loading' ? <Spinner className="h-5 w-5" /> : <KeyRound className="h-5 w-5 shrink-0" />}
              <span>Verify Code</span>
            </button>
          </form>

          <div className="mt-6 space-y-3">
            <button type="button"
              onClick={handleResend}
              disabled={status === 'loading' || !email}
              aria-busy={status === 'loading'}
              className="app-btn-secondary w-full"
            >
              {status === 'loading' ? <Spinner className="h-5 w-5" /> : <Mail className="h-5 w-5 shrink-0" />}
              <span>Resend Code</span>
            </button>

            <Link 
              to="/login" 
              className="inline-flex items-center justify-center gap-1 text-caption font-semibold text-ink-muted transition-colors hover:text-ink"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to Login</span>
            </Link>
          </div>
        </div>
      </div>
    </div>
  )
}
