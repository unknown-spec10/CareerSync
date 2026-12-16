import { Link, useNavigate } from 'react-router-dom'
import { Github, Linkedin } from 'lucide-react'
import secureStorage from '../utils/secureStorage'
import { logout } from '../utils/logout'

const socialLink =
  'inline-flex h-9 w-9 items-center justify-center rounded-pill border border-hairline bg-surface-raised text-ink-subtle shadow-soft-xs transition-colors duration-200 hover:border-hairline-strong hover:text-primary-700 dark:hover:text-primary-300'

const footerLink =
  'text-caption font-medium text-ink-muted transition-colors duration-200 hover:text-primary-700 dark:hover:text-primary-300'

export default function Footer() {
  const navigate = useNavigate()
  const user = secureStorage.getItem('user')
  const signedIn = Boolean(user)
  const isEmployer = user?.role === 'employer'

  const signOut = () => {
    logout()
    navigate('/login')
  }

  return (
    <footer className="border-t border-hairline bg-canvas py-section-sm font-body transition-colors">
      <div className="landing-shell max-w-6xl">
        <div className="mb-12 grid grid-cols-1 gap-10 md:grid-cols-4">
          {/* Brand */}
          <div className="col-span-1 space-y-4 md:col-span-2">
            <div className="flex items-center gap-2.5">
              <img
                src="/logo-64.png"
                alt="CareerSync Logo"
                width="64"
                height="64"
                className="h-8 w-8 rounded-[10px] object-contain"
              />
              <span className="font-display text-[1.0625rem] font-bold tracking-[-0.02em] text-ink">
                CareerSync AI
              </span>
            </div>
            <p className="max-w-md text-caption leading-relaxed text-ink-muted">
              A demo build: resume parsing, semantic job matching, mock
              interviews and learning paths, running on a seeded dataset.
            </p>
            <div className="flex gap-2.5 pt-2">
              <a
                href="https://github.com/unknown-spec10"
                aria-label="GitHub"
                target="_blank"
                rel="noopener noreferrer"
                className={socialLink}
              >
                <Github className="h-4 w-4" />
              </a>
              <a
                href="https://www.linkedin.com/in/deeppodder2005"
                aria-label="LinkedIn"
                target="_blank"
                rel="noopener noreferrer"
                className={socialLink}
              >
                <Linkedin className="h-4 w-4" />
              </a>
              <a
                href="https://x.com/deep_podder17"
                aria-label="X (Twitter)"
                target="_blank"
                rel="noopener noreferrer"
                className={socialLink}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  className="h-4 w-4"
                  aria-hidden="true"
                >
                  <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
                </svg>
              </a>
            </div>
          </div>

          {/* Platform — landing-page sections and the job board only */}
          <div>
            <h3 className="eyebrow mb-4">Platform</h3>
            <ul className="space-y-2.5">
              <li>
                <Link to="/#features" className={footerLink}>
                  Features
                </Link>
              </li>
              <li>
                <Link to="/#how-it-works" className={footerLink}>
                  How It Works
                </Link>
              </li>
              <li>
                <Link to="/#pricing" className={footerLink}>
                  Plans and Credits
                </Link>
              </li>
              <li>
                <Link to="/jobs" className={footerLink}>
                  Browse Jobs
                </Link>
              </li>
            </ul>
          </div>

          {/* Account */}
          <div>
            <h3 className="eyebrow mb-4">Account</h3>
            <ul className="space-y-2.5">
              {signedIn ? (
                <>
                  <li>
                    <Link
                      to={isEmployer ? '/no-portal' : '/dashboard'}
                      className={footerLink}
                    >
                      {isEmployer ? 'Portal' : 'Dashboard'}
                    </Link>
                  </li>
                  <li>
                    <button
                      type="button"
                      onClick={signOut}
                      className={footerLink}
                    >
                      Log Out
                    </button>
                  </li>
                </>
              ) : (
                <>
                  <li>
                    <Link to="/login" className={footerLink}>
                      Log In
                    </Link>
                  </li>
                  <li>
                    <Link to="/register" className={footerLink}>
                      Create Account
                    </Link>
                  </li>
                </>
              )}
              <li>
                <a href="mailto:support@careersync.com" className={footerLink}>
                  support@careersync.com
                </a>
              </li>
            </ul>
          </div>
        </div>

        {/* Bottom Bar */}
        <div className="flex flex-col items-center justify-between gap-4 border-t border-hairline pt-8 text-caption font-medium text-ink-subtle sm:flex-row">
          <div className="flex flex-col items-center gap-1.5 sm:items-start">
            <p>© {new Date().getFullYear()} CareerSync AI. Demo build.</p>
            <p className="flex flex-wrap items-center justify-center gap-1.5">
              <span>Developed by Deep Podder</span>
              <span aria-hidden="true">·</span>
              <a href="mailto:support@careersync.com" className={footerLink}>
                support@careersync.com
              </a>
            </p>
          </div>
        </div>
      </div>
    </footer>
  )
}
