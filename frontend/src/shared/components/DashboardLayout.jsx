import { Suspense, lazy, useState, useEffect, useRef, useMemo } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import {
  LayoutDashboard, Sparkles, BookOpen, Briefcase, LogOut,
  Menu, X, Bell, Sun, Moon, Coins, ChevronRight, ChevronLeft, Shield,
  ShieldCheck, Users, ClipboardList, HelpCircle
} from 'lucide-react'
import api from '../api/api'
import { loadCurrentUser, loadCredits, loadApplications, loadNotifications } from '../api/queries'
import secureStorage from '../utils/secureStorage'
import ProgressBar from './ProgressBar'
import ScrollableRegion from './ScrollableRegion'
import ErrorBoundary from './ErrorBoundary'
import HelpSupportModal from './HelpSupportModal'
import { logout } from '../utils/logout'
import { useTheme } from '../hooks/useTheme'
import { routeTitleFor } from '../utils/routeTitles'
import { useDialog } from '../hooks/useDialog'
import { useCachedQuery, invalidate, CACHE_KEYS } from '../hooks/useCachedQuery'

const CreditsDrawer = lazy(() => import('./CreditsDrawer'))

// Server-state keys and their TTLs live in the cache registry
// (`CACHE_KEYS.user` / `CACHE_KEYS.credits` / `CACHE_KEYS.applications`): this
// layout owns the wallet and the bell reads, and the profile page, upgrade page,
// recommendations hook, job board, job details, applications board and
// dashboard consume the same entries instead of declaring their own copies of
// the keys.

// Same route labels as the browser tab (shared/utils/routeTitles); only the
// unknown-path fallback differs here: the header shows the last path segment
// rather than the document title's "Not found".
function headerTitleFor(pathname) {
  return routeTitleFor(pathname) || pathname.split('/').filter(Boolean).pop()?.replace(/-/g, ' ') || 'Dashboard'
}

const NOTIFICATION_DOT_COLORS = {
  info: 'bg-primary-500 dark:bg-primary-400',
  warning: 'bg-warning',
  success: 'bg-success',
  interview: 'bg-interactive-purple',
  job_alert: 'bg-primary-600 dark:bg-primary-400',
}

function notificationFingerprint(list) {
  return list.map((item) => `${item.id}:${item.body}`).join('|')
}

function StudentWalletCard({
  credits,
  creditsError,
  creditsLoading,
  currentCredits,
  limitCredits,
  creditPct,
  walletColor,
  collapsed = false,
  onClick,
}) {
  return (
    <div className={collapsed ? 'relative group/wallet' : undefined}>
      <button
        type="button"
        onClick={onClick}
        aria-haspopup="dialog"
        className={`w-full rounded-card border border-hairline bg-surface-raised mb-sm mt-md shadow-soft-xs transition-colors duration-200 hover:border-hairline-strong text-left ${collapsed ? 'p-2 flex flex-col items-center gap-1.5' : 'p-md'}`}
      >
        <div className="flex justify-between items-center mb-xs w-full">
          <span className={collapsed ? 'sr-only' : 'text-overline text-ink-subtle'}>AI Credits</span>
          <Coins aria-hidden="true" className={`h-4 w-4 text-primary-600 dark:text-primary-400 ${collapsed ? 'mx-auto' : ''}`} />
        </div>
        {credits ? (
          collapsed ? (
            <div className="text-[11px] font-bold text-ink text-center">
              {currentCredits}
            </div>
          ) : (
            <>
              <div className="flex items-baseline gap-1.5 mb-xs">
                <span className="font-display text-title font-bold tabular-nums text-ink">{currentCredits}</span>
                <span className="font-body text-[11px] text-ink-subtle">available · {limitCredits}/week</span>
              </div>
              <ProgressBar
                decorative
                value={creditPct}
                min={0}
                max={100}
                className="w-full bg-hairline rounded-pill h-1.5 overflow-hidden"
                barClassName={`${walletColor} h-1.5 rounded-pill`}
              />
            </>
          )
        ) : creditsError ? (
          collapsed ? (
            <p className="text-caption font-semibold text-error-ink text-center text-[10px]">
              Unavailable
            </p>
          ) : (
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-caption font-semibold text-error-ink">Unavailable</span>
              <span className="font-body text-[11px] text-ink-subtle">Tap to retry</span>
            </div>
          )
        ) : (
          <p className={`text-caption font-semibold text-ink-subtle ${collapsed ? 'text-center text-[10px]' : ''}`}>
            {creditsLoading ? 'Loading…' : 'No credits yet'}
          </p>
        )}
      </button>

      {collapsed && (
        <div aria-hidden="true" className="absolute left-full ml-sm px-md py-sm rounded-card border border-hairline bg-surface-overlay text-ink text-caption shadow-soft opacity-0 group-hover/wallet:opacity-100 transition-opacity duration-200 pointer-events-none whitespace-nowrap z-50">
          {credits ? `${currentCredits} available · ${limitCredits}/week` : 'AI credits'}
        </div>
      )}
    </div>
  )
}

