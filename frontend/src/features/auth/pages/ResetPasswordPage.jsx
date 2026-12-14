import { useState, useEffect, useRef } from 'react'
import { useNavigate, useLocation, Link } from 'react-router-dom'
import { Lock, KeyRound, CheckCircle, ArrowLeft, Eye, EyeOff, Mail } from 'lucide-react'
import api from '../../../shared/api/api'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import Spinner from '../../../shared/components/Spinner'
import FormField from '../../../shared/components/FormField'
import { getApiError } from '../../../shared/utils/apiError'
import { sanitizeEmail } from '../../../shared/utils/sanitize'
import { focusFirstInvalidField } from '../../../shared/utils/formA11y'

export default function ResetPasswordPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const toast = useToast()
  const emailFromState = location.state?.email || ''

  const [email, setEmail] = useState(emailFromState)
  const [code, setCode] = useState('')
  const [fieldErrors, setFieldErrors] = useState({})
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [success, setSuccess] = useState(false)
  const [resending, setResending] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)

  const emailRef = useRef(null)
  const codeRef = useRef(null)
  const newPasswordRef = useRef(null)
  const confirmPasswordRef = useRef(null)

  // Each resend click used to send another forgot-password request; the ref is
  // the synchronous guard, `resending` drives the disabled/busy UI.
  const resendingRef = useRef(false)
  // The redirect timer must not fire after the page is gone.
  const redirectTimerRef = useRef(null)

  useEffect(
    () => () => {
      if (redirectTimerRef.current) clearTimeout(redirectTimerRef.current)
    },
    []
  )

  // Keep exactly what the user typed. Silently stripping letters used to make
  // a mistyped code look accepted until the server rejected it.
  const codeProblem = (value) => {
    if (/[^0-9]/.test(value)) {
      return 'Use digits only — letters and symbols are not part of the reset code.'
    }
    if (value.length > 0 && value.length < 6) {
      return `Enter all 6 digits (${value.length} entered).`
    }
    return ''
  }

  const handleCodeChange = (e) => {
    const value = e.target.value
    setCode(value)
    setFieldErrors((prev) => ({ ...prev, code: codeProblem(value) }))
  }

  const clearFieldError = (field) => {
    setFieldErrors((prev) => (prev[field] ? { ...prev, [field]: '' } : prev))
  }

  const handleSubmit = async (e) => {
    e.preventDefault()

    // Validation
    const sanitizedEmail = sanitizeEmail(email)
    const nextErrors = {}

    if (!sanitizedEmail) {
      nextErrors.email = 'Please enter a valid email address'
    }

    if (!/^[0-9]{6}$/.test(code)) {
      nextErrors.code = 'Please enter a valid 6-digit code'
    }

    if (newPassword.length < 8) {
      nextErrors.newPassword = 'Password must be at least 8 characters'
    }

    if (newPassword !== confirmPassword) {
      nextErrors.confirmPassword = 'Passwords do not match'
    }

    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors)
      focusFirstInvalidField(
        {
          email: emailRef,
          code: codeRef,
          newPassword: newPasswordRef,
          confirmPassword: confirmPasswordRef,
        },
        nextErrors
      )
      return
    }

    setFieldErrors({})
    setLoading(true)

    try {
      await api.post('/api/auth/reset-password', {
        code: code.trim(),
        new_password: newPassword,
        // The backend requires the address: it binds the guess to one account.
        email: sanitizedEmail
      })

      setSuccess(true)
      toast.success('Password reset successful!')

      // Redirect to login after 2 seconds
      redirectTimerRef.current = setTimeout(() => {
        navigate('/login', { state: { message: 'Password reset successful! Please login with your new password.' } })
      }, 2000)
    } catch (err) {
      toast.error(getApiError(err, 'Failed to reset password'))
    } finally {
      setLoading(false)
    }
  }

  const handleResendCode = async () => {
    if (resendingRef.current) return

    const sanitizedEmail = sanitizeEmail(email)
    if (!sanitizedEmail) {
      const nextErrors = { ...fieldErrors, email: 'Please enter your email address' }
      setFieldErrors(nextErrors)
      focusFirstInvalidField({ email: emailRef }, nextErrors)
      return
    }

    resendingRef.current = true
    setResending(true)
    try {
      await api.post('/api/auth/forgot-password', { email: sanitizedEmail })
      toast.success('New reset code sent! Check your email.')
    } catch (err) {
      toast.error('Failed to resend code')
    } finally {
      resendingRef.current = false
      setResending(false)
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
                <KeyRound className="w-8 h-8 text-primary-600 dark:text-primary-400" />
              </div>
              <h1 className="app-page-title mb-2">
                Reset Password
              </h1>
              <p className="text-body text-ink-muted">
                {emailFromState ? (
                  <>
                    Enter the code sent to{' '}
                    <span className="text-primary-600 dark:text-primary-400 font-semibold">{emailFromState}</span>{' '}
                    and choose a new password
                  </>
                ) : (
                  'Enter the code from your email and choose a new password'
                )}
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
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value)
                    clearFieldError('email')
                  }}
                  placeholder="you@example.com"
                  required
                  autoComplete="email"
                  startIcon={<Mail className="w-5 h-5" />}
                  error={fieldErrors.email}
                  className="app-input pl-10"
                />

                {/* Reset Code Input */}
                <div>
                  <FormField
                    ref={codeRef}
                    id="code"
                    label="6-Digit Reset Code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={code}
                    onChange={handleCodeChange}
                    placeholder="123456"
                    maxLength={6}
                    required
                    startIcon={<KeyRound className="w-5 h-5" />}
                    error={fieldErrors.code}
                    className="app-input pl-10 text-center text-2xl tracking-widest font-mono"
                  />
                  <button
                    type="button"
                    onClick={handleResendCode}
                    disabled={resending}
                    aria-busy={resending}
                    className="text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline mt-2 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    Didn't receive the code? Resend
                  </button>
                </div>

                {/* New Password Input */}
                <FormField
                  ref={newPasswordRef}
                  id="newPassword"
                  label="New Password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(e) => {
                    setNewPassword(e.target.value)
                    clearFieldError('newPassword')
                  }}
                  placeholder="••••••••"
                  required
                  minLength={8}
                  startIcon={<Lock className="w-5 h-5" />}
                  endAdornment={
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      aria-pressed={showPassword}
                      className="text-ink-subtle hover:text-ink focus:outline-none"
                    >
                      {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                    </button>
                  }
                  hint="Must be at least 8 characters"
                  error={fieldErrors.newPassword}
                  className="app-input pl-10 pr-10"
                />

                {/* Confirm Password Input */}
                <FormField
                  ref={confirmPasswordRef}
                  id="confirmPassword"
                  label="Confirm New Password"
                  type={showConfirmPassword ? "text" : "password"}
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value)
                    clearFieldError('confirmPassword')
                  }}
                  placeholder="••••••••"
                  required
                  minLength={8}
                  startIcon={<Lock className="w-5 h-5" />}
                  endAdornment={
                    <button
                      type="button"
                      onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                      aria-label={
                        showConfirmPassword ? 'Hide confirmation password' : 'Show confirmation password'
                      }
                      aria-pressed={showConfirmPassword}
                      className="text-ink-subtle hover:text-ink focus:outline-none"
                    >
                      {showConfirmPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                    </button>
                  }
                  error={fieldErrors.confirmPassword}
                  className="app-input pl-10 pr-10"
                />

                {/* Submit Button */}
                <button
                  type="submit"
                  disabled={loading}
                  aria-busy={loading}
                  className="app-btn-primary w-full"
                >
                  {loading ? <Spinner className="h-5 w-5" /> : <KeyRound className="h-5 w-5 shrink-0" />}
                  <span>Reset Password</span>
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
              <div className="text-center py-8">
                <div className="w-16 h-16 bg-success/10 border border-success/20 rounded-card flex items-center justify-center mx-auto mb-4">
                  <CheckCircle className="w-8 h-8 text-success" />
                </div>
                <h3 className="font-display text-title font-bold text-ink mb-2">
                  Password Reset Successful!
                </h3>
                <p className="text-body text-ink-muted mb-6">
                  Your password has been updated successfully.
                </p>
                <p className="text-caption text-ink-subtle">
                  Redirecting to login page...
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
