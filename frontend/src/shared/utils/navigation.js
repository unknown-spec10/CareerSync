/**
 * Role -> dashboard path mapping.
 * Dedupe of role redirect logic in DashboardRouter,
 * ProtectedRoute, DashboardLayout and Navbar.
 *
 * `employer` is a real role in the API (and the `Employer` model exists) but
 * this demo has no employer portal. It must not fall through to the student
 * dashboard, whose guard admits only students and would leave an empty shell;
 * it goes to the explicit no-portal screen instead. Callers pass that screen as
 * their fallback too, so any other unsupported role lands there as well.
 */

export const getDashboardPath = (role, fallback = '/login') => {
  switch (role) {
    case 'student':
      return '/student/dashboard'
    case 'admin':
      return '/admin/dashboard'
    case 'employer':
      return '/no-portal'
    default:
      return fallback
  }
}

export default getDashboardPath
