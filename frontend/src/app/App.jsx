import { Suspense, lazy, useEffect } from 'react'
import { BrowserRouter as Router, Routes, Route, Link, Navigate, useLocation } from 'react-router-dom'
import { MotionConfig } from 'framer-motion'
import Navbar from '../shared/components/Navbar'
import Hero from '../shared/components/Hero'
import DashboardRouter from './DashboardRouter'
import ProtectedRoute from '../shared/components/ProtectedRoute'
import Footer from '../shared/components/Footer'
import ErrorBoundary from '../shared/components/ErrorBoundary'
import LoadingTransition from '../shared/components/LoadingTransition'
import api from '../shared/api/api'
import secureStorage from '../shared/utils/secureStorage'
import { getAuthToken } from '../shared/utils/authToken'
import DashboardLayout from '../shared/components/DashboardLayout'
import { useTheme } from '../shared/hooks/useTheme'
import { useDocumentTitle } from '../shared/hooks/useDocumentTitle'

// Every page is code-split so the public landing page ships without the
// authenticated app (interview, admin, credit and learning screens). Hero,
// ProtectedRoute and DashboardLayout stay eager: they are the first paint and
// the route shell, so deferring them would only add a loading flash.
const ResultsPage = lazy(() => import('../features/resume/pages/ResultsPage'))
const JobsPage = lazy(() => import('../features/jobs/pages/JobsPage'))
const JobDetailsPage = lazy(() => import('../features/jobs/pages/JobDetailsPage'))
const LoginPage = lazy(() => import('../features/auth/pages/LoginPage'))
const RegisterPage = lazy(() => import('../features/auth/pages/RegisterPage'))
const VerifyCodePage = lazy(() => import('../features/auth/pages/VerifyCodePage'))
const ForgotPasswordPage = lazy(() => import('../features/auth/pages/ForgotPasswordPage'))
const ResetPasswordPage = lazy(() => import('../features/auth/pages/ResetPasswordPage'))
const StudentDashboard = lazy(() => import('../features/dashboard/pages/StudentDashboard'))
const StudentProfile = lazy(() => import('../features/profile/pages/StudentProfile'))
const CandidateIntelligencePage = lazy(() => import('../features/interview/pages/CandidateIntelligencePage'))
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

// Route table for the browser tab title. Exact paths first, then the dynamic
// families; anything unlisted is an honest "Not found" rather than a stale
// title from the previous route.
const ROUTE_TITLES = {
  '/': 'Home',
  '/login': 'Sign in',
  '/register': 'Create account',
  '/verify-code': 'Verify email',
  '/resend-verification': 'Verify email',
  '/forgot-password': 'Forgot password',
  '/reset-password': 'Reset password',
  '/jobs': 'Jobs',
  '/student/dashboard': 'Dashboard',
  '/student/intelligence': 'AI Guru',
  '/student/profile': 'Profile Settings',
  '/student/applications': 'My Applications',
  '/dashboard': 'Dashboard',
  '/dashboard/interview': 'Interview Prep',
  '/dashboard/learning-paths': 'Learning Paths',
  '/dashboard/credits/transactions': 'Credit History',
  '/dashboard/upgrade': 'Upgrade',
  '/admin/dashboard': 'Admin Dashboard',
  '/admin/users': 'Users',
  '/admin/jobs': 'Jobs',
}

function documentTitleFor(pathname) {
  if (ROUTE_TITLES[pathname]) return ROUTE_TITLES[pathname]
  if (pathname.startsWith('/job/')) return 'Job Details'
  if (pathname.startsWith('/results/')) return 'Resume Results'
  if (pathname.startsWith('/dashboard/interview/results/')) return 'Interview Results'
  if (pathname.startsWith('/dashboard/interview/')) return 'Interview Session'
  if (pathname.startsWith('/dashboard/learning-path/')) return 'Learning Path'
  return 'Not found'
}

function HomePage() {
  return (
    <>
      <Hero />
    </>
  )
}

function NotFoundPage() {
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
          <Link to="/" className="app-btn-primary">
            Back to Home
          </Link>
          <Link to="/jobs" className="app-btn-secondary">
            Browse Jobs
          </Link>
        </div>
      </div>
    </div>
  )
}

function AppContent() {
  const location = useLocation()
  useDocumentTitle(documentTitleFor(location.pathname))

  const user = secureStorage.getItem('user')
  const isDashboardPath = location.pathname.startsWith('/student') || 
                          location.pathname.startsWith('/admin') ||
                          location.pathname.startsWith('/dashboard') || 
                          location.pathname.startsWith('/results') || 
                          (user && (location.pathname === '/jobs' || location.pathname.startsWith('/job/')))
  
  const hideNavbarPaths = ['/login', '/register', '/verify-code', '/resend-verification', '/forgot-password', '/reset-password']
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
            path="/student/intelligence"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <CandidateIntelligencePage />
              </ProtectedRoute>
            }
          />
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
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded-card focus:border focus:border-hairline focus:bg-surface-overlay focus:px-4 focus:py-2 focus:text-caption focus:font-semibold focus:text-ink focus:shadow-soft-lg"
      >
        Skip to main content
      </a>
      {showNavbar && <Navbar />}
      {isDashboardPath ? (
        // The dashboard shell owns <main id="main-content"> (DashboardLayout),
        // so App does not add a second nested main landmark.
        <DashboardLayout>{mainRoutes}</DashboardLayout>
      ) : (
        <main id="main-content" tabIndex={-1} className="flex-grow">
          {mainRoutes}
        </main>
      )}
      {!isDashboardPath && !hideNavbarPaths.includes(location.pathname) && <Footer />}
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
      {/* framer-motion animations honour the OS "reduce motion" setting here,
          so every motion.* component in the app respects it without each site
          having to opt in. */}
      <MotionConfig reducedMotion="user">
        <Router>
          <AppContent />
        </Router>
      </MotionConfig>
    </ErrorBoundary>
  )
}

export default App
