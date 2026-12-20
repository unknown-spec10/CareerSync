import { useState, useEffect, useRef } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { 
  Menu, X, LayoutDashboard, Briefcase, LogOut, 
  User, Sparkles, BookOpen, Sun, Moon 
} from 'lucide-react'
import secureStorage from '../utils/secureStorage'
import { logout } from '../utils/logout'
import { useTheme } from '../hooks/useTheme'

const iconButton = 'inline-flex h-10 w-10 items-center justify-center rounded-full border border-hairline bg-surface-raised text-ink-muted shadow-soft-xs transition-colors duration-200 hover:border-hairline-strong hover:text-ink'

export default function Navbar() {
  const [scrolled, setScrolled] = useState(false)
  const [navbarVisible, setNavbarVisible] = useState(true)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [user, setUser] = useState(null)
  const { theme, toggleTheme } = useTheme()
  const location = useLocation()
  const navigate = useNavigate()
  const previousScrollY = useRef(0)
  const navRef = useRef(null)
  const mobileMenuOpenRef = useRef(false)
  const keyboardFocusInNavRef = useRef(false)
  const pointerDownRef = useRef(false)

  useEffect(() => {
    mobileMenuOpenRef.current = mobileMenuOpen
  }, [mobileMenuOpen])

  // One scroll listener for the whole component. The previous version kept
  // `prevScrollY` in state, so every scroll tick re-registered the listener
  // and re-decoded the stored user.
  useEffect(() => {
    const handleScroll = () => {
      const currentScrollY = window.scrollY
      const focusInNav = keyboardFocusInNavRef.current

      if (currentScrollY < previousScrollY.current || currentScrollY < 20) {
        setNavbarVisible(true)
      } else if (
        currentScrollY > previousScrollY.current &&
        currentScrollY > 100 &&
        !focusInNav &&
        !mobileMenuOpenRef.current
      ) {
        setNavbarVisible(false)
      }

      setScrolled(currentScrollY > 20)
      previousScrollY.current = currentScrollY
    }

    window.addEventListener('scroll', handleScroll, { passive: true })
    return () => window.removeEventListener('scroll', handleScroll)
  }, [])

  // Re-read the stored user when the route changes (login/logout/navigation).
  useEffect(() => {
    setUser(secureStorage.getItem('user'))
  }, [location.pathname])

  // Anchor links point at "/#features" so they work from any public page. On
  // the landing page itself we scroll directly; arriving from elsewhere lands
  // here and this effect does the scroll.
  useEffect(() => {
    if (location.pathname !== '/' || !location.hash) return
    const id = location.hash.slice(1)
    const target = document.getElementById(id)
    if (!target) return
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    target.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' })
  }, [location.pathname, location.hash])

  const handleLogout = () => {
    logout()
    setUser(null)
    navigate('/login')
  }

  const handleNavClick = (event, targetId) => {
    if (location.pathname !== '/') return
    event.preventDefault()
    const target = document.getElementById(targetId)
    if (!target) return
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    target.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' })
  }

  // Define navigation links based on user role
  const getNavLinks = () => {
    if (!user) {
      // Public landing page links
      return [
        { to: '/#features', label: 'Features', targetId: 'features' },
        { to: '/#how-it-works', label: 'How It Works', targetId: 'how-it-works' },
        { to: '/#pricing', label: 'Pricing', targetId: 'pricing' }
      ]
    }

    switch (user.role) {
      case 'student':
        return [
          { to: '/student/dashboard', label: 'Dashboard', icon: LayoutDashboard },
          { to: '/student/profile', label: 'Profile', icon: User },
          { to: '/dashboard/interview', label: 'Practice', icon: Sparkles },
          { to: '/dashboard/learning-paths', label: 'Paths', icon: BookOpen },
          { to: '/jobs', label: 'Jobs', icon: Briefcase },
          { to: '/student/ai-guru', label: 'AI Guru', icon: Sparkles },
        ]
      case 'employer':
        return [
          { to: '/jobs', label: 'Jobs', icon: Briefcase },
          { to: '/no-portal', label: 'Account', icon: User },
        ]
      case 'admin':
        return [
          { to: '/admin/dashboard', label: 'Admin Dashboard', icon: LayoutDashboard },
          { to: '/jobs', label: 'Jobs', icon: Briefcase },
        ]
      default:
        return []
    }
  }

  const navLinks = getNavLinks()
  const isActive = (path) => {
    const [pathname, search = ''] = path.split('?')
    if (pathname === '/jobs' && location.pathname.startsWith('/job/')) return true
    return location.pathname === pathname && location.search === (search ? `?${search}` : '')
  }

  return (
    <nav
      ref={navRef}
      aria-label="Main navigation"
      onPointerDown={() => {
        pointerDownRef.current = true
      }}
      onFocus={() => {
        const pointerInitiated = pointerDownRef.current
        pointerDownRef.current = false
        if (pointerInitiated) {
          keyboardFocusInNavRef.current = false
          return
        }
        keyboardFocusInNavRef.current = true
        setNavbarVisible(true)
      }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return
        keyboardFocusInNavRef.current = false
        pointerDownRef.current = false
        if (window.scrollY > 100 && !mobileMenuOpenRef.current) {
          setNavbarVisible(false)
        }
      }}
      className={`fixed inset-x-0 top-0 z-50 transition-transform duration-300 ease-out has-[:focus-visible]:translate-y-0 ${
        navbarVisible ? 'translate-y-0' : '-translate-y-full'
      }`}
    >
      <div className={`nav-glass border-b transition-[border-color,box-shadow] duration-300 ${
        scrolled ? 'border-hairline shadow-soft-xs' : 'border-transparent'
      }`}>
        <div className="landing-shell">
          <div className="flex h-16 items-center justify-between gap-6 md:h-20">
            {/* Logo */}
            <Link to="/" className="group flex items-center gap-2.5">
              <img
                src="/logo-64.png"
                alt="CareerSync Logo"
                width="64"
                height="64"
                className="h-8 w-8 rounded-[10px] object-contain transition-transform duration-300 group-hover:scale-[1.04]"
              />
              <span className="font-display text-[1.0625rem] font-bold tracking-[-0.02em] text-ink transition-colors">
                CareerSync AI
              </span>
            </Link>

            {/* Desktop Nav Links */}
            <div className="hidden grow items-center justify-center gap-1 md:flex">
              {user ? (
                navLinks.map((link) => {
                  const Icon = link.icon
                  const active = isActive(link.to)
                  return (
                    <Link
                      key={link.to}
                      to={link.to}
                      aria-current={active ? 'page' : undefined}
                      className={`inline-flex items-center gap-2 rounded-full px-3.5 py-2 text-caption font-semibold transition-colors duration-200 ${
                        active
                          ? 'bg-primary-600 text-white shadow-soft-xs dark:bg-primary-500 dark:text-white'
                          : 'text-ink-muted hover:bg-surface-sunken hover:text-ink'
                      }`}
                    >
                      <Icon aria-hidden="true" className={`h-4 w-4 ${active ? 'text-white' : 'text-primary-500 dark:text-primary-400'}`} />
                      <span>{link.label}</span>
                    </Link>
                  )
                })
              ) : (
                // Public Landing Navigation links
                navLinks.map((link) => (
                  <Link
                    key={link.to}
                    to={link.to}
                    onClick={(e) => handleNavClick(e, link.targetId)}
                    className="rounded-full px-3.5 py-2 text-caption font-semibold text-ink-muted transition-colors duration-200 hover:bg-surface-sunken hover:text-ink"
                  >
                    {link.label}
                  </Link>
                ))
              )}
            </div>

            {/* Right Area: Theme Toggle & Login/Signup */}
            <div className="hidden items-center gap-2.5 md:flex">
              <button type="button" onClick={toggleTheme} className={iconButton} aria-label="Toggle Theme">
                {theme === 'light' ? <Moon aria-hidden="true" className="h-4 w-4" /> : <Sun aria-hidden="true" className="h-4 w-4" />}
              </button>

              {user ? (
                <>
                  {user.role === 'employer' && (
                    <span className="inline-flex items-center rounded-full border border-hairline bg-surface-sunken px-3 py-1 text-xs font-medium text-ink-muted">
                      Employer
                    </span>
                  )}
                  <button type="button"
                    onClick={handleLogout}
                    className="inline-flex items-center gap-2 rounded-full border border-hairline bg-transparent px-4 py-2.5 text-caption font-semibold text-ink-muted transition-colors duration-200 hover:border-hairline-strong hover:text-ink"
                  >
                    <LogOut aria-hidden="true" className="h-4 w-4" />
                    <span>Logout</span>
                  </button>
                </>
              ) : (
                <>
                  <Link 
                    to="/login" 
                    className="rounded-full px-3.5 py-2.5 text-caption font-semibold text-ink-muted transition-colors duration-200 hover:text-ink"
                  >
                    Log In
                  </Link>
                  <Link 
                    to="/register" 
                    className="inline-flex items-center rounded-full bg-primary-600 px-5 py-2.5 text-caption font-semibold text-white shadow-soft-xs transition-[background-color,box-shadow] duration-200 hover:bg-primary-700 hover:shadow-soft-sm dark:bg-primary-500 dark:hover:bg-primary-600"
                  >
                    Sign Up
                  </Link>
                </>
              )}
            </div>

            {/* Mobile menu toggle */}
            <div className="flex items-center gap-2 md:hidden">
              <button type="button" onClick={toggleTheme} className={iconButton} aria-label="Toggle Theme">
                {theme === 'light' ? <Moon aria-hidden="true" className="h-4 w-4" /> : <Sun aria-hidden="true" className="h-4 w-4" />}
              </button>
              <button type="button"
                onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
                className={iconButton}
                aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'}
                aria-expanded={mobileMenuOpen}
                aria-controls="mobile-navigation"
              >
                {mobileMenuOpen ? <X aria-hidden="true" className="h-5 w-5" /> : <Menu aria-hidden="true" className="h-5 w-5" />}
              </button>
            </div>
          </div>
        </div>

        {/* Mobile Navigation. The panel stays mounted and collapses its grid
            row in CSS (`.app-collapse`), so opening and closing both animate
            without a JS animation runtime in the entry chunk. `inert` keeps the
            closed panel's links out of the tab order and the a11y tree. */}
        <div
          id="mobile-navigation"
          className={`app-collapse grid border-t border-hairline bg-surface-overlay md:hidden ${
            mobileMenuOpen ? 'is-open' : ''
          }`}
          inert={mobileMenuOpen ? undefined : ''}
        >
          <div className="landing-shell space-y-1 py-4">
            {user ? (
              navLinks.map((link) => {
                const Icon = link.icon
                const active = isActive(link.to)
                return (
                  <Link
                    key={link.to}
                    to={link.to}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => setMobileMenuOpen(false)}
                    className={`flex items-center gap-2.5 rounded-card px-3 py-2.5 text-sm font-semibold transition-colors duration-200 ${
                      active
                        ? 'bg-primary-50 text-primary-700 dark:bg-primary-950/40 dark:text-primary-300'
                        : 'text-ink-muted hover:bg-surface-sunken hover:text-ink'
                    }`}
                  >
                    <Icon aria-hidden="true" className="h-5 w-5" />
                    <span>{link.label}</span>
                  </Link>
                )
              })
            ) : (
              navLinks.map((link) => (
                <Link
                  key={link.to}
                  to={link.to}
                  onClick={(e) => {
                    setMobileMenuOpen(false)
                    handleNavClick(e, link.targetId)
                  }}
                  className="block rounded-card px-3 py-2.5 text-sm font-semibold text-ink-muted transition-colors duration-200 hover:bg-surface-sunken hover:text-ink"
                >
                  {link.label}
                </Link>
              ))
            )}

            {/* Mobile Logout/Login */}
            {user ? (
              <div className="mt-3 border-t border-hairline pt-3">
                <button type="button"
                  onClick={() => {
                    handleLogout()
                    setMobileMenuOpen(false)
                  }}
                  className="flex w-full items-center justify-center gap-2 rounded-full border border-hairline px-3 py-2.5 text-sm font-semibold text-ink-muted transition-colors hover:border-hairline-strong hover:text-ink"
                >
                  <LogOut aria-hidden="true" className="h-4 w-4" />
                  <span>Logout</span>
                </button>
              </div>
            ) : (
              <div className="mt-3 flex flex-col gap-2 border-t border-hairline pt-3">
                <Link
                  to="/login"
                  className="flex justify-center rounded-full px-3 py-2.5 text-sm font-semibold text-ink-muted transition-colors hover:text-ink"
                  onClick={() => setMobileMenuOpen(false)}
                >
                  Log In
                </Link>
                <Link
                  to="/register"
                  className="flex justify-center rounded-full bg-primary-600 px-3 py-2.5 text-sm font-semibold text-white shadow-soft-xs dark:bg-primary-500"
                  onClick={() => setMobileMenuOpen(false)}
                >
                  Sign Up
                </Link>
              </div>
            )}
          </div>
        </div>
      </div>
    </nav>
  )
}
