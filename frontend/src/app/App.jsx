import React, { useEffect } from 'react'
import { BrowserRouter as Router, Routes, Route, Link, Navigate, useLocation } from 'react-router-dom'
import Navbar from '../shared/components/Navbar'
import Hero from '../shared/components/Hero'
import ResultsPage from '../features/resume/pages/ResultsPage'
import DashboardRouter from './DashboardRouter'
import JobsPage from '../features/jobs/pages/JobsPage'
import JobDetailsPage from '../features/jobs/pages/JobDetailsPage'
import LoginPage from '../features/auth/pages/LoginPage'
import RegisterPage from '../features/auth/pages/RegisterPage'
import EmailVerificationPage from '../features/auth/pages/EmailVerificationPage'
import ResendVerificationPage from '../features/auth/pages/ResendVerificationPage'
import VerifyCodePage from '../features/auth/pages/VerifyCodePage'
import ForgotPasswordPage from '../features/auth/pages/ForgotPasswordPage'
import ResetPasswordPage from '../features/auth/pages/ResetPasswordPage'
import StudentDashboard from '../features/dashboard/pages/StudentDashboard'
import StudentProfile from '../features/profile/pages/StudentProfile'
import CandidateIntelligencePage from '../features/interview/pages/CandidateIntelligencePage'
import InterviewPage from '../features/interview/pages/InterviewPage'
import InterviewSessionPage from '../features/interview/pages/InterviewSessionPage'
import InterviewResultsPage from '../features/interview/pages/InterviewResultsPage'
import LearningPathPage from '../features/learning/pages/LearningPathPage'
import MyLearningPathsPage from '../features/learning/pages/MyLearningPathsPage'
import TransactionHistoryPage from '../features/credits/pages/TransactionHistoryPage'
import UpgradePage from '../features/credits/pages/UpgradePage'
import MyApplicationsPage from '../features/applications/pages/MyApplicationsPage'
import AdminDashboardPage from '../features/admin/pages/AdminDashboardPage'
import AdminUsersPage from '../features/admin/pages/AdminUsersPage'
import AdminJobsPage from '../features/admin/pages/AdminJobsPage'
import ProtectedRoute from '../shared/components/ProtectedRoute'
import Footer from '../shared/components/Footer'
import ErrorBoundary from '../shared/components/ErrorBoundary'
import api from '../shared/api/api'
import secureStorage from '../shared/utils/secureStorage'
import { getAuthToken } from '../shared/utils/authToken'
import DashboardLayout from '../shared/components/DashboardLayout'
import { useTheme } from '../shared/hooks/useTheme'

function HomePage() {
  return (
    <>
      <Hero />
    </>
  )
}

function AppContent() {
  const location = useLocation()
  const user = secureStorage.getItem('user')
  const isDashboardPath = location.pathname.startsWith('/student') || 
                          location.pathname.startsWith('/admin') ||
                          location.pathname.startsWith('/dashboard') || 
                          location.pathname.startsWith('/results') || 
                          (user && (location.pathname === '/jobs' || location.pathname.startsWith('/job/')))
  
  const hideNavbarPaths = ['/login', '/register', '/verify-email', '/verify-code', '/resend-verification', '/forgot-password', '/reset-password']
  const showNavbar = !hideNavbarPaths.includes(location.pathname) && !isDashboardPath

  const mainRoutes = (
    <Routes>
          {/* Public Routes */}
          <Route path="/" element={<HomePage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/verify-email" element={<EmailVerificationPage />} />
          <Route path="/verify-code" element={<VerifyCodePage />} />
          <Route path="/resend-verification" element={<ResendVerificationPage />} />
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
        </Routes>
  )

  return (
    <div className="min-h-screen flex flex-col bg-canvas text-ink">
      {showNavbar && <Navbar />}
      <main className="flex-grow">
        {isDashboardPath ? (
          <DashboardLayout>
            {mainRoutes}
          </DashboardLayout>
        ) : (
          mainRoutes
        )}
      </main>
      {!isDashboardPath && <Footer />}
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
    // (warms the in-memory holder; useAuth re-validates right after).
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
