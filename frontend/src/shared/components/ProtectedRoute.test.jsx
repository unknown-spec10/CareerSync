import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, renderHook } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import ProtectedRoute from './ProtectedRoute'
import NoPortalPage from '../../features/auth/pages/NoPortalPage'
import { __resetAuthTokenForTests } from '../utils/authToken'
import {
  useCachedQuery,
  clearQueryCache,
  CACHE_KEYS,
} from '../hooks/useCachedQuery'

const enc = (obj) => btoa(JSON.stringify(obj))

const validToken = () =>
  `hdr.${enc({ exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`
const expiredToken = () =>
  `hdr.${enc({ exp: Math.floor(Date.now() / 1000) - 60 })}.sig`

const student = { id: 1, role: 'student', email: 's@example.com' }
const employer = { id: 2, role: 'employer', email: 'e@example.com' }
const admin = { id: 3, role: 'admin', email: 'a@example.com' }

function LoginProbe() {
  const location = useLocation()
  return (
    <div>
      <div>LOGIN_PAGE</div>
      <div data-testid="login-search">{location.search}</div>
    </div>
  )
}

function renderAt(path, allowedRoles) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      {/* The real shell always renders exactly one <main>; mirroring it here
          lets the no-portal case assert the user sees content, not an empty
          landmark. */}
      <main data-testid="route-main">
        <Routes>
          <Route
            path="/test"
            element={
              <ProtectedRoute allowedRoles={allowedRoles}>
                <div>PROTECTED_CONTENT</div>
              </ProtectedRoute>
            }
          />
          <Route
            path="/student/applications"
            element={
              <ProtectedRoute allowedRoles={allowedRoles}>
                <div>PROTECTED_CONTENT</div>
              </ProtectedRoute>
            }
          />
          <Route path="/login" element={<LoginProbe />} />
          <Route path="/no-portal" element={<NoPortalPage />} />
          <Route path="/student/dashboard" element={<div>STUDENT_DASH</div>} />
          <Route path="/admin/dashboard" element={<div>ADMIN_DASH</div>} />
        </Routes>
      </main>
    </MemoryRouter>,
  )
}

