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

export const POST_LOGIN_REDIRECT_KEY = 'post_login_redirect'

const AUTH_LOOP_PATHS = [
  '/login',
  '/register',
  '/verify-code',
  '/resend-verification',
  '/forgot-password',
  '/reset-password',
]

const hasControlChar = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const parseRelativePath = (path) => {
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.startsWith('//')
  ) {
    return null
  }
  if (path.includes('\\') || hasControlChar(path)) {
    return null
  }
  try {
    const parsed = new URL(path, 'https://careersync.invalid')
    if (parsed.origin !== 'https://careersync.invalid') {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

const matchesPathPrefix = (pathname, prefix) =>
  pathname === prefix || pathname.startsWith(`${prefix}/`)

export const isSafeReturnPath = (path) => {
  const parsed = parseRelativePath(path)
  if (!parsed) return false

  const { pathname } = parsed
  if (
    AUTH_LOOP_PATHS.some((authPath) => matchesPathPrefix(pathname, authPath))
  ) {
    return false
  }
  return true
}

export const isPathAllowedForRole = (path, role) => {
  if (!isSafeReturnPath(path)) return false

  const parsed = parseRelativePath(path)
  if (!parsed) return false

  const { pathname } = parsed

  if (role === 'student') {
    return (
      pathname === '/' ||
      pathname === '/dashboard' ||
      matchesPathPrefix(pathname, '/student') ||
      matchesPathPrefix(pathname, '/results') ||
      pathname.startsWith('/dashboard/') ||
      pathname === '/jobs' ||
      pathname.startsWith('/job/')
    )
  }

  if (role === 'admin') {
    return (
      pathname === '/' ||
      pathname === '/dashboard' ||
      matchesPathPrefix(pathname, '/admin') ||
      pathname === '/jobs' ||
      pathname.startsWith('/job/')
    )
  }

  return pathname === '/no-portal'
}

export const savePostLoginRedirect = (path) => {
  if (!isSafeReturnPath(path)) return false
  try {
    sessionStorage.setItem(POST_LOGIN_REDIRECT_KEY, path)
    return true
  } catch {
    return false
  }
}

export const consumePostLoginRedirect = (role) => {
  try {
    const saved = sessionStorage.getItem(POST_LOGIN_REDIRECT_KEY)
    if (saved !== null) {
      sessionStorage.removeItem(POST_LOGIN_REDIRECT_KEY)
    }
    if (saved && isPathAllowedForRole(saved, role)) {
      return saved
    }
    return null
  } catch {
    return null
  }
}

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
