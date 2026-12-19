import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle, Download, Info, Lock, Trash2 } from 'lucide-react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import api from '../../../shared/api/api'
import { getApiError, getApiErrorAsync } from '../../../shared/utils/apiError'
import { logApiFailure } from '../../../shared/utils/apiRetry'
import { downloadBlob } from '../../../shared/utils/downloadBlob'
import { logout } from '../../../shared/utils/logout'
import { focusFirstInvalidField } from '../../../shared/utils/formA11y'
import { SUPPORT_EMAIL, buildSupportMailto } from '../../../shared/utils/support'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import FormField from '../../../shared/components/FormField'
import Modal from '../../../shared/components/Modal'
import PasswordInput from '../../../shared/components/PasswordInput'
import Heading from '../../../shared/components/Heading'

const buttonClass = 'app-btn-primary'
const fieldClass = 'app-input'

function parseExportFilename(disposition) {
  const match = String(disposition || '').match(/filename="?([^";]+)"?/i)
  return match?.[1] || 'careersync-data-export.zip'
}

/**
 * Security and account: account status, connected sign-in methods,
 * set/change-password form, personal data export, and the danger zone
 * (deactivate or schedule deletion).
 *
 * The password, sign-in method, export, deactivate, and delete flows own their own form/dialog
 * state because nothing outside this section reads it; the single toast queue
 * is passed in so every notice lands in the page's one `ToastContainer`.
 */