describe('ProtectedRoute', () => {
  beforeEach(() => {
    __resetAuthTokenForTests()
    sessionStorage.clear()
    // The shared cache outlives a test file: start every case from empty.
    clearQueryCache()
  })
  afterEach(() => {
    sessionStorage.clear()
    clearQueryCache()
  })

  it('redirects unauthenticated visitors to /login', async () => {
    renderAt('/test', [])
    await waitFor(() =>
      expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument(),
    )
    expect(screen.queryByText('PROTECTED_CONTENT')).not.toBeInTheDocument()
  })

  it('clears stale sessions before redirecting', async () => {
    // login_time older than the 8-hour session window
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now() - 9 * 60 * 60 * 1000)),
    )
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify(validToken())))
    renderAt('/test', [])
    await waitFor(() =>
      expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument(),
    )
    expect(sessionStorage.getItem('_secure_token')).toBeNull()
  })

  it('renders children for an authenticated user with an allowed role', async () => {
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify(validToken())))
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(student)))
    renderAt('/test', ['student'])
    await waitFor(() =>
      expect(screen.getByText('PROTECTED_CONTENT')).toBeInTheDocument(),
    )
  })

  it('bounces a student off a role-restricted route to their own dashboard (UI-level authorization)', async () => {
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify(validToken())))
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(student)))
    renderAt('/test', ['staff'])
    await waitFor(() =>
      expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument(),
    )
    expect(screen.queryByText('PROTECTED_CONTENT')).not.toBeInTheDocument()
  })

  it('sends an employer to the no-portal screen, not the student dashboard', async () => {
    // C23: the guard's old fallback was /student/dashboard, whose own guard
    // rejects 'employer' — the user stayed inside the dashboard shell with an
    // empty page. The no-portal screen must explain the gap and offer a way
    // out inside a non-empty main landmark.
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify(validToken())))
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(employer)))
    renderAt('/test', ['student'])

    await waitFor(() =>
      expect(
        screen.getByRole('heading', { name: /no portal for this role/i }),
      ).toBeInTheDocument(),
    )
    expect(screen.getByTestId('route-main')).toHaveTextContent(
      /no employer portal/i,
    )
    expect(screen.queryByText('STUDENT_DASH')).not.toBeInTheDocument()
    expect(screen.queryByText('PROTECTED_CONTENT')).not.toBeInTheDocument()

    // The screen is not a dead end: sign-out ends the session and goes to login.
    await userEvent.click(screen.getByRole('button', { name: /sign out/i }))
    await waitFor(() =>
      expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument(),
    )
    expect(sessionStorage.getItem('_secure_token')).toBeNull()
  })

  it('renders children for an admin on an admin-only route', async () => {
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify(validToken())))
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(admin)))
    renderAt('/test', ['admin'])
    await waitFor(() =>
      expect(screen.getByText('PROTECTED_CONTENT')).toBeInTheDocument(),
    )
  })

  it('bounces an admin off a student-only route to /admin/dashboard', async () => {
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify(validToken())))
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(admin)))
    renderAt('/test', ['student'])
    await waitFor(() =>
      expect(screen.getByText('ADMIN_DASH')).toBeInTheDocument(),
    )
    expect(screen.queryByText('PROTECTED_CONTENT')).not.toBeInTheDocument()
    expect(screen.queryByText('STUDENT_DASH')).not.toBeInTheDocument()
  })

  it('bounces a student off an admin-only route to /student/dashboard', async () => {
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify(validToken())))
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(student)))
    renderAt('/test', ['admin'])
    await waitFor(() =>
      expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument(),
    )
    expect(screen.queryByText('PROTECTED_CONTENT')).not.toBeInTheDocument()
    expect(screen.queryByText('ADMIN_DASH')).not.toBeInTheDocument()
  })

  it('rejects expired tokens even when session data exists', async () => {
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem(
      '_secure_token',
      btoa(JSON.stringify(expiredToken())),
    )
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(student)))
    renderAt('/test', ['student'])
    await waitFor(() =>
      expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument(),
    )
    expect(screen.queryByText('PROTECTED_CONTENT')).not.toBeInTheDocument()
  })

  it('treats malformed tokens as unauthenticated rather than crashing', async () => {
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify('not-a-jwt')))
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(student)))
    renderAt('/test', ['student'])
    await waitFor(() =>
      expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument(),
    )
  })

  it('ends the session and drops the shared caches when the token has expired', async () => {
    // Warm the shared `user` entry as the signed-in account would have.
    const fetcher = vi
      .fn()
      .mockResolvedValue({ id: 1, email: 'first@example.com' })
    const warm = renderHook(() => useCachedQuery(CACHE_KEYS.user, fetcher))
    await waitFor(() =>
      expect(warm.result.current.data).toEqual({
        id: 1,
        email: 'first@example.com',
      }),
    )
    warm.unmount()

    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem(
      '_secure_token',
      btoa(JSON.stringify(expiredToken())),
    )
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(student)))

    renderAt('/test', ['student'])
    await waitFor(() =>
      expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument(),
    )
    // An expiry is a session end, not just a redirect: the token is gone…
    expect(sessionStorage.getItem('_secure_token')).toBeNull()

    // …and so is the cached `user` entry the next sign-in would have rendered.
    const next = renderHook(() => useCachedQuery(CACHE_KEYS.user, fetcher))
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
    next.unmount()
  })

  it('saves deep-link path without expiry reason when signed out', async () => {
    renderAt('/student/applications?status=applied', ['student'])
    await waitFor(() =>
      expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument(),
    )
    expect(sessionStorage.getItem('post_login_redirect')).toBe(
      '/student/applications?status=applied',
    )
    expect(screen.getByTestId('login-search')).toHaveTextContent('')
  })

  it('saves return path and passes reason=session_expired on 8-hour timeout', async () => {
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now() - 9 * 60 * 60 * 1000)),
    )
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify(validToken())))
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(student)))

    renderAt('/student/applications?tab=saved', ['student'])
    await waitFor(() =>
      expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument(),
    )
    expect(sessionStorage.getItem('post_login_redirect')).toBe(
      '/student/applications?tab=saved',
    )
    expect(screen.getByTestId('login-search')).toHaveTextContent(
      '?reason=session_expired',
    )
  })

  it('saves return path and passes reason=session_expired on expired or malformed JWT', async () => {
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem(
      '_secure_token',
      btoa(JSON.stringify(expiredToken())),
    )
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(student)))

    const { unmount } = renderAt('/student/applications', ['student'])
    await waitFor(() =>
      expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument(),
    )
    expect(sessionStorage.getItem('post_login_redirect')).toBe(
      '/student/applications',
    )
    expect(screen.getByTestId('login-search')).toHaveTextContent(
      '?reason=session_expired',
    )
    unmount()

    sessionStorage.clear()
    __resetAuthTokenForTests()
    sessionStorage.setItem(
      '_secure_login_time',
      btoa(JSON.stringify(Date.now())),
    )
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify('not-a-jwt')))
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(student)))

    renderAt('/student/applications?from=malformed', ['student'])
    await waitFor(() =>
      expect(screen.getByText('LOGIN_PAGE')).toBeInTheDocument(),
    )
    expect(sessionStorage.getItem('post_login_redirect')).toBe(
      '/student/applications?from=malformed',
    )
    expect(screen.getByTestId('login-search')).toHaveTextContent(
      '?reason=session_expired',
    )
  })
})
