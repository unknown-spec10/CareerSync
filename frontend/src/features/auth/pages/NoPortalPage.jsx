import { Link, useNavigate } from 'react-router-dom'
import { ArrowLeft, LogOut, ShieldAlert } from 'lucide-react'
import secureStorage from '../../../shared/utils/secureStorage'
import { logout } from '../../../shared/utils/logout'

/**
 * The destination for a signed-in role that does not have a dedicated portal yet.
 *
 * Existing employer accounts can sign in cleanly, see a plain explanation of
 * what is available, browse public job listings in read-only mode, or sign out.
 */
export default function NoPortalPage() {
  const navigate = useNavigate()
  const user = secureStorage.getItem('user')
  const isEmployer = user?.role === 'employer'

  const handleSignOut = () => {
    logout()
    navigate('/login')
  }

  return (
    <div className="mx-auto flex min-h-[60vh] w-full max-w-md flex-col justify-center px-4 py-24">
      <div className="surface-card p-8 text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-pill bg-warning/10">
          <ShieldAlert className="h-6 w-6 text-warning-ink" aria-hidden="true" />
        </div>
        <p className="eyebrow">Account</p>
        <h1 className="app-page-title mt-2">
          {isEmployer ? 'Employer portal is not available yet' : 'Account portal unavailable'}
        </h1>
        <p className="mt-3 text-body text-ink-muted">
          {isEmployer
            ? 'Employer tools such as posting jobs and reviewing applicants are not available yet.'
            : 'A workspace for this account type is not available yet.'}
          {' '}You can browse public job listings in read-only mode, or sign out to switch accounts.
        </p>
        <div className="mt-6 flex flex-col justify-center gap-2.5 sm:flex-row">
          <button type="button" onClick={handleSignOut} className="app-btn-primary">
            <LogOut className="h-4 w-4" aria-hidden="true" />
            <span>Sign out</span>
          </button>
          <Link to="/jobs" className="app-btn-secondary">
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>Browse jobs</span>
          </Link>
        </div>
      </div>
    </div>
  )
}
