import { useState, useEffect, useRef } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { Mail, CheckCircle, ArrowLeft } from 'lucide-react'
import api from '../../../shared/api/api'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import Spinner from '../../../shared/components/Spinner'
import FormField from '../../../shared/components/FormField'
import { sanitizeEmail } from '../../../shared/utils/sanitize'
import { getApiError } from '../../../shared/utils/apiError'
import { focusFirstInvalidField } from '../../../shared/utils/formA11y'

export default function ForgotPasswordPage() {
  const navigate = useNavigate()
  const toast = useToast()
  const [email, setEmail] = useState('')
  const [fieldErrors, setFieldErrors] = useState({})
  const [loading, setLoading] = useState(false)
  const [success, setSuccess] = useState(false)
  const emailRef = useRef(null)
  // The redirect timer must not fire after the page is gone.
  const redirectTimerRef = useRef(null)

  useEffect(
    () => () => {
      if (redirectTimerRef.current) clearTimeout(redirectTimerRef.current)
    },
    [],
  )

  const handleSubmit = async (e) => {
    e.preventDefault()

    const sanitizedEmail = sanitizeEmail(email)
    if (!sanitizedEmail) {
      const nextErrors = { email: 'Please enter a valid email address' }
      setFieldErrors(nextErrors)
      focusFirstInvalidField({ email: emailRef }, nextErrors)
      return
    }

    setFieldErrors({})
    setLoading(true)

    try {
      await api.post('/api/auth/forgot-password', { email: sanitizedEmail })

      setSuccess(true)
      toast.success('Password reset code sent! Check your email.')

      // Navigate to reset password page after 2 seconds
      redirectTimerRef.current = setTimeout(() => {
        navigate('/reset-password', { state: { email: sanitizedEmail } })
      }, 2000)
    } catch (err) {
      toast.error(getApiError(err, 'Failed to send reset code'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-canvas text-ink flex items-center justify-center px-4">
      <div className="app-reveal w-full max-w-md">
        <div className="surface-card overflow-hidden">
          <div className="p-8">
            {/* Header */}
            <div className="text-center mb-8">
              <div className="w-16 h-16 rounded-card border border-hairline bg-surface-sunken flex items-center justify-center mx-auto mb-4">
                <Mail className="w-8 h-8 text-primary-600 dark:text-primary-400" />
              </div>
              <h1 className="app-page-title mb-2">Forgot Password?</h1>
              <p className="text-body text-ink-muted">
                Enter your email and we'll send you a reset code
              </p>
            </div>

            {!success ? (
              <form onSubmit={handleSubmit} noValidate className="space-y-6">
                {/* Email Input */}
                <FormField
                  ref={emailRef}
                  id="email"
                  label="Email Address"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value)
                    if (fieldErrors.email)
                      setFieldErrors((prev) => ({ ...prev, email: '' }))
                  }}
                  placeholder="you@example.com"
                  required
                  startIcon={<Mail className="w-5 h-5" />}
                  error={fieldErrors.email}
                  className="app-input pl-10"
                />

                {/* Submit Button */}
                <button
                  type="submit"
                  disabled={loading}
                  aria-busy={loading}
                  className="app-btn-primary w-full"
                >
                  {loading ? (
                    <Spinner className="h-5 w-5" />
                  ) : (
                    <Mail className="h-5 w-5 shrink-0" />
                  )}
                  <span>Send Reset Code</span>
                </button>

                {/* Back to Login */}
                <div className="text-center">
                  <Link
                    to="/login"
                    className="inline-flex items-center gap-2 text-caption font-semibold text-ink-muted hover:text-primary-600 dark:hover:text-primary-400 transition-colors"
                  >
                    <ArrowLeft className="w-4 h-4" />
                    Back to Login
                  </Link>
                </div>
              </form>
            ) : (
              <div role="status" className="text-center py-8">
                <div className="w-16 h-16 bg-success/10 border border-success/20 rounded-card flex items-center justify-center mx-auto mb-4">
                  <CheckCircle
                    className="w-8 h-8 text-success"
                    aria-hidden="true"
                  />
                </div>
                <h3 className="font-display text-title font-bold text-ink mb-2">
                  Check Your Email!
                </h3>
                <p className="text-body text-ink-muted mb-6">
                  We've sent a 6-digit reset code to
                  <br />
                  <span className="text-primary-600 dark:text-primary-400 font-semibold">
                    {email}
                  </span>
                </p>
                <p className="text-caption text-ink-subtle">
                  Redirecting to password reset page...
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
