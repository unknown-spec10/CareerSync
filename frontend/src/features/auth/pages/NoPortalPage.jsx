import { Link, useNavigate } from 'react-router-dom'
import { ArrowLeft, LogOut, ShieldAlert } from 'lucide-react'
import secureStorage from '../../../shared/utils/secureStorage'
import { logout } from '../../../shared/utils/logout'

/**
 * The destination for a signed-in role this demo has no portal for.
 *
 * `employer` is a real role in the API and the `Employer` model exists, but
 * there are no employer routes and no employer pages. Login and the route
 * guard used to fall back to `/student/dashboard`, whose guard admits only
 * students — so the user landed in the dashboard shell with no content.
 * Saying so explicitly (and offering a way out) is the honest screen.
 */
export default function NoPortalPage() {
  const navigate = useNavigate()
  const user = secureStorage.getItem('user')

  const handleSignOut = () => {
    logout()
    navigate('/login')
  }

  return (
    <div className="mx-auto flex min-h-[60vh] w-full max-w-md flex-col justify-center px-4 py-24">
      <div className="surface-card p-8 text-center">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-pill bg-warning/10">
          <ShieldAlert
            className="h-6 w-6 text-warning-ink"
            aria-hidden="true"
          />
        </div>
        <p className="eyebrow">Account</p>
        <h1 className="app-page-title mt-2">No portal for this role</h1>
        <p className="mt-3 text-body text-ink-muted">
          {user?.role === 'employer'
            ? 'This demo has no employer portal. The role exists in the API, but there are no employer screens.'
            : 'This demo has no portal for this account role.'}{' '}
          You are signed in; sign out to use another account, or keep browsing
          the public job listings.
        </p>
        <div className="mt-6 flex flex-col justify-center gap-2.5 sm:flex-row">
          <button
            type="button"
            onClick={handleSignOut}
            className="app-btn-primary"
          >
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
