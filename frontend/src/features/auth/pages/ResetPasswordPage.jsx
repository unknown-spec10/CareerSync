import { useState, useEffect, useRef } from 'react'
import { useNavigate, useLocation, Link } from 'react-router-dom'
import { motion } from 'framer-motion'
import { Lock, KeyRound, CheckCircle, ArrowLeft, Eye, EyeOff, Mail } from 'lucide-react'
import api from '../../../shared/api/api'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import Spinner from '../../../shared/components/Spinner'
import { getApiError } from '../../../shared/utils/apiError'
import { sanitizeEmail } from '../../../shared/utils/sanitize'

export default function ResetPasswordPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const toast = useToast()
  const emailFromState = location.state?.email || ''

  const [email, setEmail] = useState(emailFromState)
  const [code, setCode] = useState('')
  const [codeError, setCodeError] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [success, setSuccess] = useState(false)
  const [resending, setResending] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)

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
    setCodeError(codeProblem(value))
  }

  const handleSubmit = async (e) => {
    e.preventDefault()

    // Validation
    const sanitizedEmail = sanitizeEmail(email)
    if (!sanitizedEmail) {
      toast.error('Please enter a valid email address')
      return
    }

    if (!/^[0-9]{6}$/.test(code)) {
      setCodeError(codeProblem(code) || 'Enter the 6-digit code from your email.')
      toast.error('Please enter a valid 6-digit code')
      return
    }

    if (newPassword.length < 8) {
      toast.error('Password must be at least 8 characters')
      return
    }

    if (newPassword !== confirmPassword) {
      toast.error('Passwords do not match')
      return
    }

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
      toast.error('Please enter your email address')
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
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5 }}
        className="w-full max-w-md"
      >
        <div className="surface-card overflow-hidden">
          <div className="p-8">
            {/* Header */}
            <div className="text-center mb-8">
              <motion.div
                initial={{ scale: 0 }}
                animate={{ scale: 1 }}
                transition={{ delay: 0.2, type: 'spring', stiffness: 200 }}
                className="w-16 h-16 rounded-card border border-hairline bg-surface-sunken flex items-center justify-center mx-auto mb-4"
              >
                <KeyRound className="w-8 h-8 text-primary-600 dark:text-primary-400" />
              </motion.div>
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
              <form onSubmit={handleSubmit} className="space-y-6">
                {/* Email Input */}
                <div>
                  <label htmlFor="email" className="app-label mb-2 block">
                    Email Address
                  </label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 transform -translate-y-1/2 w-5 h-5 text-ink-subtle" />
                    <input
                      id="email"
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@example.com"
                      required
                      autoComplete="email"
                      className="app-input pl-10"
                    />
                  </div>
                </div>

                {/* Reset Code Input */}
                <div>
                  <label htmlFor="code" className="app-label mb-2 block">
                    6-Digit Reset Code
                  </label>
                  <div className="relative">
                    <KeyRound className="absolute left-3 top-1/2 transform -translate-y-1/2 w-5 h-5 text-ink-subtle" />
                    <input
                      id="code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={code}
                      onChange={handleCodeChange}
                      placeholder="123456"
                      maxLength={6}
                      required
                      aria-invalid={Boolean(codeError)}
                      aria-describedby={codeError ? 'code-error' : undefined}
                      className="app-input pl-10 text-center text-2xl tracking-widest font-mono"
                    />
                  </div>
                  {codeError && (
                    <p id="code-error" role="alert" className="mt-1 text-caption text-red-600 dark:text-red-400">
                      {codeError}
                    </p>
                  )}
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
                <div>
                  <label htmlFor="newPassword" className="app-label mb-2 block">
                    New Password
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 transform -translate-y-1/2 w-5 h-5 text-ink-subtle" />
                    <input
                      id="newPassword"
                      type={showPassword ? "text" : "password"}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="••••••••"
                      required
                      minLength={8}
                      className="app-input pl-10 pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                      aria-pressed={showPassword}
                      className="absolute right-3 top-1/2 transform -translate-y-1/2 text-ink-subtle hover:text-ink focus:outline-none"
                    >
                      {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                    </button>
                  </div>
                  <p className="text-caption text-ink-subtle mt-1">
                    Must be at least 8 characters
                  </p>
                </div>

                {/* Confirm Password Input */}
                <div>
                  <label htmlFor="confirmPassword" className="app-label mb-2 block">
                    Confirm New Password
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 transform -translate-y-1/2 w-5 h-5 text-ink-subtle" />
                    <input
                      id="confirmPassword"
                      type={showConfirmPassword ? "text" : "password"}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="••••••••"
                      required
                      minLength={8}
                      className="app-input pl-10 pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                      aria-label={
                        showConfirmPassword ? 'Hide confirmation password' : 'Show confirmation password'
                      }
                      aria-pressed={showConfirmPassword}
                      className="absolute right-3 top-1/2 transform -translate-y-1/2 text-ink-subtle hover:text-ink focus:outline-none"
                    >
                      {showConfirmPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                    </button>
                  </div>
                </div>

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
              <motion.div
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                className="text-center py-8"
              >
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
              </motion.div>
            )}
          </div>
        </div>
      </motion.div>
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
