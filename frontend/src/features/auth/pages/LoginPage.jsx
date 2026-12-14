import { useState, useEffect, useRef, useCallback } from 'react'
import { useNavigate, Link, useLocation } from 'react-router-dom'
import { Mail, Lock, AlertTriangle, CheckCircle, ArrowRight, Eye, EyeOff, Sparkles, Sun, Moon } from 'lucide-react'
import api from '../../../shared/api/api'
import { oauthRedirectUrl } from '../../../shared/api/endpoints'
import { loadCurrentUser } from '../../../shared/api/queries'
import secureStorage from '../../../shared/utils/secureStorage'
import { setAuthToken } from '../../../shared/utils/authToken'
import { endSession } from '../../../shared/utils/session'
import { tokenSubject } from '../../../shared/utils/sessionIdentity'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import Spinner from '../../../shared/components/Spinner'
import { sanitizeEmail } from '../../../shared/utils/sanitize'
import { getDashboardPath, consumePostLoginRedirect } from '../../../shared/utils/navigation'
import { useTheme } from '../../../shared/hooks/useTheme'
import { useCachedQuery, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import { getApiError } from '../../../shared/utils/apiError'

// Refusal codes are defined once in `backend/app/routers/auth/refusals.py` and
// carried either in the JSON body (`{detail, code}`) or, for the Google
// callback redirect, in the query string (`?error=<prose>&code=<token>`).
// Only a verified-address refusal gets the verification action; every other
// code, and an older response with no code at all, keeps today's prose.
const REFUSAL_CODES = new Set([
  'invalid_credentials',
  'login_method_mismatch',
  'account_deactivated',
  'email_not_verified',
  'oauth_invalid_state',
  'oauth_not_configured',
  'oauth_exchange_failed',
  'oauth_account_unavailable',
  'oauth_no_email',
  'oauth_userinfo_failed',
  'oauth_callback_failed',
])

const isEmailNotVerified = (code, status, message) => {
  if (code && REFUSAL_CODES.has(code)) return code === 'email_not_verified'
  // One-line legacy fallback: older backends send only prose.
  return status === 403 && /verif/i.test(message)
}

// The session entry DashboardLayout owns and renders, taken from the cache
// registry so the key and its TTL cannot drift from the layout's.

export default function LoginPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const toast = useToast()
  // `success` is a stable callback (useToast memoizes it) while the `toast`
  // object is new on every render. Depending on the callback keeps
  // `completeLogin` stable, which is what lets the URL/exchange effect below
  // list it honestly instead of suppressing the dependency.
  const toastSuccess = toast.success
  const [formData, setFormData] = useState({
    username: typeof window !== 'undefined' ? (localStorage.getItem('remembered_email') || '') : '',
    password: ''
  })
  const [rememberMe, setRememberMe] = useState(
    () => typeof window !== 'undefined' && !!localStorage.getItem('remembered_email')
  )
  const [error, setError] = useState('')
  const [sessionExpired, setSessionExpired] = useState(false)
  const [unverifiedEmail, setUnverifiedEmail] = useState('')
  const [loading, setLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  // Student-only signup/login — Google OAuth always uses the student role.
  const googleRole = 'student'
  const message = location.state?.message

  // Local Theme Sync (shared hook)
  const { theme, toggleTheme } = useTheme()

  // The same shared `user` entry the dashboard layout renders. `enabled: false`
  // keeps the login page from reading /api/auth/me before a session exists; the
  // post-login paths below refresh the entry once the token is stored.
  //
  // The request itself is the shared one from `shared/api/queries.js`. This
  // adapter only remembers the raw failure: `useCachedQuery` resolves
  // `undefined` on a failed read instead of rejecting, and the token flow below
  // renders the backend detail the same standalone read used to produce.
  const userReadErrorRef = useRef(null)
  const loadUserForLogin = useCallback(async () => {
    try {
      return await loadCurrentUser()
    } catch (err) {
      userReadErrorRef.current = err
      throw err
    }
  }, [])
  const { refetch: refetchUser } = useCachedQuery(CACHE_KEYS.user, loadUserForLogin, {
    enabled: false,
  })

  // Exchange codes are single-use, so remember which one has already been
  // sent. React 18 StrictMode invokes mount effects twice, and this effect
  // re-runs whenever location.search changes — without this guard the same
  // code would be redeemed twice and the second attempt would fail.
  const redeemedExchangeRef = useRef(null)
  const redeemedTokenRef = useRef(null)

  /**
   * The auth boundary for a sign-in: end whatever session was live before this
   * one, then adopt the new credential.
   *
   * `endSession()` runs *before* the token is stored, so both caches (the shared
   * query cache and the API client's read-through cache) are dropped while the
   * previous identity is still the only one that could own an entry. Every read
   * issued after this point is therefore answered by the new account, and a
   * response that was in flight is discarded rather than adopted.
   */
  const openSession = useCallback((accessToken) => {
    endSession()
    setAuthToken(accessToken)
    api.defaults.headers.common['Authorization'] = `Bearer ${accessToken}`
  }, [])

  /**
   * Persist the authenticated identity and route by role (or resume an
   * interview redirect preserved by a 401). `user` must describe the credential
   * `openSession()` just adopted — the login response's own payload, or a read
   * issued after the boundary. Callers that read from the cache verify the id
   * against the token's subject before calling this.
   */
  const commitLogin = useCallback((user, { replace = false, refreshUser = true } = {}) => {
    secureStorage.setItem('user', user)
    secureStorage.setItem('login_time', Date.now())

    // Refresh the shared `user` entry so the layout adopts this request instead
    // of starting its own. The login response's `user` only carries the session
    // and redirect payload (no phone, avatar or is_active), so the entry is
    // refreshed from /api/auth/me rather than seeded with that partial object.
    if (refreshUser) refetchUser()

    // Navigate back to the preserved safe return URL when allowed for this
    // role, otherwise fall back to the role's dashboard (or no-portal screen).
    const postLoginRedirect = consumePostLoginRedirect(user.role)
    if (postLoginRedirect) {
      navigate(postLoginRedirect, { replace: true })
    } else {
      // An unsupported role (e.g. employer) has no portal: `getDashboardPath`
      // sends it to the explicit no-portal screen; the fallback covers any
      // other role so it can never be routed into a student-only page.
      navigate(getDashboardPath(user.role, '/no-portal'), { replace })
    }
    toastSuccess('Login successful!')
  }, [navigate, refetchUser, toastSuccess])

  /**
   * Shared post-login success path, used by the password flow and the Google
   * OAuth exchange flow: cross the session boundary, then commit the identity
   * the server returned with the credential.
   */
  const completeLogin = useCallback((accessToken, user, options = {}) => {
    openSession(accessToken)
    commitLogin(user, options)
  }, [openSession, commitLogin])

  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const exchangeCode = params.get('exchange')
    const token = params.get('token')
    const errorParam = params.get('error')
    const reasonParam = params.get('reason')

    if (exchangeCode) {
      if (redeemedExchangeRef.current === exchangeCode) return
      redeemedExchangeRef.current = exchangeCode

      setError('')
      setSessionExpired(false)
      setLoading(true)
      const redeemExchangeCode = async () => {
        try {
          // The exchange code is only half the credential: the other half is
          // the HttpOnly cookie planted by the backend on the Google login
          // redirect. Send it here and only here — making the whole axios
          // instance credentialed would attach cookies to every API call.
          const response = await api.post('/api/auth/google/exchange', { code: exchangeCode }, {
            withCredentials: true,
          })
          const { access_token, user } = response.data

          // Drop the single-use code from the URL before redirecting, so a
          // refresh or Back navigation cannot replay it.
          navigate('/login', { replace: true })
          completeLogin(access_token, user, { replace: true })
        } catch (err) {
          console.error('Failed to complete Google sign-in:', err)
          // The inline banner is the single channel for this failure.
          const message = getApiError(err, 'Google sign-in failed. Please try again.')
          setError(message)
          // Same JSON `code` contract as the password login. A Google address
          // is normally verified, but an older/edge refusal still gets the
          // verification action when it names an address we can prefill.
          const emailForVerification = sanitizeEmail(
            localStorage.getItem('remembered_email') || ''
          )
          setUnverifiedEmail(
            isEmailNotVerified(err.response?.data?.code, err.response?.status, message) &&
              emailForVerification
              ? emailForVerification
              : ''
          )
          // The code is single-use and already spent — strip it from the URL
          // so reloading the page does not retry a dead code.
          navigate('/login', { replace: true })
        } finally {
          setLoading(false)
        }
      }
      redeemExchangeCode()
    } else if (errorParam) {
      const decodedError = decodeURIComponent(errorParam)
      // Inline banner only: no second copy of the same message.
      setSessionExpired(false)
      setError(decodedError)
      // The Google callback redirect carries the same stable code beside the
      // prose. It is authoritative when it is one we know; otherwise the prose
      // fallback above decides (and simply shows no extra action).
      const callbackCode = params.get('code') || ''
      // The form is prefilled from `remembered_email` at mount, so that is the
      // only address a redirect (no form interaction yet) can honestly name.
      const emailForVerification = sanitizeEmail(localStorage.getItem('remembered_email') || '')
      setUnverifiedEmail(
        isEmailNotVerified(callbackCode, null, decodedError) && emailForVerification
          ? emailForVerification
          : ''
      )
      // Clear error query param from URL
      navigate('/login', { replace: true })
    } else if (token) {
      // One-shot: a bare session token in the URL must be redeemed exactly once.
      // The token is stripped before the request so a refresh/replay cannot
      // trigger a second /api/auth/me call with the same credential.
      if (redeemedTokenRef.current === token) return
      redeemedTokenRef.current = token
      setSessionExpired(false)
      navigate('/login', { replace: true })

      setLoading(true)
      const fetchUserData = async () => {
        try {
          // Cross the session boundary before reading: the token is stored only
          // after both caches are dropped, so the read below cannot be answered
          // by an entry belonging to the account that was signed in before.
          openSession(token)

          // Read the session user through the shared cache — the same `user`
          // entry the layout renders — instead of a standalone /api/auth/me.
          const user = await refetchUser()
          if (!user) {
            // The cache records the failure; render the same inline message the
            // direct read produced by reading it back from the stored error.
            setError(getApiError(userReadErrorRef.current, 'Authentication failed'))
            endSession()
            return
          }

          // Adopt the read only when it answers for this credential's own
          // subject. A response that names another identity is dropped and no
          // session is created (fail closed) — painting the wrong account is
          // worse than asking the user to sign in again.
          const subject = tokenSubject(token)
          if (subject && String(user.id) !== subject) {
            console.error('Session read answered for a different identity:', subject)
            setError('Authentication failed')
            endSession()
            return
          }

          commitLogin(user, { replace: true, refreshUser: false })
        } catch (err) {
          console.error('Failed to login via Google token:', err)
          setError(getApiError(err, 'Authentication failed'))
          // Clear the credential the failed read was issued under, and the
          // caches it may have written.
          endSession()
        } finally {
          setLoading(false)
        }
      }
      fetchUserData()
    } else if (reasonParam === 'session_expired') {
      setSessionExpired(true)
      navigate('/login', { replace: true })
    }
  }, [location.search, navigate, completeLogin, openSession, commitLogin, refetchUser])

  const handleGoogleLogin = () => {
    window.location.href = oauthRedirectUrl(googleRole)
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError('')
    setSessionExpired(false)
    setLoading(true)

    try {
      // Send as form data (OAuth2 format)
      const sanitizedEmail = sanitizeEmail(formData.username)
      const formBody = new URLSearchParams()
      formBody.append('username', sanitizedEmail)
      formBody.append('password', formData.password)

      const response = await api.post('/api/auth/login', formBody, {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      })

      const { access_token, user } = response.data

      // Remember-me: persist only the email address for prefill, never the password.
      try {
        if (rememberMe && sanitizedEmail) {
          localStorage.setItem('remembered_email', sanitizedEmail)
        } else {
          localStorage.removeItem('remembered_email')
        }
      } catch {
        // storage may be unavailable (private mode) — login still succeeds
      }

      // Store session and route by role (same path as the Google exchange flow)
      completeLogin(access_token, user)
    } catch (err) {
      const errorMsg = getApiError(err, 'Login failed')
      // Inline banner is the single channel — a toast on top of it duplicated
      // the same failure (and is unreachable for screen-reader users twice).
      setError(errorMsg)
      // The refusal's machine-readable `code` is authoritative when present:
      // only an unverified address gets the verification path. Older backends
      // only send the prose, so the status + message check remains the fallback.
      const unverified = isEmailNotVerified(
        err.response?.data?.code,
        err.response?.status,
        errorMsg
      )
      setUnverifiedEmail(unverified ? sanitizeEmail(formData.username) : '')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-canvas text-ink transition-colors duration-200">
      
      {/* Left visual panel */}
      <div className="hidden md:flex md:w-1/2 lg:w-3/5 bg-primary-950 relative overflow-hidden flex-col justify-between p-12 border-r border-hairline">
        {/* Background Grid Pattern */}
        <div className="absolute inset-0 bg-grid-pattern opacity-10 pointer-events-none" />
        
        {/* Logo and Brand */}
        <div className="z-10 flex items-center space-x-3">
          <img src="/logo-64.png" alt="CareerSync Logo" width="64" height="64" className="w-10 h-10 object-contain" />
          <span className="font-display text-title-lg font-bold tracking-[-0.02em] text-white">CareerSync AI</span>
        </div>

        {/* Feature Highlights */}
        <div className="z-10 max-w-lg my-auto space-y-8">
          <div>
            <h1 className="font-display text-4xl lg:text-5xl font-extrabold text-white leading-[1.05] tracking-[-0.03em] mb-4">
              Align Your Talent.<br />
              <span className="text-primary-300">Sync Your Future.</span>
            </h1>
            <p className="text-white/70 text-body-lg">
              Unlock a premium suite of intelligent career tools designed to accelerate alignment between candidates and employers.
            </p>
          </div>

          <div className="space-y-4">
 <div className="flex gap-4 p-4 bg-primary-900/40 border border-white/10 rounded-card backdrop-blur-sm hover:border-white/20 transition-colors">
              <div className="p-3 bg-primary-500/10 border border-primary-500/20 text-primary-300 rounded-card h-fit shrink-0">
                <Sparkles className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-display font-bold text-white text-base">Smart Resume Parser</h4>
                <p className="text-white/70 text-caption">Convert raw resumes into structured talent insights, matching exact skills and credentials.</p>
              </div>
            </div>

 <div className="flex gap-4 p-4 bg-primary-900/40 border border-white/10 rounded-card backdrop-blur-sm hover:border-white/20 transition-colors">
              <div className="p-3 bg-primary-500/10 border border-primary-500/20 text-primary-300 rounded-card h-fit shrink-0">
                <Sparkles className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-display font-bold text-white text-base">High-Fidelity AI Interviews</h4>
                <p className="text-white/70 text-caption">Practice in a real-time conversational session with semantic performance tracking.</p>
              </div>
            </div>

 <div className="flex gap-4 p-4 bg-primary-900/40 border border-white/10 rounded-card backdrop-blur-sm hover:border-white/20 transition-colors">
              <div className="p-3 bg-primary-500/10 border border-primary-500/20 text-primary-300 rounded-card h-fit shrink-0">
                <Sparkles className="w-5 h-5" />
              </div>
              <div>
                <h4 className="font-display font-bold text-white text-base">Intelligent Pathways & Matching</h4>
                <p className="text-white/70 text-caption">Generate visual skill roadmaps and evaluate applicant suitability scores for role profiles.</p>
              </div>
            </div>
          </div>
        </div>

        {/* Footer info */}
        <div className="z-10 flex items-center justify-between border-t border-white/10 pt-6">
          <div className="flex items-center gap-2 text-white/70 text-caption">
            <Sparkles className="w-4 h-4 text-primary-400" />
            <span>Resume parsing, job matching and mock interviews</span>
          </div>
          <span className="text-[10px] text-white/50 tracking-[0.14em] font-semibold uppercase">Demo build</span>
        </div>
      </div>

      {/* Right form panel */}
      <div className="w-full md:w-1/2 lg:w-2/5 flex flex-col justify-center p-8 sm:p-12 md:p-16 relative bg-canvas transition-colors duration-200">
        
        {/* Floating Theme Toggle (Local fallback for auth pages) */}
        <button
          onClick={toggleTheme}
          type="button"
 className="absolute top-6 right-6 p-2.5 rounded-card border border-hairline bg-surface-raised text-ink-muted hover:text-ink hover:border-hairline-strong transition-all cursor-pointer z-50 shadow-soft-xs"
          aria-label="Toggle Theme"
        >
          {theme === 'light' ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
        </button>

        <div className="w-full max-w-md mx-auto">
          {/* Logo visible only on mobile/tablet */}
          <div className="flex md:hidden items-center space-x-3 mb-8">
            <img src="/logo-64.png" alt="CareerSync Logo" width="64" height="64" className="w-8 h-8 object-contain" />
            <span className="font-display text-title font-bold text-ink tracking-[-0.02em]">CareerSync AI</span>
          </div>

          <div className="mb-8">
            <p className="eyebrow mb-2">Student Portal</p>
            <h2 className="app-page-title mb-2">Sign In</h2>
            <p className="text-body text-ink-muted">Enter your credentials to access your CareerSync portal.</p>
          </div>

          {message && (
            <div
              role="status"
              className="mb-6 p-4 bg-success/10 border border-success/20 rounded-card flex items-start space-x-3 text-success-ink text-caption font-medium"
            >
              <CheckCircle className="w-5 h-5 flex-shrink-0 mt-0.5 text-success-ink" />
              <span>{message}</span>
            </div>
          )}

          {sessionExpired && !error && !message && (
            <div
              role="alert"
              className="mb-6 p-4 bg-warning/10 border border-warning/25 rounded-card flex items-start space-x-3 text-warning-ink text-caption font-medium"
            >
              <AlertTriangle className="w-5 h-5 flex-shrink-0 mt-0.5 text-warning-ink" aria-hidden="true" />
              <span>Your session expired. Sign in again to return to where you left off.</span>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="mb-6 p-4 bg-error/10 border border-error/20 rounded-card flex items-start space-x-3 text-error-ink text-caption font-medium"
            >
              <AlertTriangle className="w-5 h-5 flex-shrink-0 mt-0.5 text-error-ink" aria-hidden="true" />
              <div>
                <span>{error}</span>
                {unverifiedEmail && (
                  <Link
                    to={`/verify-code?email=${encodeURIComponent(unverifiedEmail)}`}
                    className="mt-2 block font-semibold underline underline-offset-2"
                  >
                    Enter your verification code
                  </Link>
                )}
              </div>
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-5">
            <div>
              <label htmlFor="login-email" className="app-label block mb-2">
                Email Address
              </label>
              <div className="relative">
                <Mail className="absolute left-4 top-1/2 transform -translate-y-1/2 w-5 h-5 text-ink-subtle" />
                <input
                  id="login-email"
                  type="email"
                  required
                  placeholder="you@example.com"
                  className="app-input pl-12"
                  value={formData.username}
                  onChange={(e) => setFormData({ ...formData, username: e.target.value })}
                />
              </div>
            </div>

            <div>
              <label htmlFor="login-password" className="app-label block mb-2">
                Password
              </label>
              <div className="relative">
                <Lock className="absolute left-4 top-1/2 transform -translate-y-1/2 w-5 h-5 text-ink-subtle" />
                <input
                  id="login-password"
                  type={showPassword ? "text" : "password"}
                  required
                  placeholder="Enter your password"
                  className="app-input pl-12 pr-12"
                  value={formData.password}
                  onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  aria-pressed={showPassword}
                  className="absolute right-4 top-1/2 transform -translate-y-1/2 text-ink-subtle hover:text-ink focus:outline-none transition-colors"
                >
                  {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between">
              <label className="flex items-center cursor-pointer">
                <input 
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="app-checkbox" 
                />
                <span className="ml-2.5 text-caption text-ink-muted select-none">Remember me</span>
              </label>
              <Link 
                to="/forgot-password" 
                className="text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline transition-colors"
              >
                Forgot password?
              </Link>
            </div>

            <button
              type="submit"
              disabled={loading}
              aria-busy={loading}
              className="app-btn-primary w-full"
            >
              <span>Sign In</span>
              {loading ? (
                <Spinner className="h-5 w-5" />
              ) : (
                <ArrowRight className="h-5 w-5 shrink-0 transition-transform group-hover:translate-x-1" />
              )}
            </button>
          </form>

          <div className="mt-8">
            <div className="relative mb-6">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-hairline"></div>
              </div>
              <div className="relative flex justify-center text-caption">
                <span className="px-4 bg-canvas text-ink-subtle font-medium transition-colors">Or continue with</span>
              </div>
            </div>

            <button
              type="button"
              onClick={handleGoogleLogin}
              disabled={loading}
              aria-busy={loading}
              className="app-btn-secondary w-full"
            >
              {loading ? (
                <Spinner className="h-5 w-5" />
              ) : (
                <svg className="h-5 w-5 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="#EA4335"
                    d="M12.24 10.285V14.4h6.887c-.648 2.41-2.519 4.114-5.136 4.114-3.57 0-6.477-2.907-6.477-6.477s2.907-6.477 6.477-6.477c1.77 0 3.35.686 4.5 1.8l3.15-3.15C19.23 1.943 15.96 0 12.24 0 5.48 0 0 5.48 0 12.24s5.48 12.24 12.24 12.24c6.8 0 12.24-5.44 12.24-12.24 0-.783-.069-1.543-.195-2.285H12.24z"
                  />
                </svg>
              )}
              <span>Sign in with Google</span>
            </button>
          </div>

          <div className="mt-8 space-y-4">
            <div className="relative">
              <div className="absolute inset-0 flex items-center">
                <div className="w-full border-t border-hairline"></div>
              </div>
              <div className="relative flex justify-center text-caption">
                <span className="px-4 bg-canvas text-ink-subtle transition-colors">New to CareerSync?</span>
              </div>
            </div>

            <Link 
              to="/register"
              className="app-btn-secondary w-full"
            >
              Create an Account
            </Link>

            <div className="text-center mt-4">
              <a 
                href="mailto:support@careersync.com" 
                className="text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline inline-flex items-center space-x-1 transition-colors"
              >
                <span>Need help? Contact Support</span>
              </a>
            </div>
          </div>
        </div>
      </div>

      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
    </div>
  )
}
