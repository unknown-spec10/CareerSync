// One table for the two surfaces that name a route: the browser tab title
// (`useDocumentTitle` in App.jsx) and the dashboard header in DashboardLayout.
// They render identical labels for identical paths, so the table lives here.
// Only the unknown-path fallback differs — each caller owns that choice.
const ROUTE_TITLES = {
  '/': 'Home',
  '/login': 'Sign in',
  '/register': 'Create account',
  '/verify-code': 'Verify email',
  '/resend-verification': 'Verify email',
  '/forgot-password': 'Forgot password',
  '/reset-password': 'Reset password',
  '/cancel-account-deletion': 'Cancel account deletion',
  '/no-portal': 'No portal',
  '/jobs': 'Jobs',
  '/student/dashboard': 'Dashboard',
  '/student/ai-guru': 'AI Guru',
  '/student/profile': 'Profile Settings',
  '/student/applications': 'My Applications',
  '/dashboard': 'Dashboard',
  '/dashboard/interview': 'Interview Prep',
  '/dashboard/learning-paths': 'Learning Paths',
  '/dashboard/credits/transactions': 'Credit History',
  '/dashboard/upgrade': 'Plans & credits',
  '/admin/dashboard': 'Admin Dashboard',
  '/admin/users': 'Users',
  '/admin/jobs': 'Jobs',
}

// Order matters: the results families are more specific than their session
// siblings, so they are tested first.
const DYNAMIC_TITLES = [
  ['/dashboard/interview/results/', 'Interview Results'],
  ['/dashboard/interview/', 'Interview Session'],
  ['/dashboard/learning-path/', 'Learning Path'],
  ['/results/', 'Resume Results'],
  ['/job/', 'Job Details'],
]

export function routeTitleFor(pathname) {
  if (ROUTE_TITLES[pathname]) return ROUTE_TITLES[pathname]
  for (const [prefix, title] of DYNAMIC_TITLES) {
    if (pathname.startsWith(prefix)) return title
  }
  return null
}