export default function DashboardLayout({ children }) {
  const location = useLocation()
  const navigate = useNavigate()
  const notificationPanelRef = useRef(null)
  const notificationFingerprintRef = useRef('')
  const seenFingerprintRef = useRef({ userId: null, fingerprint: null })

  const navigateRef = useRef(navigate)

  // State
  // The stored session user paints the first frame; the shared `user` query
  // below refreshes it from /api/auth/me.
  const [user, setUser] = useState(() => secureStorage.getItem('user'))
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [creditsOpen, setCreditsOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  // Theme lives in one place: the shared hook owns the class, the
  // <meta name="color-scheme"> hint, persistence and cross-tab sync.
  const { theme, toggleTheme } = useTheme()
  // Notifications combine persisted job alerts (loaded through the shared
  // `notifications` cache entry owned by `shared/api/queries.js`) with the
  // client-derived application/credit notices below.
  const [notifications, setNotifications] = useState([])
  const [hasNewNotifications, setHasNewNotifications] = useState(false)
  const [unreadNotificationCount, setUnreadNotificationCount] = useState(0)
  const [collapsed, setCollapsed] = useState(() => {
    return localStorage.getItem('sidebar-collapsed') === 'true'
  })

  const userId = user?.id
  const userRole = user?.role
  const isStudent = userRole === 'student'

  // Shared server state: the layout owns the wallet and the bell feed, and
  // every other consumer of a key renders the same entry instead of issuing its
  // own request. The requests themselves (and what a failure looks like) live
  // in `shared/api/queries.js`, which every consumer of these keys imports.
  const { data: freshUser } = useCachedQuery(CACHE_KEYS.user, loadCurrentUser)
  const {
    data: cachedCredits,
    error: creditsError,
    loading: creditsLoading,
    refetch: refetchCredits,
  } = useCachedQuery(
    CACHE_KEYS.credits,
    loadCredits,
    { enabled: isStudent }
  )
  // Rendering below treats "no balance yet" as null (wallet shows onboarding state).
  const credits = cachedCredits ?? null
  // The bell's application count/stage notifications come from the same entry
  // the job board's Applied badges and the applications page read. No snapshot
  // is tagged with a user id: the cache is identity-scoped (`endSession()` and
  // the token-derived namespace), so an entry visible here belongs to the
  // signed-in account.
  const { data: applicationsData, error: applicationsError } = useCachedQuery(
    CACHE_KEYS.applications,
    loadApplications,
    { enabled: isStudent }
  )
  const {
    data: serverNotificationsData,
    refetch: refetchNotifications,
  } = useCachedQuery(
    CACHE_KEYS.notifications,
    loadNotifications,
    { enabled: isStudent }
  )

  const toggleCollapse = () => {
    setCollapsed(prev => {
      const next = !prev
      localStorage.setItem('sidebar-collapsed', String(next))
      return next
    })
  }

  // Mobile navigation is a native modal drawer: the browser provides the
  // inert background, focus containment and Esc/back-gesture dismissal.
  const mobileDrawerRef = useDialog({
    open: mobileMenuOpen,
    onClose: () => setMobileMenuOpen(false),
  })

  // react-router derives the `navigate` callback from the current pathname, so
  // its identity changes on every route change. Keep it in a ref rather than an
  // effect dependency: the bootstrap below must run once per mount.
  useEffect(() => {
    navigateRef.current = navigate
  }, [navigate])

  // Mount-only bootstrap: the session user is already in state/storage, so this
  // only guards a missing session and keeps the profile-update channel wired.
  // Depending on `navigate` (or on `user`) would re-run it on every route change.
  useEffect(() => {
    if (!secureStorage.getItem('user')) {
      navigateRef.current('/login')
    }

    const handleProfileUpdate = () => {
      const updatedUser = secureStorage.getItem('user')
      if (updatedUser) {
        setUser(updatedUser)
      }
      // The cache still holds the pre-save copy; invalidate so any other
      // consumer of the `user` key revalidates instead of rendering it stale.
      invalidate(CACHE_KEYS.user)
    }
    window.addEventListener('userProfileUpdated', handleProfileUpdate)

    return () => {
      window.removeEventListener('userProfileUpdated', handleProfileUpdate)
    }
  }, [])

  // Persist the refreshed session user exactly as the old /api/auth/me effect
  // did, then paint it.
  useEffect(() => {
    if (!freshUser) return
    const storedUser = secureStorage.getItem('user')
    // No session in this tab: never adopt a cached profile (it belongs to a
    // session that ended) — the bootstrap above sends this visit to /login.
    if (!storedUser) return
    // No identity comparison here on purpose. Every session end (logout, token
    // expiry, 401, a new sign-in) goes through `endSession()`, which clears the
    // shared cache, and the cache is additionally namespaced by the
    // authenticated identity — so a `user` read visible to this layout always
    // belongs to the session that is signed in. Re-checking the id here used to
    // clear the cache and refetch, which turned one account switch into two
    // `/api/auth/me` reads; the boundary now guarantees it.
    secureStorage.setItem('user', freshUser)
    setUser(freshUser)
  }, [freshUser])

  // A hidden tab has nothing to render; the wallet is revalidated once when the
  // tab is shown again. This replaces the old 30 s poll — mutations invalidate
  // the key explicitly instead of waiting for a tick.
  useEffect(() => {
    if (!isStudent) return undefined
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        refetchCredits()
        refetchNotifications()
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [isStudent, refetchCredits, refetchNotifications])

  // Primitive inputs for the bell. Depend on values, never objects: a cached
  // `credits` revalidation replaces it with an equal-valued object and
  // /api/auth/me replaces `user`, and neither is a data change.
  const creditsLoaded = credits !== null
  const hasCreditsError = Boolean(creditsError)
  const creditBalance = credits?.current_credits
  const creditLimit = credits?.weekly_limit

  // A failed shared read still lets the rest of the bell derive (the welcome
  // and wallet items do not depend on the application list).
  const applicationsLoaded = applicationsData !== undefined || applicationsError !== null
  // Stable identity: a fresh `[]` per render would re-run the derivation
  // effect forever once the list is empty.
  const applicationsList = useMemo(() => applicationsData ?? [], [applicationsData])
  const serverJobAlerts = useMemo(
    () => serverNotificationsData?.notifications ?? [],
    [serverNotificationsData]
  )
  const serverUnreadAlertsCount = useMemo(() => {
    const serverCount = serverNotificationsData?.unread_count
    if (typeof serverCount === 'number') return serverCount
    return serverJobAlerts.filter((item) => !item.is_read).length
  }, [serverNotificationsData, serverJobAlerts])

  const readSeenFingerprint = (uid) => {
    if (!uid) return null
    try {
      return localStorage.getItem(`notifications-seen:${uid}`)
    } catch {
      return seenFingerprintRef.current.userId === uid
        ? seenFingerprintRef.current.fingerprint
        : null
    }
  }

  const writeSeenFingerprint = (uid, fingerprint) => {
    seenFingerprintRef.current = { userId: uid, fingerprint }
    if (!uid) return
    try {
      localStorage.setItem(`notifications-seen:${uid}`, fingerprint)
    } catch {
      // Restricted browser storage mode: keep in-memory seen state for this session.
    }
  }

  // Derived notices rebuild when the cached credits or applications reads
  // change; persisted job alerts arrive through the notifications cache entry.
  // Seen state is persisted per
  // user by fingerprint so remounting or revalidating equal data never
  // resurrects the unread dot until the derived items genuinely change.
  useEffect(() => {
    if (!userId) return
    // Admin notifications are not modelled yet; keep the bell empty rather
    // than calling student-only endpoints with an admin session.
    if (!isStudent) {
      notificationFingerprintRef.current = ''
      setNotifications([])
      setHasNewNotifications(false)
      setUnreadNotificationCount(0)
      return
    }

    // Wait for both shared reads to settle so the list and seen fingerprint
    // assemble in one pass without flashing the unread dot or onboarding prompt.
    if (!applicationsLoaded || creditsLoading) return

    const derivedList = []
    const apps = applicationsList

    // Welcome notification: only for onboarding students with no applicant
    // wallet yet (404 -> null) and no tracked applications; never on server error.
    if (!creditsLoaded && !hasCreditsError && !creditsLoading && apps.length === 0) {
      derivedList.push({
        id: 'welcome',
        title: 'Welcome to CareerSync',
        body: 'Ready to accelerate your career? Upload your resume to begin!',
        type: 'info',
        action: 'dashboard',
      })
    }

    // Credits Notification
    if (creditsLoaded) {
      const pct = creditLimit > 0 ? (creditBalance / creditLimit) * 100 : 0
      if (pct < 25) {
        derivedList.push({
          id: 'credits-low',
          title: 'Low Credits Warning',
          body: `Only ${creditBalance} credits left. Refill to avoid mock practice interruptions.`,
          type: 'warning',
          action: 'credits',
        })
      } else {
        derivedList.push({
          id: 'credits-good',
          title: 'Quota Available',
          body: `You have ${creditBalance} credits available for mock practice.`,
          type: 'success',
          action: 'credits',
        })
      }
    }

    if (apps.length > 0) {
      derivedList.push({
        id: 'apps-count',
        title: 'Application Pipeline Active',
        body: `You are currently tracking ${apps.length} active job applications.`,
        type: 'info',
        action: 'applications',
      })

      const interviewing = apps.find(a => a.status?.toLowerCase() === 'interviewing')
      if (interviewing) {
        derivedList.push({
          id: 'interviewing-status',
          title: 'Interview Scheduled',
          body: `Status updated to "Interviewing" for ${interviewing.job_title || interviewing.job?.title || 'Job'}.`,
          type: 'interview',
          action: 'applications',
        })
      }
    }

    const alertList = serverJobAlerts.map((alert) => ({
      id: `job-alert-${alert.id}`,
      alertId: alert.id,
      jobId: alert.job_id,
      title: alert.title,
      body: alert.body,
      type: 'job_alert',
      action: 'job_alert',
      isRead: Boolean(alert.is_read),
    }))

    const list = [...alertList, ...derivedList]
    const fingerprint = notificationFingerprint(derivedList)
    notificationFingerprintRef.current = fingerprint
    const derivedHasUnread = derivedList.length > 0 && fingerprint !== readSeenFingerprint(userId)
    const unreadTotal = (derivedHasUnread ? derivedList.length : 0) + serverUnreadAlertsCount

    setNotifications(list)
    setHasNewNotifications(unreadTotal > 0)
    setUnreadNotificationCount(unreadTotal)
  }, [
    userId,
    isStudent,
    creditsLoaded,
    hasCreditsError,
    creditsLoading,
    creditBalance,
    creditLimit,
    applicationsLoaded,
    applicationsList,
    serverJobAlerts,
    serverUnreadAlertsCount,
  ])

  // Track the notification popover's open state so the bell can expose
  // aria-expanded. The popover itself handles light dismiss and the top layer.
  useEffect(() => {
    const panel = notificationPanelRef.current
    if (!panel) return undefined
    const onToggle = (event) => setNotificationsOpen(event.newState === 'open')
    panel.addEventListener('toggle', onToggle)
    return () => panel.removeEventListener('toggle', onToggle)
  }, [])

  // Popover is progressive enhancement: where the API is missing the panel is
  // driven by React state and the `hidden` attribute instead.
  const supportsPopover =
    typeof window !== 'undefined' && 'popover' in HTMLElement.prototype

  const markNotificationsSeen = () => {
    if (notificationFingerprintRef.current) {
      writeSeenFingerprint(userId, notificationFingerprintRef.current)
    }
    setHasNewNotifications(false)
    setUnreadNotificationCount(0)
    if (isStudent && serverUnreadAlertsCount > 0) {
      api
        .post('/api/student/notifications/read-all')
        .then(() => {
          invalidate(CACHE_KEYS.notifications)
        })
        .catch(() => {
          // silent-ok: server read-all retries on next bell open or revalidation
        })
    }
  }

  const closeNotificationsPanel = () => {
    if (supportsPopover) {
      try {
        notificationPanelRef.current?.hidePopover?.()
      } catch {
        // Popover may already be closed.
      }
    }
    setNotificationsOpen(false)
  }

  const handleNotificationClick = (notif) => {
    closeNotificationsPanel()
    if (notif.action === 'job_alert') {
      if (!notif.isRead && notif.alertId) {
        api
          .post(`/api/student/notifications/${notif.alertId}/read`)
          .then(() => {
            invalidate(CACHE_KEYS.notifications)
          })
          .catch(() => {
            // silent-ok: read-all or next sync reconciles individual read state
          })
      }
      navigate(`/job/${notif.jobId}`)
    } else if (notif.action === 'credits') {
      setCreditsOpen(true)
    } else if (notif.action === 'applications') {
      navigate('/student/applications')
    } else if (notif.action === 'dashboard') {
      navigate('/student/dashboard')
    }
  }

  const handleLogout = () => {
    // The one logout path: it clears the token, the session mirror, both
    // server-state caches and the Authorization header. Nothing cached here can
    // outlive the session, so no clear is needed at this call site.
    logout()
    navigate('/login')
  }

  // Navigation is grouped by what the user is trying to do. Profile is not a
  // nav destination: it is opened from the user card, which keeps six items in
  // the sidebar instead of seven — seven did not fit above the wallet on a
  // laptop height and silently scrolled two links out of sight.
  const getNavGroups = () => {
    if (!user) return []

    switch (user.role) {
      case 'student':
        return [
          {
            label: 'Overview',
            links: [{ to: '/student/dashboard', label: 'Dashboard', icon: LayoutDashboard }],
          },
          {
            label: 'Job search',
            links: [
              { to: '/jobs', label: 'Recommended Jobs', icon: Briefcase },
              { to: '/student/applications', label: 'My Applications', icon: ClipboardList },
            ],
          },
          {
            label: 'Practice',
            links: [
              { to: '/dashboard/interview', label: 'Interview Prep', icon: Sparkles },
              { to: '/student/ai-guru', label: 'AI Guru', icon: Shield },
              { to: '/dashboard/learning-paths', label: 'Learning Paths', icon: BookOpen },
            ],
          },
        ]
      case 'admin':
        return [
          {
            label: null,
            links: [
              { to: '/admin/dashboard', label: 'Dashboard', icon: LayoutDashboard },
              { to: '/admin/users', label: 'Users', icon: Users },
              { to: '/admin/jobs', label: 'Jobs', icon: ShieldCheck },
            ],
          },
        ]
      default:
        return []
    }
  }

  const navGroups = getNavGroups()
  const isNavLinkActive = (link) => (
    (location.pathname + location.search) === link.to
    || (link.to.includes('?tab=') && location.pathname === link.to.split('?')[0] && location.search.includes(link.to.split('?')[1]))
    || (!link.to.includes('?tab=') && (location.pathname === link.to || (link.to !== '/student/dashboard' && location.pathname.startsWith(link.to))))
  )

  // Dynamic styling variables for credit wallet
  const currentCredits = credits?.current_credits ?? 0
  const limitCredits = credits?.weekly_limit ?? 100
  const rawPct = limitCredits > 0 ? (currentCredits / limitCredits) * 100 : 0
  const creditPct = Math.min(Math.max(rawPct, 0), 100)
  const walletColor = creditPct >= 50 ? 'bg-success' : creditPct >= 25 ? 'bg-warning' : 'bg-error'
  const notificationBellLabel = hasNewNotifications
    ? (unreadNotificationCount > 0
      ? `Notifications (${unreadNotificationCount} unread)`
      : 'Notifications (unread)')
    : 'Notifications'

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-canvas text-ink font-body transition-colors duration-200">
      
      {/* --- DESKTOP SIDEBAR --- */}
      <aside aria-label="Dashboard sidebar" className={`hidden md:flex flex-col h-screen bg-surface-raised border-r border-hairline flex-shrink-0 z-30 transition-all duration-300 ${collapsed ? 'w-20 p-md' : 'w-64 p-lg'}`}>
        
        {/* Brand Header */}
        <div className={`mb-xl flex items-center px-xs ${collapsed ? 'flex-col gap-3 justify-center' : 'gap-1'}`}>
          <div className="flex items-center gap-2 flex-1 min-w-0">
            <img src="/logo-64.png" alt="CareerSync Logo" width="64" height="64" className="h-7 w-7 object-contain shrink-0" />
            <span title="CareerSync AI" className={`font-display text-title font-bold tracking-[-0.02em] text-ink whitespace-nowrap transition-all duration-300 origin-left overflow-hidden ${collapsed ? 'max-w-0 opacity-0 scale-x-0 pointer-events-none' : 'opacity-100 scale-x-100'}`}>
              CareerSync AI
            </span>
          </div>
          <button
            type="button"
            onClick={toggleCollapse}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!collapsed}
 className="relative group/toggle p-1 rounded-card text-ink-muted hover:bg-surface-sunken hover:text-ink transition-all active:scale-95 duration-150 shrink-0"
          >
            {collapsed ? <ChevronRight aria-hidden="true" className="w-5 h-5" /> : <ChevronLeft aria-hidden="true" className="w-5 h-5" />}
            {collapsed && (
              <div aria-hidden="true" className="absolute left-full ml-sm px-md py-sm rounded-card border border-hairline bg-surface-overlay text-ink text-caption shadow-soft opacity-0 group-hover/toggle:opacity-100 transition-opacity duration-200 pointer-events-none whitespace-nowrap z-50">
                Expand Sidebar
              </div>
            )}
          </button>
        </div>

        {/* User Card — for students this is the way into Profile settings. */}
        {user && (() => {
          const cardClass = `flex items-center mb-md bg-surface-sunken rounded-card border border-hairline transition-colors duration-200 ${collapsed ? 'justify-center p-2' : 'p-sm'}`
          const cardBody = (
            <>
              {user.profile_picture_url ? (
                <img
                  src={user.profile_picture_url.startsWith("http") ? user.profile_picture_url : `${api.defaults.baseURL || ""}${user.profile_picture_url}`}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  width="40"
                  height="40"
                  className="w-10 h-10 rounded-card object-cover shadow-soft-xs shrink-0"
                />
              ) : (
                <div aria-hidden="true" className="w-10 h-10 rounded-card bg-primary-600 text-white dark:bg-primary-500 flex items-center justify-center font-display font-bold uppercase shadow-soft-xs shrink-0">
                  {user.name ? user.name[0] : (user.email ? user.email[0] : 'U')}
                </div>
              )}
              <div className={`min-w-0 transition-all duration-300 overflow-hidden ${collapsed ? 'max-w-0 opacity-0 pointer-events-none' : 'max-w-[150px] opacity-100 ml-sm'}`}>
                <p className="font-body text-caption font-semibold text-ink truncate">{user.name || user.email || 'Account'}</p>
                <p className="text-overline text-ink-subtle truncate">{user.role}</p>
              </div>
            </>
          )
          return user.role === 'student' ? (
            <Link
              to="/student/profile"
              aria-label={collapsed ? 'Profile settings' : undefined}
              title={collapsed ? 'Profile settings' : undefined}
              className={`${cardClass} hover:border-hairline-strong`}
            >
              {cardBody}
              {!collapsed && <span className="sr-only">, Profile settings</span>}
            </Link>
          ) : (
            <div className={cardClass}>{cardBody}</div>
          )
        })()}

        {/* Navigation links, grouped by intent */}
        <nav aria-label="Primary navigation" className="flex-1 overflow-y-auto no-scrollbar min-h-0">
          {navGroups.map((group, groupIndex) => (
            <div
              key={group.label || `group-${groupIndex}`}
              className={groupIndex > 0 ? 'mt-2 border-t border-hairline pt-2' : ''}
            >
              {group.label && !collapsed && (
                <p className="mb-0.5 px-md text-overline uppercase tracking-[0.12em] text-ink-subtle">
                  {group.label}
                </p>
              )}
              <div className="space-y-0.5">
                {group.links.map((link) => {
                  const Icon = link.icon
                  const active = isNavLinkActive(link)
                  return (
                    <Link
                      key={link.to}
                      to={link.to}
                      aria-current={active ? 'page' : undefined}
                      className={`relative group flex items-center py-2 rounded-card transition-colors duration-200 active:translate-x-1 min-w-0 ${
                        active
                          ? 'bg-primary-600 text-white dark:bg-primary-500 font-body font-semibold shadow-soft-xs'
                          : 'text-ink-muted hover:bg-surface-sunken hover:text-ink'
                      } ${collapsed ? 'justify-center px-0' : 'px-md'}`}
                    >
                      <Icon aria-hidden="true" className="w-5 h-5 shrink-0" />
                      <span className={`font-body text-sm transition-all duration-300 overflow-hidden whitespace-nowrap truncate ${collapsed ? 'max-w-0 opacity-0 pointer-events-none' : 'max-w-none opacity-100 ml-md'}`}>
                        {link.label}
                      </span>
                      {collapsed && (
                        <div aria-hidden="true" className="absolute left-full ml-sm px-md py-sm rounded-card border border-hairline bg-surface-overlay text-ink text-caption shadow-soft opacity-0 group-hover:opacity-100 transition-opacity duration-200 pointer-events-none whitespace-nowrap z-50">
                          {link.label}
                        </div>
                      )}
                    </Link>
                  )
                })}
              </div>
            </div>
          ))}
        </nav>

        {/* Sidebar Wallet — the canonical entry to the credits drawer */}
        {user?.role === 'student' && (
          <StudentWalletCard
            credits={credits}
            creditsError={creditsError}
            creditsLoading={creditsLoading}
            currentCredits={currentCredits}
            limitCredits={limitCredits}
            creditPct={creditPct}
            walletColor={walletColor}
            collapsed={collapsed}
            onClick={() => setCreditsOpen(true)}
          />
        )}

        {/* Footer actions */}
        <div className="pt-md border-t border-hairline space-y-1">
          <button
            type="button"
            onClick={() => setHelpOpen(true)}
            aria-haspopup="dialog"
            className={`relative group/help w-full flex items-center py-2.5 text-ink-muted hover:bg-surface-sunken hover:text-ink rounded-card transition-colors text-left ${collapsed ? 'justify-center px-0' : 'px-md'}`}
          >
            <HelpCircle aria-hidden="true" className="w-5 h-5 shrink-0" />
            <span className={`font-body text-sm transition-all duration-300 overflow-hidden whitespace-nowrap ${collapsed ? 'max-w-0 opacity-0 pointer-events-none' : 'max-w-[150px] opacity-100 ml-md'}`}>
              Help &amp; Support
            </span>
            {collapsed && (
              <div aria-hidden="true" className="absolute left-full ml-sm px-md py-sm rounded-card border border-hairline bg-surface-overlay text-ink text-caption shadow-soft opacity-0 group-hover/help:opacity-100 transition-opacity duration-200 pointer-events-none whitespace-nowrap z-50">
                Help &amp; Support
              </div>
            )}
          </button>

          <button type="button"
            onClick={toggleTheme}
 className={`relative group/theme w-full flex items-center py-2.5 text-ink-muted hover:bg-surface-sunken hover:text-ink rounded-card transition-colors text-left ${collapsed ? 'justify-center px-0' : 'px-md'}`}
          >
            {theme === 'light' ? (
              <>
                <Moon aria-hidden="true" className="w-5 h-5 shrink-0" />
                <span className={`font-body text-sm transition-all duration-300 overflow-hidden whitespace-nowrap ${collapsed ? 'max-w-0 opacity-0 pointer-events-none' : 'max-w-[150px] opacity-100 ml-md'}`}>
                  Dark Theme
                </span>
              </>
            ) : (
              <>
                <Sun aria-hidden="true" className="w-5 h-5 shrink-0" />
                <span className={`font-body text-sm transition-all duration-300 overflow-hidden whitespace-nowrap ${collapsed ? 'max-w-0 opacity-0 pointer-events-none' : 'max-w-[150px] opacity-100 ml-md'}`}>
                  Light Theme
                </span>
              </>
            )}
            
            {collapsed && (
              <div aria-hidden="true" className="absolute left-full ml-sm px-md py-sm rounded-card border border-hairline bg-surface-overlay text-ink text-caption shadow-soft opacity-0 group-hover/theme:opacity-100 transition-opacity duration-200 pointer-events-none whitespace-nowrap z-50">
                {theme === 'light' ? 'Dark Theme' : 'Light Theme'}
              </div>
            )}
          </button>
          
          <button type="button"
            onClick={handleLogout}
 className={`relative group/logout w-full flex items-center py-2.5 text-error-ink rounded-card transition-colors text-left hover:bg-error/10 ${collapsed ? 'justify-center px-0' : 'px-md'}`}
          >
            <LogOut aria-hidden="true" className="w-5 h-5 shrink-0" />
            <span className={`font-body text-sm font-semibold transition-all duration-300 overflow-hidden whitespace-nowrap ${collapsed ? 'max-w-0 opacity-0 pointer-events-none' : 'max-w-[150px] opacity-100 ml-md'}`}>
              Logout
            </span>
            
            {collapsed && (
              <div aria-hidden="true" className="absolute left-full ml-sm px-md py-sm rounded-card border border-hairline bg-surface-overlay text-ink text-caption shadow-soft opacity-0 group-hover/logout:opacity-100 transition-opacity duration-200 pointer-events-none whitespace-nowrap z-50">
                Logout
              </div>
            )}
          </button>
        </div>
      </aside>

      {/* --- MAIN PORT --- */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-canvas">
        
        {/* --- TOP HEADER --- */}
        {/* sticky top-0 pins the header above the scrolling main portal;
            solid opaque bg + z-30 keep page content from showing through
            behind it. Notification dropdown (z-50) still floats above. */}
        <header className="sticky top-0 bg-canvas border-b border-hairline h-16 flex-shrink-0 flex items-center px-margin-desktop z-30 shadow-soft-xs transition-all duration-300">
          <div className="w-full max-w-container-max mx-auto flex justify-between items-center">
            
            {/* Left Header - Mobile menu trigger */}
            <div className="flex min-w-0 flex-1 items-center gap-md">
              <button type="button"
                onClick={() => setMobileMenuOpen(true)}
                aria-label="Open navigation menu"
 className="md:hidden p-sm rounded-pill text-ink-muted hover:bg-surface-sunken hover:text-ink active:scale-95 transition-all"
              >
                <Menu className="w-6 h-6" />
              </button>
              <h2 className="truncate font-display text-title font-bold capitalize tracking-[-0.02em] text-ink">
                {headerTitleFor(location.pathname)}
              </h2>
            </div>

            {/* Right Header Controls */}
            <div className="flex shrink-0 items-center gap-md">
              
              {/* Plan entry point. The demo has no checkout, so this must not
                  promise a purchase, and a student already on Pro has nothing
                  to upgrade to — the drawer's "Change plan" is their path. */}
              {user?.role === 'student' && !credits?.is_premium && (
                <Link
                  to="/dashboard/upgrade"
                  className="hidden sm:inline-flex app-btn-primary app-btn-sm"
                >
                  See plans
                </Link>
              )}

              {/* Theme toggle (Top navigation fallback for mobile) */}
              <button
                type="button"
                onClick={toggleTheme}
                aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
 className="p-sm text-ink-muted hover:text-ink transition-colors rounded-pill hover:bg-surface-sunken active:scale-95 md:hidden"
              >
                {theme === 'light' ? <Moon className="w-5 h-5" /> : <Sun className="w-5 h-5" />}
              </button>

              {/* Dynamic Notification Bell */}
              <div className="relative">
                <button
                  type="button"
                  popovertarget={supportsPopover ? 'notifications-panel' : undefined}
                  aria-label={notificationBellLabel}
                  aria-expanded={notificationsOpen}
                  onClick={() => {
                    markNotificationsSeen()
                    if (!supportsPopover) setNotificationsOpen((open) => !open)
                  }}
 className="p-sm text-ink-muted hover:text-ink transition-colors rounded-pill hover:bg-surface-sunken active:scale-95 relative"
                >
                  <Bell aria-hidden="true" className="w-5 h-5" />
                  {hasNewNotifications && (
                    <span aria-hidden="true" className="absolute top-1.5 right-1.5 w-2.5 h-2.5 bg-error border-2 border-canvas rounded-pill"></span>
                  )}
                </button>

                {/* Notifications panel: a light-dismissed popover, so no
                    outside-click listener and no stacking context to fight. */}
                <div
                  id="notifications-panel"
                  ref={notificationPanelRef}
                  popover={supportsPopover ? 'auto' : undefined}
                  hidden={!supportsPopover && !notificationsOpen}
                  className="notification-panel rounded-panel border border-hairline bg-surface-overlay shadow-soft-lg p-sm"
                >
                      <div className="px-sm py-xs border-b border-hairline mb-xs flex justify-between items-center">
                        <span className="font-body text-caption font-semibold text-ink">Notifications</span>
                        <button
                          type="button"
                          onClick={() => {
                            setNotifications([])
                            markNotificationsSeen()
                          }}
                          className="text-[10px] text-primary-600 dark:text-primary-400 cursor-pointer font-semibold hover:underline bg-transparent border-0 p-0"
                        >
                          Mark read
                        </button>
                      </div>
                      
                      {notifications.length === 0 ? (
                        <div className="p-4 text-center text-caption text-ink-muted">No new notifications.</div>
                      ) : (
                        <div className="space-y-1">
                          {notifications.map((notif) => {
                            const dotColor = NOTIFICATION_DOT_COLORS[notif.type] || NOTIFICATION_DOT_COLORS.info

                            return (
                              <button
                                key={notif.id}
                                type="button"
                                onClick={() => handleNotificationClick(notif)}
                                className="w-full text-left p-2 hov-surface rounded-card flex items-start gap-sm transition-colors cursor-pointer group"
                              >
                                <span
                                  aria-hidden="true"
                                  className={`w-2 h-2 mt-1.5 rounded-pill shrink-0 ${dotColor}`}
                                />
                                <span className="flex-1 min-w-0">
                                  <span className="block font-body text-caption font-semibold text-ink truncate">{notif.title}</span>
                                  <span className="block text-[11px] text-ink-muted leading-tight mt-0.5">{notif.body}</span>
                                  {notif.time && (
                                    <span className="text-[9px] text-ink-subtle block mt-1">{notif.time}</span>
                                  )}
                                </span>
                                <ChevronRight
                                  aria-hidden="true"
                                  className="w-4 h-4 text-ink-subtle group-hover:text-ink-muted mt-0.5 shrink-0 transition-colors"
                                />
                              </button>
                            )
                          })}
                        </div>
                      )}
                </div>
              </div>

              {/* Profile Avatar Trigger */}
              {user && (
                <button
                  type="button"
                  aria-label={user.role === 'admin' ? 'Open admin dashboard' : 'Open profile settings'}
                  className="flex cursor-pointer select-none items-center gap-xs rounded-card group"
                  onClick={() => navigate(user.role === 'admin' ? '/admin/dashboard' : '/student/profile')}
                >
                  {user.profile_picture_url ? (
                    <img
                      src={user.profile_picture_url.startsWith("http") ? user.profile_picture_url : `${api.defaults.baseURL || ""}${user.profile_picture_url}`}
                      alt="User Avatar"
                      loading="lazy"
                      decoding="async"
                      width="32"
                      height="32"
                      className="w-8 h-8 rounded-card object-cover shadow-soft-xs ring-1 ring-hairline group-hover:ring-hairline-strong transition-all"
                    />
                  ) : (
                    <div className="w-8 h-8 rounded-card bg-surface-sunken border border-hairline text-ink flex items-center justify-center font-display font-bold text-xs uppercase shadow-soft-xs group-hover:border-hairline-strong transition-all">
                      {user.name ? user.name[0] : (user.email ? user.email[0] : 'U')}
                    </div>
                  )}
                </button>
              )}
            </div>

          </div>
        </header>

        {/* --- MAIN PAGE PORTAL VIEW --- */}
        <ScrollableRegion
          as="main"
          id="main-content"
          className="flex-1 overflow-y-auto p-margin-mobile md:p-margin-desktop relative"
        >
          <div className="max-w-container-max mx-auto h-full">
            <ErrorBoundary key={`${location.pathname}${location.search}`} inline>
              {children}
            </ErrorBoundary>
          </div>
        </ScrollableRegion>
      </div>

      {/* --- MOBILE DRAWER (native modal dialog) --- */}
      {mobileMenuOpen && (
        <dialog
          ref={mobileDrawerRef}
          className="app-drawer-left md:hidden"
          aria-label="Navigation menu"
          closedby="any"
        >
          <div className="flex h-full min-h-0 flex-col overflow-y-auto p-lg">
              <div className="flex justify-between items-center mb-xl">
                <div className="flex items-center">
                  <img src="/logo-64.png" alt="CareerSync Logo" width="64" height="64" className="h-7 w-7 object-contain mr-sm" />
                  <span className="font-display text-title font-bold tracking-[-0.02em] text-ink">
                    CareerSync AI
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  aria-label="Close navigation menu"
 className="p-xs text-ink-muted hover:text-ink rounded-pill hover:bg-surface-sunken"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Nav links, grouped by intent */}
              <nav aria-label="Mobile navigation" className="flex-1 overflow-y-auto no-scrollbar min-h-0">
                {navGroups.map((group, groupIndex) => (
                  <div
                    key={group.label || `m-group-${groupIndex}`}
                    className={groupIndex > 0 ? 'mt-3 border-t border-hairline pt-3' : ''}
                  >
                    {group.label && (
                      <p className="mb-1 px-md text-overline uppercase tracking-[0.12em] text-ink-subtle">
                        {group.label}
                      </p>
                    )}
                    <div className="space-y-0.5">
                      {group.links.map((link) => {
                        const Icon = link.icon
                        const active = isNavLinkActive(link)
                        return (
                          <Link
                            key={link.to}
                            to={link.to}
                            onClick={() => setMobileMenuOpen(false)}
                            aria-current={active ? 'page' : undefined}
                            className={`flex items-center gap-md px-md py-2.5 rounded-card transition-colors duration-200 ${
                              active
                                ? 'bg-primary-600 text-white dark:bg-primary-500 font-body font-semibold shadow-soft-xs'
                                : 'text-ink-muted hover:bg-surface-sunken hover:text-ink'
                            }`}
                          >
                            <Icon className="w-5 h-5 shrink-0" />
                            <span className="font-body text-sm">{link.label}</span>
                          </Link>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </nav>

              {/* Wallet (Mobile) — opens the same credits drawer */}
              {user?.role === 'student' && (
                <StudentWalletCard
                  credits={credits}
                  creditsError={creditsError}
                  creditsLoading={creditsLoading}
                  currentCredits={currentCredits}
                  limitCredits={limitCredits}
                  creditPct={creditPct}
                  walletColor={walletColor}
                  onClick={() => {
                    setMobileMenuOpen(false)
                    setCreditsOpen(true)
                  }}
                />
              )}

              {/* Footer (Mobile) */}
              <div className="pt-md border-t border-hairline space-y-1">
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false)
                    setHelpOpen(true)
                  }}
                  aria-haspopup="dialog"
                  className="w-full flex items-center gap-md px-md py-2.5 text-ink-muted hover:bg-surface-sunken hover:text-ink rounded-card text-left"
                >
                  <HelpCircle aria-hidden="true" className="w-5 h-5 shrink-0" />
                  <span className="font-body text-sm">Help &amp; Support</span>
                </button>
                <button type="button"
                  onClick={toggleTheme}
 className="w-full flex items-center gap-md px-md py-2.5 text-ink-muted hover:bg-surface-sunken hover:text-ink rounded-card text-left"
                >
                  {theme === 'light' ? (
                    <>
                      <Moon className="w-5 h-5" />
                      <span className="font-body text-sm">Dark Theme</span>
                    </>
                  ) : (
                    <>
                      <Sun className="w-5 h-5" />
                      <span className="font-body text-sm">Light Theme</span>
                    </>
                  )}
                </button>
                <button type="button"
                  onClick={() => {
                    setMobileMenuOpen(false)
                    handleLogout()
                  }}
 className="w-full flex items-center gap-md px-md py-2.5 text-error-ink rounded-card text-left hover:bg-error/10"
                >
                  <LogOut className="w-5 h-5 shrink-0" />
                  <span className="font-body text-sm font-semibold">Logout</span>
                </button>
              </div>
          </div>
        </dialog>
      )}

      {creditsOpen && (
        <Suspense fallback={null}>
          <CreditsDrawer
            isOpen={creditsOpen}
            onClose={() => setCreditsOpen(false)}
            credits={credits}
            creditsError={creditsError}
            creditsLoading={creditsLoading}
            onRetry={refetchCredits}
          />
        </Suspense>
      )}

      <HelpSupportModal
        isOpen={helpOpen}
        onClose={() => setHelpOpen(false)}
      />

    </div>
  )
}
