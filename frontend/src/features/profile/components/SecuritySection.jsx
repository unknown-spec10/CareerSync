import { useRef, useState } from 'react'
import { CheckCircle, Eye, EyeOff, Lock } from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import api from '../../../shared/api/api'
import { getApiError } from '../../../shared/utils/apiError'
import { logApiFailure } from '../../../shared/utils/apiRetry'
import { logout } from '../../../shared/utils/logout'
import { focusFirstInvalidField } from '../../../shared/utils/formA11y'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import FormField from '../../../shared/components/FormField'

const fieldClass = 'app-input'
const buttonClass = 'app-btn-primary'

/**
 * Security and account: account status, the change-password form and the
 * deactivate danger zone.
 *
 * The password and deactivate flows own their own form/dialog state because
 * nothing outside this section reads it; the single toast queue is passed in so
 * every notice lands in the page's one `ToastContainer`.
 */
export default function SecuritySection({ accountActive, toast }) {
  const navigate = useNavigate()
  const [changingPassword, setChangingPassword] = useState(false)
  // The change-password form owns its failure inline. A wrong current password
  // is a form error, never a session expiry, so it is rendered here and not as
  // a toast (one failure, one channel).
  const [passwordError, setPasswordError] = useState('')
  const [fieldErrors, setFieldErrors] = useState({})
  const [passwords, setPasswords] = useState({ current: '', new: '', confirm: '' })
  const [showPasswords, setShowPasswords] = useState({ current: false, new: false, confirm: false })
  const [deactivateDialogOpen, setDeactivateDialogOpen] = useState(false)
  const [deactivating, setDeactivating] = useState(false)

  const currentPasswordRef = useRef(null)
  const newPasswordRef = useRef(null)
  const confirmPasswordRef = useRef(null)

  // Synchronous in-flight guards. The matching state drives the disabled UI,
  // but a ref is what stops a second click that arrives before React has
  // re-rendered with the new disabled attribute.
  const changingPasswordRef = useRef(false)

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
      await api.patch('/api/auth/change-password', {
        current_password: passwords.current,
        new_password: passwords.new,
      })
      // A successful change revokes the current JWT server-side. Keeping the
      // in-memory token alive would only buy one request before a 401 bounced
      // the user to /login with no explanation, so end the session here and
      // carry the reason into the sign-in screen. No success toast: there is
      // nothing the user can do while still "signed in".
      setPasswords({ current: '', new: '', confirm: '' })
      logout()
      navigate('/login', {
        state: { message: 'Password changed. Please sign in again.' },
      })
    } catch (err) {
      logApiFailure('Error changing password:', err)
      setPasswordError(getApiError(err, 'Failed to change password'))
    } finally {
      changingPasswordRef.current = false
      setChangingPassword(false)
    }
  }

  const performDeactivateAccount = async () => {
    try {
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
      toast.error(getApiError(err, 'Failed to deactivate account'))
    } finally {
      setDeactivating(false)
    }
  }

  return (
    <>
      <section id="security" className="surface-card p-8">
        <div className="flex items-center gap-3 mb-8">
          <div className="w-8 h-8 rounded-pill bg-primary-500/10 flex items-center justify-center">
            <Lock className="w-5 h-5 text-primary-600 dark:text-primary-400" />
          </div>
          <h3 className="app-section-title">Security & Account</h3>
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

          {/* Change Password */}
          <form onSubmit={handleChangePassword} noValidate className="p-6 rounded-card border border-hairline">
            <h4 className="font-bold text-ink mb-6">Change Password</h4>
            <div className="space-y-4">
              <FormField
                ref={currentPasswordRef}
                id="current-password"
                label="Current Password"
                type={showPasswords.current ? 'text' : 'password'}
                autoComplete="current-password"
                value={passwords.current}
                onChange={(e) => {
                  setPasswords({ ...passwords, current: e.target.value })
                  if (fieldErrors.current) setFieldErrors((prev) => ({ ...prev, current: '' }))
                }}
                error={fieldErrors.current}
                endAdornment={
                  <button
                    type="button"
                    aria-label={showPasswords.current ? 'Hide current password' : 'Show current password'}
                    aria-pressed={showPasswords.current}
                    onClick={() => setShowPasswords({ ...showPasswords, current: !showPasswords.current })}
                    className="text-ink-subtle hover:text-ink"
                  >
                    {showPasswords.current ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                }
                className={`${fieldClass} pr-10`}
              />

              <FormField
                ref={newPasswordRef}
                id="new-password"
                label="New Password"
                type={showPasswords.new ? 'text' : 'password'}
                autoComplete="new-password"
                value={passwords.new}
                onChange={(e) => {
                  setPasswords({ ...passwords, new: e.target.value })
                  if (fieldErrors.new) setFieldErrors((prev) => ({ ...prev, new: '' }))
                }}
                error={fieldErrors.new}
                endAdornment={
                  <button
                    type="button"
                    aria-label={showPasswords.new ? 'Hide new password' : 'Show new password'}
                    aria-pressed={showPasswords.new}
                    onClick={() => setShowPasswords({ ...showPasswords, new: !showPasswords.new })}
                    className="text-ink-subtle hover:text-ink"
                  >
                    {showPasswords.new ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                }
                className={`${fieldClass} pr-10`}
              />

              <FormField
                ref={confirmPasswordRef}
                id="confirm-password"
                label="Confirm New Password"
                type={showPasswords.confirm ? 'text' : 'password'}
                autoComplete="new-password"
                value={passwords.confirm}
                onChange={(e) => {
                  setPasswords({ ...passwords, confirm: e.target.value })
                  if (fieldErrors.confirm) setFieldErrors((prev) => ({ ...prev, confirm: '' }))
                }}
                error={fieldErrors.confirm}
                endAdornment={
                  <button
                    type="button"
                    aria-label={showPasswords.confirm ? 'Hide confirmation password' : 'Show confirmation password'}
                    aria-pressed={showPasswords.confirm}
                    onClick={() => setShowPasswords({ ...showPasswords, confirm: !showPasswords.confirm })}
                    className="text-ink-subtle hover:text-ink"
                  >
                    {showPasswords.confirm ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                }
                className={`${fieldClass} pr-10`}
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
                Update Password
              </button>
            </div>
          </form>

          {/* Danger Zone */}
          <div className="p-6 rounded-card border border-error/25 bg-error/5">
            <h4 className="font-bold text-error-ink mb-4">Danger Zone</h4>
            <button type="button"
              onClick={() => setDeactivateDialogOpen(true)}
              disabled={!accountActive}
              className={`w-full px-6 py-3 text-white rounded-card transition font-semibold ${
                accountActive
                  ? 'bg-error hover:bg-error/90 shadow-soft-xs'
                  : 'bg-surface-sunken text-ink-subtle cursor-not-allowed'
              }`}
            >
              Deactivate Account
            </button>
          </div>
        </div>
      </section>

      <ConfirmDialog
        isOpen={deactivateDialogOpen}
        title="Deactivate your account?"
        message="Your account will be deactivated and you will be signed out. You will need to contact support to reactivate it."
        confirmLabel="Deactivate Account"
        destructive
        loading={deactivating}
        onConfirm={performDeactivateAccount}
        onClose={() => !deactivating && setDeactivateDialogOpen(false)}
      />
    </>
  )
}