export default function SecuritySection({
  accountActive,
  userEmail = '',
  pendingEmail = '',
  isVerified = true,
  hasPassword = true,
  loginMethod = 'password',
  googleLinked = false,
  refreshProfile,
  onRefreshProfile,
  toast,
}) {
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const triggerRefreshProfile = refreshProfile || onRefreshProfile
  const [activePendingEmail, setActivePendingEmail] = useState(pendingEmail || '')
  const [newEmail, setNewEmail] = useState('')
  const [emailChangePassword, setEmailChangePassword] = useState('')
  const [verificationCode, setVerificationCode] = useState('')
  const [emailChangeError, setEmailChangeError] = useState('')
  const [emailChangeFieldErrors, setEmailChangeFieldErrors] = useState({})
  const [requestingEmailChange, setRequestingEmailChange] = useState(false)
  const [confirmingEmailChange, setConfirmingEmailChange] = useState(false)
  const [resendingEmailCode, setResendingEmailCode] = useState(false)
  const [cancellingEmailChange, setCancellingEmailChange] = useState(false)
  const [changingPassword, setChangingPassword] = useState(false)
  // The change-password form owns its failure inline. A wrong current password
  // is a form error, never a session expiry, so it is rendered here and not as
  // a toast (one failure, one channel).
  const [passwordError, setPasswordError] = useState('')
  const [fieldErrors, setFieldErrors] = useState({})
  const [passwords, setPasswords] = useState({ current: '', new: '', confirm: '' })
  const [linkingGoogle, setLinkingGoogle] = useState(false)
  const [unlinkingGoogle, setUnlinkingGoogle] = useState(false)
  // Sign-in method failures render inline in the Sign-in Methods card (one
  // failure, one channel — never duplicated as a toast).
  const [googleError, setGoogleError] = useState('')
  const [exportingData, setExportingData] = useState(false)
  const [deactivateDialogOpen, setDeactivateDialogOpen] = useState(false)
  const [deactivating, setDeactivating] = useState(false)
  const [deactivateError, setDeactivateError] = useState('')
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const [deletingAccount, setDeletingAccount] = useState(false)
  const [deletePassword, setDeletePassword] = useState('')
  const [deleteEmail, setDeleteEmail] = useState('')
  const [deletePhrase, setDeletePhrase] = useState('')
  const [deleteError, setDeleteError] = useState('')
  const [deleteFieldErrors, setDeleteFieldErrors] = useState({})

  const newEmailRef = useRef(null)
  const emailChangePasswordRef = useRef(null)
  const verificationCodeRef = useRef(null)
  const pendingEmailFocusTargetRef = useRef(null)
  const currentPasswordRef = useRef(null)
  const newPasswordRef = useRef(null)
  const confirmPasswordRef = useRef(null)
  const deletePasswordRef = useRef(null)
  const deleteEmailRef = useRef(null)
  const deletePhraseRef = useRef(null)

  // Synchronous in-flight guards. The matching state drives the disabled UI,
  // but a ref is what stops a second click that arrives before React has
  // re-rendered with the new disabled attribute.
  const changingPasswordRef = useRef(false)
  const exportingDataRef = useRef(false)
  const deletingAccountRef = useRef(false)
  const handledLinkQueryRef = useRef(false)
  const emailChangeActionRef = useRef(false)

  useEffect(() => {
    setActivePendingEmail(pendingEmail || '')
  }, [pendingEmail])

  useEffect(() => {
    const target = pendingEmailFocusTargetRef.current
    if (!target) return
    pendingEmailFocusTargetRef.current = null
    if (target === 'verificationCode' && activePendingEmail) {
      verificationCodeRef.current?.focus()
    } else if (target === 'newEmail' && !activePendingEmail) {
      newEmailRef.current?.focus()
    }
  }, [activePendingEmail])

  useEffect(() => {
    const linked = searchParams.get('google_linked')
    const linkErr = searchParams.get('google_link_error')
    if (!linked && !linkErr) return
    if (handledLinkQueryRef.current) return
    handledLinkQueryRef.current = true

    if (linked === '1') {
      setGoogleError('')
      toast.success('Google account linked successfully')
      triggerRefreshProfile?.()
    } else if (linkErr) {
      setGoogleError(linkErr)
    }

    const next = new URLSearchParams(searchParams)
    next.delete('google_linked')
    next.delete('google_link_error')
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams, triggerRefreshProfile, toast])

  const handleLinkGoogle = async () => {
    if (linkingGoogle) return
    setGoogleError('')
    setLinkingGoogle(true)
    try {
      const response = await api.post('/api/auth/google/link/start', {}, { withCredentials: true })
      const authUrl = response?.data?.auth_url
      if (!authUrl) {
        setGoogleError('Unable to start Google account linking.')
        return
      }
      window.location.href = authUrl
    } catch (err) {
      logApiFailure('Error starting Google link:', err)
      setGoogleError(getApiError(err, 'Failed to start Google account linking'))
    } finally {
      setLinkingGoogle(false)
    }
  }

  const handleUnlinkGoogle = async () => {
    if (!hasPassword || unlinkingGoogle) return
    setGoogleError('')
    setUnlinkingGoogle(true)
    try {
      await api.delete('/api/auth/google/link')
      toast.success('Google account unlinked')
      await triggerRefreshProfile?.()
    } catch (err) {
      logApiFailure('Error unlinking Google account:', err)
      setGoogleError(getApiError(err, 'Failed to unlink Google account'))
    } finally {
      setUnlinkingGoogle(false)
    }
  }

  const handleRequestEmailChange = async (e) => {
    e.preventDefault()
    if (emailChangeActionRef.current || !hasPassword) return
    const trimmedNewEmail = newEmail.trim()
    const nextErrors = {}
    if (!trimmedNewEmail || !trimmedNewEmail.includes('@')) {
      nextErrors.newEmail = 'Please enter a valid new email address'
    }
    if (!emailChangePassword) {
      nextErrors.password = 'Please enter your current password to confirm'
    }
    if (Object.keys(nextErrors).length > 0) {
      setEmailChangeFieldErrors(nextErrors)
      setEmailChangeError('')
      focusFirstInvalidField(
        {
          newEmail: newEmailRef,
          password: emailChangePasswordRef,
        },
        nextErrors
      )
      return
    }

    setEmailChangeFieldErrors({})
    emailChangeActionRef.current = true
    setRequestingEmailChange(true)
    setEmailChangeError('')
    try {
      const response = await api.post('/api/auth/email-change/request', {
        new_email: trimmedNewEmail,
        current_password: emailChangePassword,
      })
      const nextPending = response?.data?.pending_email || trimmedNewEmail.toLowerCase()
      const message =
        response?.data?.message ||
        'If the email address is eligible, a verification code has been sent.'
      pendingEmailFocusTargetRef.current = 'verificationCode'
      setActivePendingEmail(nextPending)
      setNewEmail('')
      setEmailChangePassword('')
      setVerificationCode('')
      setEmailChangeFieldErrors({})
      if (typeof triggerRefreshProfile === 'function') {
        void triggerRefreshProfile()
      }
      toast.success(message)
    } catch (err) {
      logApiFailure('Error requesting email change:', err)
      setEmailChangeError(getApiError(err, 'Failed to request email change'))
    } finally {
      emailChangeActionRef.current = false
      setRequestingEmailChange(false)
    }
  }

  const handleConfirmEmailChange = async (e) => {
    e.preventDefault()
    if (emailChangeActionRef.current) return
    const trimmedCode = verificationCode.trim()
    if (!trimmedCode) {
      const nextErrors = { code: 'Please enter the 6-digit verification code' }
      setEmailChangeFieldErrors(nextErrors)
      setEmailChangeError('')
      focusFirstInvalidField({ code: verificationCodeRef }, nextErrors)
      return
    }

    setEmailChangeFieldErrors({})
    emailChangeActionRef.current = true
    setConfirmingEmailChange(true)
    setEmailChangeError('')
    try {
      const response = await api.post('/api/auth/email-change/confirm', {
        code: trimmedCode,
      })
      const confirmedEmail = response?.data?.email || activePendingEmail
      const message =
        response?.data?.message ||
        'Email address updated. Please sign in again with your new email.'
      setVerificationCode('')
      try {
        const remembered = localStorage.getItem('remembered_email')
        if (remembered && (!userEmail || remembered.toLowerCase() === userEmail.toLowerCase())) {
          localStorage.removeItem('remembered_email')
        }
      } catch {
        // storage may be unavailable (private mode) — redirect still succeeds
      }
      logout()
      navigate('/login', { state: { message, email: confirmedEmail } })
    } catch (err) {
      logApiFailure('Error confirming email change:', err)
      setEmailChangeError(getApiError(err, 'Failed to confirm email change'))
    } finally {
      emailChangeActionRef.current = false
      setConfirmingEmailChange(false)
    }
  }

  const handleResendEmailCode = async () => {
    if (emailChangeActionRef.current) return
    emailChangeActionRef.current = true
    setResendingEmailCode(true)
    setEmailChangeError('')
    setEmailChangeFieldErrors({})
    try {
      const response = await api.post('/api/auth/email-change/resend')
      const message =
        response?.data?.message ||
        'If the email address is eligible, a verification code has been sent.'
      toast.success(message)
    } catch (err) {
      logApiFailure('Error resending email change code:', err)
      setEmailChangeError(getApiError(err, 'Failed to resend verification code'))
    } finally {
      emailChangeActionRef.current = false
      setResendingEmailCode(false)
    }
  }

  const handleCancelEmailChange = async () => {
    if (emailChangeActionRef.current) return
    emailChangeActionRef.current = true
    setCancellingEmailChange(true)
    setEmailChangeError('')
    try {
      await api.delete('/api/auth/email-change')
      pendingEmailFocusTargetRef.current = 'newEmail'
      setActivePendingEmail('')
      setVerificationCode('')
      setEmailChangeFieldErrors({})
      if (typeof triggerRefreshProfile === 'function') {
        void triggerRefreshProfile()
      }
      toast.success('Pending email change request cancelled')
    } catch (err) {
      logApiFailure('Error cancelling email change:', err)
      setEmailChangeError(getApiError(err, 'Failed to cancel email change request'))
    } finally {
      emailChangeActionRef.current = false
      setCancellingEmailChange(false)
    }
  }

  const handleChangePassword = async (e) => {
    e.preventDefault()
    if (changingPasswordRef.current) return
    const nextErrors = {}
    if (passwords.new.length < 8) {
      nextErrors.new = 'Password must be at least 8 characters'
    }
    if (passwords.new !== passwords.confirm) {
      nextErrors.confirm = 'New passwords do not match'
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors)
      focusFirstInvalidField(
        {
          current: currentPasswordRef,
          new: newPasswordRef,
          confirm: confirmPasswordRef,
        },
        nextErrors
      )
      return
    }
    setFieldErrors({})
    changingPasswordRef.current = true
    setChangingPassword(true)
    setPasswordError('')
    try {
      const payload = hasPassword
        ? { current_password: passwords.current, new_password: passwords.new }
        : { new_password: passwords.new }
      await api.patch('/api/auth/change-password', payload)
      // A successful change revokes the current JWT server-side. Keeping the
      // in-memory token alive would only buy one request before a 401 bounced
      // the user to /login with no explanation, so end the session here and
      // carry the reason into the sign-in screen. No success toast: there is
      // nothing the user can do while still "signed in".
      setPasswords({ current: '', new: '', confirm: '' })
      logout()
      navigate('/login', {
        state: {
          message: hasPassword
            ? 'Password changed. Please sign in again.'
            : 'Password set. Please sign in again.',
        },
      })
    } catch (err) {
      logApiFailure('Error changing password:', err)
      setPasswordError(
        getApiError(err, hasPassword ? 'Failed to change password' : 'Failed to set password')
      )
    } finally {
      changingPasswordRef.current = false
      setChangingPassword(false)
    }
  }

  const handleDownloadData = async () => {
    if (exportingDataRef.current) return
    exportingDataRef.current = true
    setExportingData(true)
    try {
      const response = await api.get('/api/auth/export', {
        responseType: 'blob',
        cacheFor: 0,
      })
      const blob =
        response.data instanceof Blob
          ? response.data
          : new Blob([response.data], { type: 'application/zip' })
      const filename = parseExportFilename(response.headers?.['content-disposition'])
      downloadBlob(blob, filename)
      toast.success('Your data export download has started')
    } catch (err) {
      logApiFailure('Error exporting account data:', err)
      toast.error(await getApiErrorAsync(err, 'Failed to export your personal data'))
    } finally {
      exportingDataRef.current = false
      setExportingData(false)
    }
  }

  const openDeleteDialog = () => {
    setDeletePassword('')
    setDeleteEmail('')
    setDeletePhrase('')
    setDeleteError('')
    setDeleteFieldErrors({})
    setDeleteDialogOpen(true)
  }

  const closeDeleteDialog = () => {
    if (deletingAccount) return
    setDeleteDialogOpen(false)
    setDeletePassword('')
    setDeleteEmail('')
    setDeletePhrase('')
    setDeleteError('')
    setDeleteFieldErrors({})
  }

  const handleDeleteAccount = async (e) => {
    e.preventDefault()
    if (deletingAccountRef.current) return

    const nextErrors = {}
    if (hasPassword) {
      if (!deletePassword) {
        nextErrors.password = 'Please enter your current password to confirm'
      }
    } else {
      if (!deleteEmail.trim()) {
        nextErrors.email = 'Please enter your account email address to confirm'
      }
      if (deletePhrase.trim().toUpperCase() !== 'DELETE') {
        nextErrors.phrase = 'Please type "DELETE" to confirm account deletion'
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setDeleteFieldErrors(nextErrors)
      setDeleteError('')
      focusFirstInvalidField(
        {
          password: deletePasswordRef,
          email: deleteEmailRef,
          phrase: deletePhraseRef,
        },
        nextErrors
      )
      return
    }

    setDeleteFieldErrors({})
    deletingAccountRef.current = true
    setDeletingAccount(true)
    setDeleteError('')
    try {
      const payload = hasPassword
        ? { password: deletePassword }
        : {
            confirm_email: deleteEmail.trim(),
            confirmation_phrase: deletePhrase.trim(),
          }
      const response = await api.delete('/api/auth/account', { data: payload })
      const cancellationEmailSent = response?.data?.cancellation_email_sent !== false
      const deletionScheduledFor = response?.data?.deletion_scheduled_for || null
      const message =
        response?.data?.message ||
        'Your account is scheduled for deletion. Check your email for a link to cancel.'
      setDeleteDialogOpen(false)
      logout()
      if (cancellationEmailSent) {
        navigate('/login', {
          state: { message },
        })
      } else {
        navigate('/login', {
          state: {
            warning:
              'Your account is scheduled for deletion, but we could not send the cancellation email.',
            deletionScheduledFor,
            supportSubject: 'Cancel scheduled account deletion',
          },
        })
      }
    } catch (err) {
      logApiFailure('Error deleting account:', err)
      setDeleteError(getApiError(err, 'Failed to delete account'))
    } finally {
      deletingAccountRef.current = false
      setDeletingAccount(false)
    }
  }

  const openDeactivateDialog = () => {
    setDeactivateError('')
    setDeactivateDialogOpen(true)
  }

  const closeDeactivateDialog = () => {
    if (deactivating) return
    setDeactivateDialogOpen(false)
    setDeactivateError('')
  }

  const performDeactivateAccount = async () => {
    try {
      setDeactivateError('')
      setDeactivating(true)
      await api.patch('/api/auth/deactivate')
      toast.success('Account deactivated successfully')
      // Deactivating ends the session, so it must go through the same logout
      // path as the Logout button: clearing only the storage mirror would leave
      // the in-memory JWT and both server-state caches alive for the next
      // account to inherit.
      logout()
      navigate('/login')
    } catch (err) {
      logApiFailure('Error deactivating account:', err)
      setDeactivateError(getApiError(err, 'Failed to deactivate account'))
    } finally {
      setDeactivating(false)
    }
  }

  const isGoogleConnected = Boolean(googleLinked || loginMethod === 'google')

  return (
    <>
      <section id="security" className="surface-card p-8 scroll-mt-24">
        <div className="flex items-center gap-3 mb-8">
          <div className="w-8 h-8 rounded-pill bg-primary-500/10 flex items-center justify-center">
            <Lock className="w-5 h-5 text-primary-600 dark:text-primary-400" />
          </div>
          <Heading level={2} variant="section">Security & Account</Heading>
        </div>

        <div className="space-y-6">
          <div className="p-6 rounded-card border border-hairline">
            <div className="flex items-center justify-between">
              <div>
                <p className="app-label">Account Status</p>
                <p className={`text-title mt-1 ${accountActive ? 'text-success-ink' : 'text-error-ink'}`}>
                  {accountActive ? 'Active' : 'Deactivated'}
                </p>
              </div>
              <CheckCircle className={`w-8 h-8 ${accountActive ? 'text-success-ink' : 'text-error-ink'}`} />
            </div>
          </div>

          {/* Sign-in Methods */}
          <div className="rounded-card border border-hairline overflow-hidden">
            <div className="px-6 py-4 border-b border-hairline">
              <Heading level={3} variant="subsection">Sign-in Methods</Heading>
            </div>

            {googleError && (
              <div className="px-6 pt-4">
                <p
                  role="alert"
                  className="rounded-card border border-error/25 bg-error/10 p-3 text-caption font-medium text-error-ink"
                >
                  {googleError}
                </p>
              </div>
            )}

            {/* Google row */}
            <div className="p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-hairline">
              <div className="flex items-start gap-3.5">
                <div className="w-9 h-9 rounded-card border border-hairline bg-surface flex items-center justify-center shrink-0 mt-0.5">
                  <svg className="w-4 h-4" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="#4285F4"
                      d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.665-5.17 3.665-9.17Z"
                    />
                    <path
                      fill="#34A853"
                      d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.11-6.72-4.96H1.29v3.14C3.26 21.3 7.31 24 12 24Z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.28 14.24c-.24-.72-.38-1.49-.38-2.24s.14-1.52.38-2.24V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.99-3.14Z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.99 3.14c.95-2.85 3.6-4.96 6.72-4.96Z"
                    />
                  </svg>
                </div>
                <div>
                  <p className="font-semibold text-ink text-body">Google</p>
                  {isGoogleConnected ? (
                    <p className="text-caption font-medium text-success-ink mt-0.5">
                      {userEmail ? `${userEmail} · Connected` : 'Connected'}
                    </p>
                  ) : (
                    <p className="text-caption text-ink-muted mt-0.5">
                      Not connected — link Google for one-click sign-in
                    </p>
                  )}
                </div>
              </div>

              <div className="flex flex-col sm:items-end gap-1.5 shrink-0">
                {isGoogleConnected ? (
                  <>
                    <button
                      type="button"
                      onClick={handleUnlinkGoogle}
                      disabled={!hasPassword || unlinkingGoogle}
                      aria-busy={unlinkingGoogle}
                      className="app-btn-secondary app-btn-sm disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Unlink Google
                    </button>
                    {!hasPassword && (
                      <p className="text-xs text-ink-muted sm:text-right">
                        Set a password first to unlink Google
                      </p>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={handleLinkGoogle}
                    disabled={linkingGoogle}
                    aria-busy={linkingGoogle}
                    className="app-btn-secondary app-btn-sm disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Link Google
                  </button>
                )}
              </div>
            </div>

            {/* Email & Password row */}
            <div className="p-6 flex items-start gap-3.5">
              <div className="w-9 h-9 rounded-card border border-hairline bg-surface-sunken flex items-center justify-center shrink-0 text-ink-muted mt-0.5">
                <Lock className="w-4 h-4" aria-hidden="true" />
              </div>
              <div>
                <p className="font-semibold text-ink text-body">Email &amp; Password</p>
                {hasPassword ? (
                  <p className="text-caption font-medium text-success-ink mt-0.5">
                    Password set — sign in with email and password
                  </p>
                ) : (
                  <p className="text-caption text-ink-muted mt-0.5">
                    Not set — create a password to sign in with email
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Change Email Address */}
          <div id="change-email" className="p-6 rounded-card border border-hairline scroll-mt-24">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-hairline">
              <Heading level={3} variant="subsection">Change Email Address</Heading>
              {userEmail && (
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="text-caption text-ink-muted">
                    Current Email:{' '}
                    <strong className="font-semibold text-ink">{userEmail}</strong>
                  </span>
                  {isVerified && (
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-pill text-caption font-semibold bg-success/15 text-success-ink">
                      Verified
                    </span>
                  )}
                </div>
              )}
            </div>

            {!hasPassword ? (
              <div className="mt-5 rounded-card border border-hairline bg-surface-sunken p-4">
                <p className="text-body text-ink-muted">
                  Email changes are not available for accounts that sign in with Google. Your
                  primary email is managed by your sign-in provider. Contact{' '}
                  <a
                    href={buildSupportMailto({ subject: 'Change primary email' })}
                    className="font-medium text-primary-600 dark:text-primary-400 hover:underline"
                  >
                    {SUPPORT_EMAIL}
                  </a>{' '}
                  if you need to update it.
                </p>
              </div>
            ) : activePendingEmail ? (
              <div className="mt-5 space-y-5">
                <div className="rounded-card border border-primary-500/20 bg-primary-500/10 p-4 flex items-start gap-3">
                  <Info
                    className="w-5 h-5 text-primary-600 dark:text-primary-400 mt-0.5 shrink-0"
                    aria-hidden="true"
                  />
                  <p className="text-body text-ink">
                    If{' '}
                    <strong className="font-semibold text-primary-700 dark:text-primary-300">
                      {activePendingEmail}
                    </strong>{' '}
                    is eligible, a verification code has been sent. Enter the 6-digit code within
                    15 minutes to switch your account email.
                  </p>
                </div>

                <form onSubmit={handleConfirmEmailChange} noValidate className="space-y-4">
                  <FormField
                    ref={verificationCodeRef}
                    id="email-change-verification-code"
                    label="Verification Code"
                    labelClassName="app-label block mb-1.5"
                    wrapperClassName="max-w-sm"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    aria-required="true"
                    placeholder="Enter 6-digit code"
                    value={verificationCode}
                    onChange={(e) => {
                      setVerificationCode(e.target.value)
                      if (emailChangeFieldErrors.code) {
                        setEmailChangeFieldErrors((prev) => ({ ...prev, code: '' }))
                      }
                      if (emailChangeError) setEmailChangeError('')
                    }}
                    error={emailChangeFieldErrors.code}
                    className={fieldClass}
                  />

                  {emailChangeError && (
                    <p
                      role="alert"
                      className="rounded-card border border-error/25 bg-error/10 p-3 text-caption font-medium text-error-ink"
                    >
                      {emailChangeError}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        type="submit"
                        disabled={
                          confirmingEmailChange || resendingEmailCode || cancellingEmailChange
                        }
                        aria-busy={confirmingEmailChange}
                        className={`${buttonClass} disabled:cursor-not-allowed disabled:opacity-60`}
                      >
                        {confirmingEmailChange ? 'Confirming…' : 'Confirm Email Change'}
                      </button>
                      <button
                        type="button"
                        onClick={handleResendEmailCode}
                        disabled={
                          confirmingEmailChange || resendingEmailCode || cancellingEmailChange
                        }
                        aria-busy={resendingEmailCode}
                        className="app-btn-secondary disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {resendingEmailCode ? 'Sending…' : 'Resend Code'}
                      </button>
                      <button
                        type="button"
                        onClick={handleCancelEmailChange}
                        disabled={
                          confirmingEmailChange || resendingEmailCode || cancellingEmailChange
                        }
                        aria-busy={cancellingEmailChange}
                        className="px-3 py-2.5 rounded-card text-body font-semibold text-primary-600 dark:text-primary-400 hover:bg-primary-500/10 transition-colors disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        {cancellingEmailChange ? 'Cancelling…' : 'Cancel Request'}
                      </button>
                    </div>
                  </div>
                </form>
              </div>
            ) : (
              <form onSubmit={handleRequestEmailChange} noValidate className="mt-5 space-y-4">
                <p className="text-caption text-ink-muted">
                  Update the email address you use for sign-in, password recovery, and account
                  security notices. Your current email stays active until you verify the new
                  inbox.
                </p>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <FormField
                    ref={newEmailRef}
                    id="new-email-address"
                    label="New Email Address"
                    labelClassName="app-label block mb-1.5"
                    type="email"
                    autoComplete="email"
                    aria-required="true"
                    placeholder="Enter new email address"
                    value={newEmail}
                    onChange={(e) => {
                      setNewEmail(e.target.value)
                      if (emailChangeFieldErrors.newEmail) {
                        setEmailChangeFieldErrors((prev) => ({ ...prev, newEmail: '' }))
                      }
                      if (emailChangeError) setEmailChangeError('')
                    }}
                    error={emailChangeFieldErrors.newEmail}
                    className={fieldClass}
                  />

                  <PasswordInput
                    ref={emailChangePasswordRef}
                    id="email-change-account-password"
                    label="Account Password"
                    labelClassName="app-label block mb-1.5"
                    autoComplete="current-password"
                    aria-required="true"
                    placeholder="Enter current password"
                    value={emailChangePassword}
                    onChange={(e) => {
                      setEmailChangePassword(e.target.value)
                      if (emailChangeFieldErrors.password) {
                        setEmailChangeFieldErrors((prev) => ({ ...prev, password: '' }))
                      }
                      if (emailChangeError) setEmailChangeError('')
                    }}
                    error={emailChangeFieldErrors.password}
                    className={`${fieldClass} pr-10`}
                    showLabel="Show account password"
                    hideLabel="Hide account password"
                  />
                </div>

                {emailChangeError && (
                  <p
                    role="alert"
                    className="rounded-card border border-error/25 bg-error/10 p-3 text-caption font-medium text-error-ink"
                  >
                    {emailChangeError}
                  </p>
                )}

                <div>
                  <button
                    type="submit"
                    disabled={requestingEmailChange}
                    aria-busy={requestingEmailChange}
                    className={`${buttonClass} disabled:cursor-not-allowed disabled:opacity-60`}
                  >
                    {requestingEmailChange ? 'Sending Code…' : 'Send Verification Code'}
                  </button>
                </div>
              </form>
            )}
          </div>

          {/* Set / Change Password */}
          <form onSubmit={handleChangePassword} noValidate className="p-6 rounded-card border border-hairline">
            <div className="mb-6">
              <Heading level={3} variant="subsection">
                {hasPassword ? 'Change Password' : 'Set Password'}
              </Heading>
              {!hasPassword && (
                <p className="text-caption text-ink-muted mt-1">
                  Create a password so you can sign in with either email or Google.
                </p>
              )}
            </div>
            <div className="space-y-4">
              {hasPassword && (
                <PasswordInput
                  ref={currentPasswordRef}
                  id="current-password"
                  label="Current Password"
                  autoComplete="current-password"
                  value={passwords.current}
                  onChange={(e) => {
                    setPasswords({ ...passwords, current: e.target.value })
                    if (fieldErrors.current) setFieldErrors((prev) => ({ ...prev, current: '' }))
                  }}
                  error={fieldErrors.current}
                  className={`${fieldClass} pr-10`}
                  showLabel="Show current password"
                  hideLabel="Hide current password"
                />
              )}

              <PasswordInput
                ref={newPasswordRef}
                id="new-password"
                label="New Password"
                autoComplete="new-password"
                value={passwords.new}
                onChange={(e) => {
                  setPasswords({ ...passwords, new: e.target.value })
                  if (fieldErrors.new) setFieldErrors((prev) => ({ ...prev, new: '' }))
                }}
                error={fieldErrors.new}
                className={`${fieldClass} pr-10`}
                showLabel="Show new password"
                hideLabel="Hide new password"
              />

              <PasswordInput
                ref={confirmPasswordRef}
                id="confirm-password"
                label="Confirm New Password"
                autoComplete="new-password"
                value={passwords.confirm}
                onChange={(e) => {
                  setPasswords({ ...passwords, confirm: e.target.value })
                  if (fieldErrors.confirm) setFieldErrors((prev) => ({ ...prev, confirm: '' }))
                }}
                error={fieldErrors.confirm}
                className={`${fieldClass} pr-10`}
                showLabel="Show confirmation password"
                hideLabel="Hide confirmation password"
              />

              {passwordError && (
                <p
                  role="alert"
                  className="rounded-card border border-error/25 bg-error/10 p-3 text-caption font-medium text-error-ink"
                >
                  {passwordError}
                </p>
              )}

              <button
                type="submit"
                disabled={changingPassword}
                aria-busy={changingPassword}
                className={`${buttonClass} w-full disabled:cursor-not-allowed disabled:opacity-60`}
              >
                {hasPassword ? 'Update Password' : 'Set Password'}
              </button>
            </div>
          </form>

          {/* Data & Privacy */}
          <div className="p-6 rounded-card border border-hairline">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
              <div>
                <Heading level={3} variant="subsection">Data & Privacy</Heading>
                <p className="text-caption text-ink-muted mt-1">
                  Download a ZIP archive of your profile, parsed resumes, applications, interviews,
                  learning paths, credit history, and uploaded files.
                </p>
              </div>
              <button
                type="button"
                onClick={handleDownloadData}
                disabled={exportingData}
                aria-busy={exportingData}
                className="app-btn-secondary shrink-0 inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Download className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{exportingData ? 'Preparing Archive…' : 'Download My Data'}</span>
              </button>
            </div>
          </div>

          {/* Danger Zone */}
          <div className="p-6 rounded-card border border-error/25 bg-error/5">
            <Heading level={3} className="font-bold text-error-ink mb-2">Danger Zone</Heading>
            <p className="text-caption text-ink-muted mb-4">
              Deactivating pauses access until support reactivates your account. Deleting
              deactivates your account immediately and permanently erases your account, resumes,
              and all activity after a 7-day grace period. We&apos;ll email you a link to cancel
              during that window.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                onClick={openDeactivateDialog}
                disabled={!accountActive}
                className={
                  accountActive
                    ? 'app-btn-secondary w-full h-auto px-6 py-3'
                    : 'w-full px-6 py-3 rounded-card transition font-semibold bg-surface-sunken text-ink-subtle cursor-not-allowed'
                }
              >
                Deactivate Account
              </button>
              <button
                type="button"
                onClick={openDeleteDialog}
                className="app-btn-danger w-full h-auto px-6 py-3 inline-flex items-center justify-center gap-2"
              >
                <Trash2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>Delete Account</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <ConfirmDialog
        isOpen={deactivateDialogOpen}
        title="Deactivate your account?"
        message="Your account will be deactivated and you will be signed out. You will need to contact support to reactivate it."
        error={deactivateError}
        confirmLabel="Deactivate Account"
        destructive
        loading={deactivating}
        onConfirm={performDeactivateAccount}
        onClose={closeDeactivateDialog}
      >
        <p className="text-caption text-ink-muted">
          Need help or want to reactivate later?{' '}
          <a
            href={buildSupportMailto({ subject: 'CareerSync Account Reactivation' })}
            className="font-semibold text-primary-600 hover:underline dark:text-primary-400"
          >
            {SUPPORT_EMAIL}
          </a>
        </p>
      </ConfirmDialog>

      <Modal
        isOpen={deleteDialogOpen}
        onClose={closeDeleteDialog}
        title="Schedule account deletion?"
        error={deleteError}
        size="sm"
        closeOnOverlayClick={!deletingAccount}
        closeOnEscape={!deletingAccount}
      >
        <form onSubmit={handleDeleteAccount} noValidate className="space-y-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-card bg-error/10 border border-error/25 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-5 h-5 text-error-ink" aria-hidden="true" />
            </div>
            <p className="text-sm text-ink-muted leading-relaxed">
              Your account will be deactivated immediately. After a 7-day grace period, your
              profile, uploaded resumes, applications, interviews, learning paths, and credit
              history will be permanently erased. We&apos;ll email you a link to cancel the
              deletion during that window.
            </p>
          </div>

          {hasPassword ? (
            <PasswordInput
              ref={deletePasswordRef}
              id="delete-account-password"
              label="Current Password"
              autoComplete="current-password"
              aria-required="true"
              value={deletePassword}
              onChange={(e) => {
                setDeletePassword(e.target.value)
                if (deleteFieldErrors.password) {
                  setDeleteFieldErrors((prev) => ({ ...prev, password: '' }))
                }
                if (deleteError) setDeleteError('')
              }}
              error={deleteFieldErrors.password}
              className={`${fieldClass} pr-10`}
              showLabel="Show account deletion password"
              hideLabel="Hide account deletion password"
            />
          ) : (
            <div className="space-y-3">
              <FormField
                ref={deleteEmailRef}
                id="delete-account-email"
                label="Confirm your email address"
                labelClassName="app-label block mb-1.5"
                type="email"
                autoComplete="email"
                aria-required="true"
                placeholder={userEmail || 'you@example.com'}
                value={deleteEmail}
                onChange={(e) => {
                  setDeleteEmail(e.target.value)
                  if (deleteFieldErrors.email) {
                    setDeleteFieldErrors((prev) => ({ ...prev, email: '' }))
                  }
                  if (deleteError) setDeleteError('')
                }}
                error={deleteFieldErrors.email}
                className={fieldClass}
              />
              <FormField
                ref={deletePhraseRef}
                id="delete-account-phrase"
                label={
                  <>
                    Type <span className="font-mono font-bold text-ink">DELETE</span> to confirm
                  </>
                }
                labelClassName="app-label block mb-1.5"
                type="text"
                autoComplete="off"
                aria-required="true"
                placeholder="DELETE"
                value={deletePhrase}
                onChange={(e) => {
                  setDeletePhrase(e.target.value)
                  if (deleteFieldErrors.phrase) {
                    setDeleteFieldErrors((prev) => ({ ...prev, phrase: '' }))
                  }
                  if (deleteError) setDeleteError('')
                }}
                error={deleteFieldErrors.phrase}
                className={fieldClass}
              />
            </div>
          )}

          <div className="pt-2 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={closeDeleteDialog}
              disabled={deletingAccount}
              className="app-btn-secondary app-btn-sm"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={deletingAccount}
              aria-busy={deletingAccount}
              className="app-btn-danger app-btn-sm inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span>{deletingAccount ? 'Scheduling…' : 'Schedule Account Deletion'}</span>
            </button>
          </div>
        </form>
      </Modal>
    </>
  )
}
