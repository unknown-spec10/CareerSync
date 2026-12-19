import { Suspense, lazy, useEffect } from 'react'
import { BrowserRouter as Router, Routes, Route, Link, Navigate, useLocation } from 'react-router-dom'
import DashboardRouter from './DashboardRouter'
import ProtectedRoute from '../shared/components/ProtectedRoute'
import ErrorBoundary from '../shared/components/ErrorBoundary'
import LoadingTransition from '../shared/components/LoadingTransition'
import api from '../shared/api/api'
import secureStorage from '../shared/utils/secureStorage'
import { getAuthToken } from '../shared/utils/authToken'
import { getDashboardPath } from '../shared/utils/navigation'
import { buildSupportMailto } from '../shared/utils/support'
import { routeTitleFor } from '../shared/utils/routeTitles'
import { useTheme } from '../shared/hooks/useTheme'
import { useDocumentTitle } from '../shared/hooks/useDocumentTitle'

// Every page and route-group shell is code-split so auth routes (/login, etc.)
// download neither the public landing chrome nor the authenticated dashboard,
// public routes load Navbar/Footer (and Hero only on /), and dashboard routes
// load DashboardLayout on demand.
const Navbar = lazy(() => import('../shared/components/Navbar'))
const Hero = lazy(() => import('../shared/components/Hero'))
const Footer = lazy(() => import('../shared/components/Footer'))
const DashboardLayout = lazy(() => import('../shared/components/DashboardLayout'))
const ResultsPage = lazy(() => import('../features/resume/pages/ResultsPage'))
const JobsPage = lazy(() => import('../features/jobs/pages/JobsPage'))
const JobDetailsPage = lazy(() => import('../features/jobs/pages/JobDetailsPage'))
const LoginPage = lazy(() => import('../features/auth/pages/LoginPage'))
const RegisterPage = lazy(() => import('../features/auth/pages/RegisterPage'))
const VerifyCodePage = lazy(() => import('../features/auth/pages/VerifyCodePage'))
const ForgotPasswordPage = lazy(() => import('../features/auth/pages/ForgotPasswordPage'))
const ResetPasswordPage = lazy(() => import('../features/auth/pages/ResetPasswordPage'))
const CancelAccountDeletionPage = lazy(() =>
  import('../features/auth/pages/CancelAccountDeletionPage')
)
const NoPortalPage = lazy(() => import('../features/auth/pages/NoPortalPage'))
const StudentDashboard = lazy(() => import('../features/dashboard/pages/StudentDashboard'))
const StudentProfile = lazy(() => import('../features/profile/pages/StudentProfile'))
const AiGuruPage = lazy(() => import('../features/interview/pages/AiGuruPage'))
const InterviewPage = lazy(() => import('../features/interview/pages/InterviewPage'))
const InterviewSessionPage = lazy(() => import('../features/interview/pages/InterviewSessionPage'))
const InterviewResultsPage = lazy(() => import('../features/interview/pages/InterviewResultsPage'))
const LearningPathPage = lazy(() => import('../features/learning/pages/LearningPathPage'))
const MyLearningPathsPage = lazy(() => import('../features/learning/pages/MyLearningPathsPage'))
const TransactionHistoryPage = lazy(() => import('../features/credits/pages/TransactionHistoryPage'))
const UpgradePage = lazy(() => import('../features/credits/pages/UpgradePage'))
const MyApplicationsPage = lazy(() => import('../features/applications/pages/MyApplicationsPage'))
const AdminDashboardPage = lazy(() => import('../features/admin/pages/AdminDashboardPage'))
const AdminUsersPage = lazy(() => import('../features/admin/pages/AdminUsersPage'))
const AdminJobsPage = lazy(() => import('../features/admin/pages/AdminJobsPage'))

// Route labels live in `shared/utils/routeTitles` so the dashboard header and
// this tab title cannot drift. Anything unlisted is an honest "Not found"
// rather than a stale title from the previous route.
function documentTitleFor(pathname) {
  return routeTitleFor(pathname) || 'Not found'
}

function HomePage() {
  return (
    <>
      <Hero />
    </>
  )
}

export function NotFoundPage() {
  let user = null
  try {
    user = secureStorage.getItem('user')
  } catch {
    user = null
  }
  const isSignedIn = Boolean(user?.role)
  const homePath = isSignedIn ? getDashboardPath(user.role, '/') : '/'
  const homeLabel = isSignedIn ? 'Back to Dashboard' : 'Back to Home'
  const supportMailto = buildSupportMailto({ subject: 'CareerSync Page Not Found' })

  return (
    <div className="flex items-center justify-center px-4 py-24">
      <div className="surface-card w-full max-w-md p-8 text-center">
        <p className="eyebrow">404</p>
        <h1 className="app-page-title mt-2">Page Not Found</h1>
        <p className="mt-3 text-body text-ink-muted">
          There is nothing at this address. It may have been renamed, or the link
          that brought you here may be out of date.
        </p>
        <div className="mt-6 flex flex-col justify-center gap-2.5 sm:flex-row">
          <Link to={homePath} className="app-btn-primary">
            {homeLabel}
          </Link>
          <Link to="/jobs" className="app-btn-secondary">
            Browse Jobs
          </Link>
        </div>
        <p className="mt-5 text-caption text-ink-muted">
          Still stuck?{' '}
          <a
            href={supportMailto}
            className="font-semibold text-primary-600 hover:underline dark:text-primary-400"
          >
            Contact Support
          </a>
        </p>
      </div>
    </div>
  )
}

