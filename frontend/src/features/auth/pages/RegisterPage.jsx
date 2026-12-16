import { useState } from 'react'
import { useNavigate, Link, useSearchParams } from 'react-router-dom'
import {
  Mail,
  Lock,
  User,
  Phone,
  AlertTriangle,
  CheckCircle,
  KeyRound,
  Sparkles,
  Sun,
  Moon,
  ArrowRight,
  ArrowLeft,
} from 'lucide-react'
import api from '../../../shared/api/api'
import { oauthRedirectUrl } from '../../../shared/api/endpoints'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import Spinner from '../../../shared/components/Spinner'
import PasswordInput from '../../../shared/components/PasswordInput'
import FormField from '../../../shared/components/FormField'
import { getApiError } from '../../../shared/utils/apiError'
import { useTheme } from '../../../shared/hooks/useTheme'

export default function RegisterPage() {
  const navigate = useNavigate()
  const toast = useToast()
  // The landing-page form hands the address over as /register?email=…, so
  // seed the email field from it instead of silently dropping it.
  const [searchParams] = useSearchParams()
  const [formData, setFormData] = useState({
    email: searchParams.get('email') || '',
    password: '',
    name: '',
    role: 'student',
    phone: '',
  })
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [success, setSuccess] = useState(false)
  const [verificationEmailSent, setVerificationEmailSent] = useState(true)
  const [verificationCode, setVerificationCode] = useState('')
  const [verifyLoading, setVerifyLoading] = useState(false)

  // Local Theme Sync (shared hook)
  const { theme, toggleTheme } = useTheme()

  const handleGoogleSignup = () => {
    window.location.href = oauthRedirectUrl('student')
  }

  const handleEditEmail = () => {
    setSuccess(false)
    setError('')
    setVerificationCode('')
    setVerificationEmailSent(true)
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError('')
    setLoading(true)

    // Registration stores a normalised address; send the same spelling to
    // verify-code so a mixed-case signup cannot lock itself out.
    const email = formData.email.trim().toLowerCase()

    try {
      const response = await api.post('/api/auth/register', {
        ...formData,
        email,
        role: 'student',
      })
      setFormData((prev) => ({ ...prev, email }))
      setVerificationEmailSent(
        response?.data?.verification_email_sent !== false,
      )
      setSuccess(true)
      // Don't navigate immediately - let user see the success message and enter code
    } catch (err) {
      setError(getApiError(err, 'Registration failed'))
    } finally {
      setLoading(false)
    }
  }

  const handleVerifyCode = async (e) => {
    e.preventDefault()
    setError('')
    setVerifyLoading(true)

    try {
      await api.post('/api/auth/verify-code', {
        email: formData.email,
        code: verificationCode,
      })

      // Redirect to login with success message
      navigate('/login', {
        state: { message: 'Email verified successfully! Please login.' },
      })
    } catch (err) {
      setError(getApiError(err, 'Verification failed'))
    } finally {
      setVerifyLoading(false)
    }
  }

  const handleResendCode = async () => {
    setError('')
    setLoading(true)

    try {
      await api.post('/api/auth/resend-verification', { email: formData.email })
      setVerificationEmailSent(true)
      toast.success('Verification code resent! Check your email.')
    } catch (err) {
      setError(getApiError(err, 'Failed to resend code'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-canvas text-ink transition-colors duration-200">
      {/* ─── Left visual panel ─── */}
      <div className="hidden md:flex md:w-1/2 lg:w-3/5 bg-primary-950 relative overflow-hidden flex-col justify-between p-12 border-r border-hairline">
        {/* Background decoration */}
        <div className="absolute inset-0 bg-grid-pattern opacity-10 pointer-events-none" />

        {/* Logo and Brand */}
        <Link
          to="/"
          className="z-10 inline-flex items-center space-x-3 w-fit hover:opacity-85 transition-opacity focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-400 rounded-md"
        >
          <img
            src="/logo-64.png"
            alt="CareerSync Logo"
            width="64"
            height="64"
            className="w-10 h-10 object-contain"
          />
          <span className="font-display text-title-lg font-bold tracking-[-0.02em] text-white">
            CareerSync AI
          </span>
        </Link>

        {/* Hero Content */}
        <div className="z-10 max-w-lg my-auto space-y-8">
          <div>
            <h1 className="font-display text-4xl lg:text-5xl font-extrabold text-white leading-[1.05] tracking-[-0.03em] mb-4">
              Launch Your
              <br />
              <span className="text-primary-300">Career Journey.</span>
            </h1>
            <p className="text-white/70 text-body-lg">
              Parse your resume, match against approved job listings, and
              practise interviews with structured feedback.
            </p>
          </div>

          {/* Product facts (real values from the credit config — no vanity metrics) */}
          <div className="grid grid-cols-3 gap-4">
            {[
              { value: '60', label: 'Weekly credits' },
              { value: '10', label: 'Credits per mock' },
              { value: 'Free', label: 'Demo build' },
            ].map((stat) => (
              <div
                key={stat.label}
                className="bg-primary-900/40 border border-white/10 rounded-card p-4 text-center"
              >
                <p className="font-display text-2xl font-bold leading-none text-white">
                  {stat.value}
                </p>
                <p className="text-caption text-white/70 mt-1.5">
                  {stat.label}
                </p>
              </div>
            ))}
          </div>

          {/* Feature cards */}
          <div className="space-y-3">
            {[
              {
                title: 'Offline resume parsing',
                desc: 'Your file is parsed on the server without an LLM or network call.',
              },
              {
                title: 'Skill roadmaps',
                desc: 'A learning path generated from the gaps in your own profile.',
              },
              {
                title: 'Interview practice',
                desc: 'Answer by voice or text and get a structured score breakdown.',
              },
            ].map((feat) => (
              <div
                key={feat.title}
                className="flex gap-4 p-4 bg-primary-900/40 border border-white/10 rounded-card hover:border-white/20 transition-colors"
              >
                <div className="p-2.5 rounded-card h-fit shrink-0 border bg-primary-500/10 border-primary-500/20 text-primary-300">
                  <Sparkles className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="font-display font-bold text-white text-caption">
                    {feat.title}
                  </h4>
                  <p className="text-white/70 text-[11px] mt-0.5">
                    {feat.desc}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Footer */}
        <div className="z-10 flex items-center justify-between border-t border-white/10 pt-6">
          <div className="flex items-center gap-2 text-white/70 text-caption">
            <Sparkles className="w-4 h-4 text-primary-400" />
            <span>Resume parsing, job matching and mock interviews</span>
          </div>
          <span className="text-[10px] text-white/50 tracking-[0.14em] font-semibold uppercase">
            Demo build
          </span>
        </div>
      </div>

      {/* ─── Right form panel ─── */}
      <div className="w-full md:w-1/2 lg:w-2/5 flex flex-col justify-center p-8 sm:p-12 md:p-16 relative bg-canvas transition-colors duration-200 overflow-y-auto">
        {/* Floating Theme Toggle */}
        <button
          onClick={toggleTheme}
          type="button"
          className="absolute top-6 right-6 p-2.5 rounded-card border border-hairline bg-surface-raised text-ink-muted hover:text-ink hover:border-hairline-strong transition-all cursor-pointer z-50 shadow-soft-xs"
          aria-label="Toggle Theme"
        >
          {theme === 'light' ? (
            <Moon className="w-4 h-4" />
          ) : (
            <Sun className="w-4 h-4" />
          )}
        </button>

        <div className="w-full max-w-md mx-auto">
          {/* Mobile Logo */}
          <Link
            to="/"
            className="inline-flex md:hidden items-center space-x-3 mb-8 hover:opacity-85 transition-opacity focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 rounded-md"
          >
            <img
              src="/logo-64.png"
              alt="CareerSync Logo"
              width="64"
              height="64"
              className="w-8 h-8 object-contain"
            />
            <span className="font-display text-title font-bold tracking-[-0.02em] text-ink">
              CareerSync AI
            </span>
          </Link>

          {/* Header */}
          {!success && (
            <div className="mb-8">
              <p className="eyebrow mb-2">Get Started</p>
              <h2 className="app-page-title mb-2">Create Account</h2>
              <p className="text-body text-ink-muted">
                Join CareerSync AI and unlock intelligent career tools.
              </p>
            </div>
          )}

          {/* Error Banner */}
          {error && (
            <div
              role="alert"
              className="mb-5 p-4 bg-error/10 border border-error/20 rounded-card flex items-start space-x-3 text-error-ink text-caption font-medium"
            >
              <AlertTriangle className="w-5 h-5 flex-shrink-0 mt-0.5 text-error-ink" />
              <span>{error}</span>
            </div>
          )}

          {/* ─── Verification Step ─── */}
          {success && (
            <div className="app-reveal space-y-6">
              {/* The form is replaced by this step, so it is the only thing that
                  can tell a screen-reader user the signup landed. */}
              {verificationEmailSent ? (
                <div className="text-center" role="status">
                  <div className="w-16 h-16 bg-success/10 border border-success/20 rounded-card flex items-center justify-center mx-auto mb-4">
                    <CheckCircle className="w-8 h-8 text-success" />
                  </div>
                  <h2 className="font-display text-title-lg font-bold tracking-[-0.02em] text-ink mb-2">
                    Check Your Email
                  </h2>
                  <p className="text-body text-ink-muted">
                    We sent a 6-digit code to{' '}
                    <span className="font-semibold text-ink">
                      {formData.email}
                    </span>
                    .
                    <br />
                    Enter it below to verify your account.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="text-center" role="status">
                    <div className="w-16 h-16 bg-warning/10 border border-warning/25 rounded-card flex items-center justify-center mx-auto mb-4">
                      <AlertTriangle
                        className="w-8 h-8 text-warning-ink"
                        aria-hidden="true"
                      />
                    </div>
                    <h2 className="font-display text-title-lg font-bold tracking-[-0.02em] text-ink mb-2">
                      Verify Your Email
                    </h2>
                  </div>
                  <div
                    role="alert"
                    className="p-4 bg-warning/10 border border-warning/25 rounded-card flex items-start space-x-3 text-warning-ink text-caption font-medium"
                  >
                    <AlertTriangle
                      className="w-5 h-5 flex-shrink-0 mt-0.5 text-warning-ink"
                      aria-hidden="true"
                    />
                    <span>
                      Your account was created, but we couldn&apos;t send a
                      verification code to{' '}
                      <span className="font-semibold">{formData.email}</span>.
                      Check your email address, edit it below, or try resending
                      the code.
                    </span>
                  </div>
                </div>
              )}

              <form onSubmit={handleVerifyCode} className="space-y-4">
                <FormField
                  id="verify-code"
                  label="Verification Code"
                  type="text"
                  required
                  maxLength="6"
                  autoComplete="one-time-code"
                  placeholder="Enter 6-digit code"
                  startIcon={<KeyRound className="w-5 h-5" />}
                  className="app-input pl-12 text-center text-lg font-bold tracking-widest"
                  value={verificationCode}
                  onChange={(e) =>
                    setVerificationCode(e.target.value.replace(/\D/g, ''))
                  }
                />

                <button
                  type="submit"
                  disabled={verifyLoading || verificationCode.length !== 6}
                  aria-busy={verifyLoading}
                  className="app-btn-primary w-full"
                >
                  <span>Verify Email</span>
                  {verifyLoading ? (
                    <Spinner className="h-5 w-5" />
                  ) : (
                    <ArrowRight className="h-5 w-5 shrink-0" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleResendCode}
                  disabled={loading}
                  aria-busy={loading}
                  className="app-btn-secondary w-full"
                >
                  {loading ? (
                    <Spinner className="h-5 w-5" />
                  ) : (
                    <Mail className="h-5 w-5 shrink-0" />
                  )}
                  <span>Resend Code</span>
                </button>
              </form>

              {verificationEmailSent && (
                <p className="text-center text-caption text-ink-subtle">
                  Didn&apos;t receive it? Check your spam folder.
                </p>
              )}

              <div className="pt-2 border-t border-hairline flex flex-col sm:flex-row items-center justify-between gap-3 text-caption">
                <button
                  type="button"
                  onClick={handleEditEmail}
                  className="font-semibold text-primary-600 dark:text-primary-400 hover:underline transition-colors cursor-pointer"
                >
                  Edit email address
                </button>
                <Link
                  to="/login"
                  className="inline-flex items-center gap-1.5 font-semibold text-ink-muted hover:text-primary-600 dark:hover:text-primary-400 transition-colors"
                >
                  <ArrowLeft className="w-4 h-4" aria-hidden="true" />
                  <span>Back to Sign In</span>
                </Link>
              </div>
            </div>
          )}

          {/* ─── Registration Form ─── */}
          {!success && (
            <form onSubmit={handleSubmit} className="space-y-5">
              {/* Full Name */}
              <FormField
                id="register-name"
                label="Full Name"
                type="text"
                required
                autoComplete="name"
                placeholder="Jane Smith"
                startIcon={<User className="w-5 h-5" />}
                className="app-input pl-12"
                value={formData.name}
                onChange={(e) =>
                  setFormData({ ...formData, name: e.target.value })
                }
              />

              {/* Email */}
              <FormField
                id="register-email"
                label="Email Address"
                type="email"
                required
                autoComplete="email"
                placeholder="you@example.com"
                startIcon={<Mail className="w-5 h-5" />}
                className="app-input pl-12"
                value={formData.email}
                onChange={(e) =>
                  setFormData({ ...formData, email: e.target.value })
                }
              />

              {/* Password */}
              <PasswordInput
                id="register-password"
                label="Password"
                required
                minLength="8"
                autoComplete="new-password"
                placeholder="Min. 8 characters"
                leadingIcon={<Lock className="w-5 h-5" />}
                className="pl-12"
                value={formData.password}
                onChange={(e) =>
                  setFormData({ ...formData, password: e.target.value })
                }
              />

              {/* Phone (Optional) */}
              <FormField
                id="register-phone"
                label={
                  <>
                    Phone{' '}
                    <span className="text-ink-subtle font-normal">
                      (Optional)
                    </span>
                  </>
                }
                type="tel"
                autoComplete="tel"
                placeholder="+91 99999 00000"
                startIcon={<Phone className="w-5 h-5" />}
                className="app-input pl-12"
                value={formData.phone}
                onChange={(e) =>
                  setFormData({ ...formData, phone: e.target.value })
                }
              />

              {/* Student-only signup — role is fixed to 'student'. */}

              {/* Submit */}
              <button
                type="submit"
                disabled={loading}
                aria-busy={loading}
                className="app-btn-primary w-full"
              >
                <span>Create Account</span>
                {loading ? (
                  <Spinner className="h-5 w-5" />
                ) : (
                  <ArrowRight className="h-5 w-5 shrink-0" />
                )}
              </button>
            </form>
          )}

          {!success && (
            <>
              {/* OAuth Divider + Google Signup */}
              <div className="mt-6">
                <div className="relative mb-5">
                  <div className="absolute inset-0 flex items-center">
                    <div className="w-full border-t border-hairline"></div>
                  </div>
                  <div className="relative flex justify-center text-caption">
                    <span className="px-4 bg-canvas text-ink-subtle font-medium transition-colors">
                      Or continue with
                    </span>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={handleGoogleSignup}
                  disabled={loading}
                  aria-busy={loading}
                  className="app-btn-secondary w-full"
                >
                  {loading ? (
                    <Spinner className="h-5 w-5" />
                  ) : (
                    <svg
                      className="h-4 w-4 shrink-0"
                      viewBox="0 0 24 24"
                      aria-hidden="true"
                    >
                      <path
                        fill="#4285F4"
                        d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                      />
                      <path
                        fill="#34A853"
                        d="M12 24c3.3 0 6.08-1.09 8.1-2.96l-3.88-3.05c-1.09.73-2.48 1.16-4.22 1.16-3.24 0-5.99-2.19-6.97-5.14H1.02v3.14C3.03 21.14 7.19 24 12 24Z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M5.03 14.01c-.25-.73-.39-1.51-.39-2.31s.14-1.58.39-2.31V6.25H1.02A11.98 11.98 0 0 0 0 11.7c0 1.94.46 3.77 1.02 5.45l4.01-3.14Z"
                      />
                      <path
                        fill="#EA4335"
                        d="M12 4.75c1.8 0 3.41.62 4.68 1.83l3.51-3.51C18.07 1.19 15.3 0 12 0 7.19 0 3.03 2.86 1.02 6.85l4.01 3.14c.98-2.95 3.73-5.24 6.97-5.24Z"
                      />
                    </svg>
                  )}
                  <span>Continue with Google</span>
                </button>
              </div>

              {/* Sign In Link */}
              <div className="mt-5 text-center text-caption text-ink-muted">
                Already have an account?{' '}
                <Link
                  to="/login"
                  className="font-semibold text-primary-600 dark:text-primary-400 hover:underline transition-colors"
                >
                  Sign in here
                </Link>
              </div>
            </>
          )}
        </div>
      </div>

      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