function AppContent() {
  const location = useLocation()
  useDocumentTitle(documentTitleFor(location.pathname))

  const user = secureStorage.getItem('user')
  const isDashboardUser = user?.role === 'student' || user?.role === 'admin'
  const isDashboardPath = location.pathname.startsWith('/student') || 
                          location.pathname.startsWith('/admin') ||
                          location.pathname.startsWith('/dashboard') || 
                          location.pathname.startsWith('/results') || 
                          (isDashboardUser && (location.pathname === '/jobs' || location.pathname.startsWith('/job/')))
  
  const hideNavbarPaths = ['/login', '/register', '/verify-code', '/resend-verification', '/forgot-password', '/reset-password', '/cancel-account-deletion']
  const showNavbar = !hideNavbarPaths.includes(location.pathname) && !isDashboardPath

  const mainRoutes = (
    <Suspense fallback={<LoadingTransition isLoading />}>
      <Routes>
          {/* Public Routes */}
          <Route path="/" element={<HomePage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/verify-code" element={<VerifyCodePage />} />
          {/* One verification screen. The old resend URL redirects here so
              bookmarks and already-sent emails still land somewhere real. */}
          <Route path="/resend-verification" element={<Navigate to="/verify-code" replace />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/cancel-account-deletion" element={<CancelAccountDeletionPage />} />
          {/* A signed-in role with no portal (e.g. employer) lands here instead
              of a student route its guard would reject. Any authenticated role
              may see it; the page explains the gap and offers sign-out. */}
          <Route
            path="/no-portal"
            element={
              <ProtectedRoute>
                <NoPortalPage />
              </ProtectedRoute>
            }
          />
          <Route path="/jobs" element={<JobsPage />} />
          <Route path="/job/:jobId" element={<JobDetailsPage />} />

          {/* Student Routes */}
          <Route
            path="/student/dashboard"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <StudentDashboard />
              </ProtectedRoute>
            }
          />
          <Route
            path="/student/ai-guru"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <AiGuruPage />
              </ProtectedRoute>
            }
          />
          {/* Old bookmarks and in-app links still land on the renamed page. */}
          <Route path="/student/intelligence" element={<Navigate to="/student/ai-guru" replace />} />
          <Route
            path="/student/profile"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <StudentProfile />
              </ProtectedRoute>
            }
          />
          <Route
            path="/student/applications"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <MyApplicationsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/results/:applicantId"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <ResultsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/dashboard/interview"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <InterviewPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/dashboard/interview/:sessionId"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <InterviewSessionPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/dashboard/interview/results/:sessionId"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <InterviewResultsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/dashboard/learning-path/:pathId"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <LearningPathPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/dashboard/learning-paths"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <MyLearningPathsPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/dashboard/credits/transactions"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <TransactionHistoryPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/dashboard/upgrade"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <UpgradePage />
              </ProtectedRoute>
            }
          />

          {/* Admin Routes */}
          <Route
            path="/admin/dashboard"
            element={
              <ProtectedRoute allowedRoles={['admin']}>
                <AdminDashboardPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/admin/users"
            element={
              <ProtectedRoute allowedRoles={['admin']}>
                <AdminUsersPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/admin/jobs"
            element={
              <ProtectedRoute allowedRoles={['admin']}>
                <AdminJobsPage />
              </ProtectedRoute>
            }
          />
          {/* Unknown /admin paths: admins land on their dashboard, any other
              role is bounced to its own dashboard by ProtectedRoute. */}
          <Route
            path="/admin/*"
            element={
              <ProtectedRoute allowedRoles={['admin']}>
                <Navigate to="/admin/dashboard" replace />
              </ProtectedRoute>
            }
          />

          {/* Smart Dashboard Router - redirects to role-specific dashboard */}
          <Route path="/dashboard" element={<DashboardRouter />} />

          {/* Catch-all: unknown paths get an honest not-found screen. */}
          <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Suspense>
  )

  return (
    <div className="min-h-screen flex flex-col bg-canvas text-ink">
      {/* First focusable element in the app shell: lets keyboard users bypass
          the navbar/sidebar and land on the page's single main landmark. */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-card focus:border focus:border-hairline focus:bg-surface-overlay focus:px-4 focus:py-2 focus:text-caption focus:font-semibold focus:text-ink focus:shadow-soft-lg"
      >
        Skip to main content
      </a>
      {showNavbar && (
        <Suspense fallback={null}>
          <Navbar />
        </Suspense>
      )}
      {isDashboardPath ? (
        // The dashboard shell owns <main id="main-content"> (DashboardLayout),
        // so App does not add a second nested main landmark.
        <Suspense fallback={<LoadingTransition isLoading />}>
          <DashboardLayout>{mainRoutes}</DashboardLayout>
        </Suspense>
      ) : (
        <main id="main-content" tabIndex={-1} className="grow">
          {mainRoutes}
        </main>
      )}
      {showNavbar && (
        <Suspense fallback={null}>
          <Footer />
        </Suspense>
      )}
    </div>
  )
}

function App() {
  // Global theme initialisation: applies the persisted light/dark choice on
  // every route (auth screens included), not only pages with their own toggle.
  useTheme()

  useEffect(() => {
    // Migrate from localStorage to secureStorage on first load
    secureStorage.migrateFromLocalStorage()

    // Set authorization header if a restored session exists
    // (warms the in-memory holder before the first request).
    const token = getAuthToken()
    if (token) {
      api.defaults.headers.common['Authorization'] = `Bearer ${token}`
    }
  }, [])

  return (
    <ErrorBoundary>
      <Router>
        <AppContent />
      </Router>
    </ErrorBoundary>
  )
}

export default App
