import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, renderHook } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'

const mocks = vi.hoisted(() => ({
  clearApiReadCache: vi.fn(),
}))

vi.mock('../../../shared/api/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    defaults: { headers: { common: {} } },
  },
  API_BASE_URL: '',
  // `endSession()` resets the API client's read-through cache too, and the
  // login page crosses the session boundary through it.
  clearApiReadCache: mocks.clearApiReadCache,
}))

import api from '../../../shared/api/api'
import LoginPage from './LoginPage'
import NoPortalPage from './NoPortalPage'
import { expectSequentialHeadings } from '../../../test/headingOrder'
import { __resetAuthTokenForTests, setAuthToken } from '../../../shared/utils/authToken'
import { useCachedQuery, clearQueryCache, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'

const signedInUser = {
  id: 1,
  email: 'student@example.com',
  name: 'Student',
  phone: '+911234567890',
  role: 'student',
  is_active: true,
}

// A session token shaped like the ones the API mints (`sub` = the user id).
const jwtFor = (id) => `hdr.${btoa(JSON.stringify({ sub: String(id), role: 'student' }))}.sig`

function LocationProbe() {
  const location = useLocation()
  return <div data-testid="location-search">{location.search}</div>
}

/**
 * Reads the shared `user` entry without fetching it. Rendering it on the
 * post-login route proves the login page refreshed the entry the dashboard
 * layout renders, instead of leaving the layout to fetch its own copy.
 */
function CachedUserProbe() {
  const { data } = useCachedQuery('user', () => Promise.resolve(null), {
    ttlMs: 60_000,
    enabled: false,
  })
  return <div data-testid="cached-user">{data?.email ?? 'none'}</div>
}

function loginRoutes() {
  return (
    <Routes>
      <Route
        path="/login"
        element={(
          <>
            <LoginPage />
            <LocationProbe />
          </>
        )}
      />
      <Route
        path="/student/dashboard"
        element={(
          <>
            <div>STUDENT_DASH</div>
            <CachedUserProbe />
            <LocationProbe />
          </>
        )}
      />
      <Route path="/student/applications" element={<div>STUDENT_APPS</div>} />
      <Route path="/admin/dashboard" element={<div>ADMIN_DASH</div>} />
      <Route path="/admin/users" element={<div>ADMIN_USERS</div>} />
      <Route path="/forgot-password" element={<div>FORGOT</div>} />
      <Route path="/register" element={<div>REGISTER</div>} />
      <Route path="/no-portal" element={<NoPortalPage />} />
    </Routes>
  )
}

function renderLogin(initialEntry = '/login') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      {loginRoutes()}
    </MemoryRouter>
  )
}

describe('LoginPage — credential login contract', () => {
  beforeEach(() => {
    __resetAuthTokenForTests()
    sessionStorage.clear()
    vi.clearAllMocks()
    localStorage.clear()
    // The shared cache outlives a test: a warm `user` entry would skip reads.
    clearQueryCache()
    // The post-login refresh of the shared `user` entry reads /api/auth/me.
    api.get.mockResolvedValue({ data: signedInUser })
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('submits OAuth2 form-encoded credentials to /api/auth/login and routes students to their dashboard', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-abc', user: { id: 1, role: 'student' } },
    })
    renderLogin()

    await user.type(screen.getByPlaceholderText('you@example.com'), 'student@example.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'secret123')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())

    expect(api.post).toHaveBeenCalledTimes(1)
    const [url, body, config] = api.post.mock.calls[0]
    expect(url).toBe('/api/auth/login')
    expect(config.headers['Content-Type']).toBe('application/x-www-form-urlencoded')
    // OAuth2PasswordRequestForm expects username/password fields
    expect(body.get('username')).toBe('student@example.com')
    expect(body.get('password')).toBe('secret123')

    // Session persisted for the rest of the app
    expect(JSON.parse(atob(sessionStorage.getItem('_secure_token')))).toBe('tok-abc')
    expect(JSON.parse(atob(sessionStorage.getItem('_secure_user')))).toEqual({ id: 1, role: 'student' })
    expect(api.defaults.headers.common.Authorization).toBe('Bearer tok-abc')
  })

  it('routes an employer to the no-portal screen instead of the student dashboard', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-e', user: { id: 2, role: 'employer' } },
    })
    renderLogin()

    await user.type(screen.getByPlaceholderText('you@example.com'), 'hr@corp.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'pw')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    // No employer portal exists, so the user is told that in plain language
    // rather than being routed into a student dashboard their role cannot open.
    expect(
      await screen.findByRole('heading', { name: /employer portal is not available yet/i })
    ).toBeInTheDocument()
    expect(screen.getByText(/employer tools/i)).toBeInTheDocument()
    expect(screen.queryByText(/\bdemo\b|\bapi\b/i)).not.toBeInTheDocument()
    expect(screen.queryByText('STUDENT_DASH')).not.toBeInTheDocument()
  })

  it('shows the backend error detail on failed login and does not create a session', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: { status: 401, data: { detail: 'Invalid email or password' } },
    })
    renderLogin()

    await user.type(screen.getByPlaceholderText('you@example.com'), 'student@example.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'bad')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    // The backend detail is surfaced verbatim — exactly once, in the inline
    // alert. It used to be duplicated by a toast with the same text.
    const notice = await screen.findByText('Invalid email or password')
    expect(screen.getAllByText('Invalid email or password')).toHaveLength(1)
    expect(notice.closest('[role="alert"]')).not.toBeNull()
    expect(screen.queryByText('STUDENT_DASH')).not.toBeInTheDocument()
    expect(sessionStorage.getItem('_secure_token')).toBeNull()
  })

  it('disables the submit button while a login request is in flight', async () => {
    const user = userEvent.setup()
    let resolveLogin
    api.post.mockReturnValueOnce(new Promise((resolve) => { resolveLogin = resolve }))
    renderLogin()

    await user.type(screen.getByPlaceholderText('you@example.com'), 's@e.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'pw')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    const submit = screen.getByRole('button', { name: /^sign in$/i })
    await waitFor(() => expect(submit).toBeDisabled())
    expect(submit).toHaveAttribute('aria-busy', 'true')

    resolveLogin({ data: { access_token: 't', user: { role: 'student' } } })
    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
  })

  it('renders navigation links to registration and password reset', () => {
    renderLogin()
    expect(screen.getByRole('link', { name: /create an account/i })).toHaveAttribute('href', '/register')
    expect(screen.getByRole('link', { name: /forgot password/i })).toHaveAttribute('href', '/forgot-password')
  })

  it('renders desktop and mobile CareerSync AI brand headers as links to /', () => {
    renderLogin()
    const brandLinks = screen.getAllByRole('link', { name: /careersync ai/i })
    expect(brandLinks).toHaveLength(2)
    for (const link of brandLinks) {
      expect(link).toHaveAttribute('href', '/')
    }
  })

  it('remember-me persists only the email for prefill when checked', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-r', user: { id: 1, role: 'student' } },
    })
    renderLogin()

    await user.type(screen.getByPlaceholderText('you@example.com'), 'remember@example.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'pw123456')
    await user.click(screen.getByRole('checkbox', { name: /remember me/i }))
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
    // Only the email is persisted for prefill — never the password or token.
    expect(localStorage.getItem('remembered_email')).toBe('remember@example.com')
  })

  it('prefills the email from a previous remember-me choice and clears it when unchecked', async () => {
    localStorage.setItem('remembered_email', 'back@example.com')
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-r2', user: { id: 1, role: 'student' } },
    })
    renderLogin()

    expect(screen.getByPlaceholderText('you@example.com')).toHaveValue('back@example.com')
    expect(screen.getByRole('checkbox', { name: /remember me/i })).toBeChecked()

    await user.click(screen.getByRole('checkbox', { name: /remember me/i }))
    await user.type(screen.getByPlaceholderText('Enter your password'), 'pw')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
    expect(localStorage.getItem('remembered_email')).toBeNull()
  })
})

describe('LoginPage - Google OAuth exchange redemption', () => {
  beforeEach(() => {
    __resetAuthTokenForTests()
    sessionStorage.clear()
    vi.clearAllMocks()
    localStorage.clear()
    clearQueryCache()
    api.get.mockResolvedValue({ data: signedInUser })
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('redeems the exchange code, stores the session and routes by role', async () => {
    api.post.mockResolvedValueOnce({
      data: {
        access_token: 'tok-oauth',
        token_type: 'bearer',
        user: { id: 9, email: 'oauth@example.com', name: 'OAuth User', role: 'student' },
      },
    })
    renderLogin('/login?exchange=code-123')

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/api/auth/google/exchange', { code: 'code-123' }, {
      withCredentials: true,
    })

    // Same session persistence as the password flow
    expect(JSON.parse(atob(sessionStorage.getItem('_secure_token')))).toBe('tok-oauth')
    expect(JSON.parse(atob(sessionStorage.getItem('_secure_user')))).toEqual({
      id: 9,
      email: 'oauth@example.com',
      name: 'OAuth User',
      role: 'student',
    })
    expect(api.defaults.headers.common.Authorization).toBe('Bearer tok-oauth')
  })

  it('sends the HttpOnly exchange cookie with the redemption POST', async () => {
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-cookie', user: { id: 11, role: 'student' } },
    })
    renderLogin('/login?exchange=cookie-code')

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
    const exchangeCall = api.post.mock.calls.find(
      ([url]) => url === '/api/auth/google/exchange'
    )
    expect(exchangeCall).toBeDefined()
    expect(exchangeCall[1]).toEqual({ code: 'cookie-code' })
    // Without credentials the backend cannot see the binding cookie and the
    // exchange answers 400 even though the code itself is valid.
    expect(exchangeCall[2]).toMatchObject({ withCredentials: true })
  })

  it('redeems the single-use code exactly once under StrictMode double effects', async () => {
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-strict', user: { id: 10, role: 'student' } },
    })
    render(
      <React.StrictMode>
        <MemoryRouter initialEntries={['/login?exchange=strict-code']}>
          {loginRoutes()}
        </MemoryRouter>
      </React.StrictMode>
    )

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/api/auth/google/exchange', { code: 'strict-code' }, {
      withCredentials: true,
    })
  })

  it('shows the backend error and stays on the login page for an invalid or expired code', async () => {
    api.post.mockRejectedValueOnce({
      response: {
        status: 400,
        data: { detail: 'Invalid or expired exchange code. Please sign in again.' },
      },
    })
    renderLogin('/login?exchange=stale-code')

    // The backend detail is reported verbatim exactly once, in the inline
    // alert — the same single-channel display as a failed password login.
    const notice = await screen.findByText('Invalid or expired exchange code. Please sign in again.')
    expect(
      screen.getAllByText('Invalid or expired exchange code. Please sign in again.')
    ).toHaveLength(1)
    expect(notice.closest('[role="alert"]')).not.toBeNull()
    expect(screen.getAllByRole('alert')).toHaveLength(1)

    expect(screen.queryByText('STUDENT_DASH')).not.toBeInTheDocument()
    expect(sessionStorage.getItem('_secure_token')).toBeNull()
    // The dead code is stripped from the URL, and the request is not retried
    expect(screen.getByTestId('location-search')).toHaveTextContent('')
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('does not call the exchange endpoint when no exchange param is present', async () => {
    renderLogin()

    await waitFor(() => expect(screen.getByPlaceholderText('you@example.com')).toBeInTheDocument())
    expect(api.post).not.toHaveBeenCalled()
    expect(api.get).not.toHaveBeenCalled()
  })
})

describe('LoginPage — post-login shared cache (P1-24)', () => {
  beforeEach(() => {
    __resetAuthTokenForTests()
    sessionStorage.clear()
    vi.clearAllMocks()
    delete api.defaults.headers.common.Authorization
    localStorage.clear()
    clearQueryCache()
    api.get.mockResolvedValue({ data: signedInUser })
  })

  afterEach(() => {
    clearQueryCache()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('refreshes the shared user cache after a password login so the layout reuses it', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-cache', user: { id: 1, role: 'student' } },
    })
    renderLogin()

    await user.type(screen.getByPlaceholderText('you@example.com'), 'student@example.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'secret123')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())

    // The post-login user read went through the shared cache (not a standalone
    // /api/auth/me), and the entry is warm for the next surface.
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(api.get).toHaveBeenCalledWith('/api/auth/me')
    await waitFor(() => {
      expect(screen.getByTestId('cached-user')).toHaveTextContent('student@example.com')
    })
  })

  it('refreshes the shared user cache after a Google exchange login', async () => {
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-ex', user: { id: 9, role: 'student' } },
    })
    renderLogin('/login?exchange=code-cache')

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
    expect(api.get).toHaveBeenCalledWith('/api/auth/me')
    await waitFor(() => {
      expect(screen.getByTestId('cached-user')).toHaveTextContent('student@example.com')
    })
  })

  it('strips a bare ?token= query parameter without calling /api/auth/me or creating a session', async () => {
    renderLogin(`/login?token=${encodeURIComponent(jwtFor(12))}`)

    await waitFor(() => expect(screen.getByTestId('location-search')).toHaveTextContent(''))
    expect(screen.getByPlaceholderText('you@example.com')).toBeInTheDocument()
    expect(screen.queryByText('STUDENT_DASH')).not.toBeInTheDocument()
    expect(api.get).not.toHaveBeenCalled()
    expect(api.post).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('_secure_token')).toBeNull()
    expect(sessionStorage.getItem('_secure_user')).toBeNull()
    expect(api.defaults.headers.common.Authorization).toBeUndefined()
  })

  it('strips an empty ?token= query parameter and stays on the sign-in form', async () => {
    renderLogin('/login?token=')

    await waitFor(() => expect(screen.getByTestId('location-search')).toHaveTextContent(''))
    expect(screen.getByPlaceholderText('you@example.com')).toBeInTheDocument()
    expect(api.get).not.toHaveBeenCalled()
    expect(api.post).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('_secure_token')).toBeNull()
  })
})

describe('LoginPage — a sign-in cannot inherit the previous session (C2)', () => {
  beforeEach(() => {
    __resetAuthTokenForTests()
    sessionStorage.clear()
    vi.clearAllMocks()
    localStorage.clear()
    clearQueryCache()
    api.get.mockResolvedValue({ data: signedInUser })
  })

  afterEach(() => {
    clearQueryCache()
    __resetAuthTokenForTests()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  async function submitPasswordLogin(email) {
    const user = userEvent.setup()
    await user.type(screen.getByPlaceholderText('you@example.com'), email)
    await user.type(screen.getByPlaceholderText('Enter your password'), 'pw')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))
  }

  it('drops the previous account’s cached user and credits when another account signs in', async () => {
    // A first account is signed in and both of its entries are warm.
    setAuthToken(jwtFor(1))
    const oldUserFetcher = vi
      .fn()
      .mockResolvedValue({ id: 1, email: 'first@example.com', role: 'student' })
    const warmUser = renderHook(() => useCachedQuery(CACHE_KEYS.user, oldUserFetcher))
    await waitFor(() => expect(warmUser.result.current.data).toMatchObject({ id: 1 }))
    warmUser.unmount()

    const creditsFetcher = vi.fn().mockResolvedValue({ current_credits: 30 })
    const warmCredits = renderHook(() => useCachedQuery(CACHE_KEYS.credits, creditsFetcher))
    await waitFor(() => expect(warmCredits.result.current.data).toEqual({ current_credits: 30 }))
    warmCredits.unmount()

    // A different account signs in.
    api.post.mockResolvedValueOnce({
      data: { access_token: jwtFor(2), user: { id: 2, role: 'student' } },
    })
    api.get.mockResolvedValue({ data: { id: 2, email: 'second@example.com', role: 'student' } })
    renderLogin()
    await submitPasswordLogin('second@example.com')

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
    // The shared entry the dashboard renders is this account's read, never the
    // previous account's warm copy.
    await waitFor(() =>
      expect(screen.getByTestId('cached-user')).toHaveTextContent('second@example.com')
    )

    // The previous account's balance is not served either: a consumer re-reads.
    const nextCredits = renderHook(() => useCachedQuery(CACHE_KEYS.credits, creditsFetcher))
    await waitFor(() => expect(creditsFetcher).toHaveBeenCalledTimes(2))
    nextCredits.unmount()
  })

  it('discards a user read that was still in flight when the new session began', async () => {
    // The previous session's read never settled before the new sign-in.
    setAuthToken(jwtFor(1))
    let releaseOld
    const oldUserFetcher = vi.fn(
      () => new Promise((resolve) => { releaseOld = resolve })
    )
    const pending = renderHook(() => useCachedQuery(CACHE_KEYS.user, oldUserFetcher))
    await waitFor(() => expect(oldUserFetcher).toHaveBeenCalledTimes(1))
    pending.unmount()

    api.post.mockResolvedValueOnce({
      data: { access_token: jwtFor(2), user: { id: 2, role: 'student' } },
    })
    api.get.mockResolvedValue({ data: { id: 2, email: 'second@example.com', role: 'student' } })
    renderLogin()
    await submitPasswordLogin('second@example.com')

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
    await waitFor(() =>
      expect(screen.getByTestId('cached-user')).toHaveTextContent('second@example.com')
    )

    // The pre-boundary read finally answers with the account that signed out.
    await act(async () => {
      releaseOld({ id: 1, email: 'first@example.com', role: 'student' })
      await Promise.resolve()
    })

    // It is discarded, not cached: the surface still renders this session.
    expect(screen.getByTestId('cached-user')).toHaveTextContent('second@example.com')
  })

  it('does not overwrite an existing session when visiting /login?token=<attacker_jwt>', async () => {
    const victimToken = jwtFor(1)
    const victimUser = { id: 1, email: 'victim@example.com', role: 'student' }
    setAuthToken(victimToken)
    sessionStorage.setItem('_secure_user', btoa(JSON.stringify(victimUser)))
    api.defaults.headers.common.Authorization = `Bearer ${victimToken}`

    renderLogin(`/login?token=${encodeURIComponent(jwtFor(2))}`)

    await waitFor(() => expect(screen.getByTestId('location-search')).toHaveTextContent(''))
    expect(screen.queryByText('STUDENT_DASH')).not.toBeInTheDocument()
    expect(api.get).not.toHaveBeenCalled()
    expect(api.post).not.toHaveBeenCalled()
    expect(mocks.clearApiReadCache).not.toHaveBeenCalled()
    expect(JSON.parse(atob(sessionStorage.getItem('_secure_token')))).toBe(victimToken)
    expect(JSON.parse(atob(sessionStorage.getItem('_secure_user')))).toEqual(victimUser)
    expect(api.defaults.headers.common.Authorization).toBe(`Bearer ${victimToken}`)
  })
})

describe('LoginPage — return URL restoration and session-expired banner', () => {
  beforeEach(() => {
    __resetAuthTokenForTests()
    sessionStorage.clear()
    vi.clearAllMocks()
    localStorage.clear()
    clearQueryCache()
    api.get.mockResolvedValue({ data: signedInUser })
  })

  afterEach(() => {
    clearQueryCache()
    __resetAuthTokenForTests()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('shows an accessible session-expired alert banner, strips the query param, and clears on error', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: { status: 401, data: { detail: 'Invalid email or password' } },
    })

    renderLogin('/login?reason=session_expired')

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'Your session expired. Sign in again to return to where you left off.'
    )
    expect(screen.getByTestId('location-search')).toHaveTextContent('')

    await user.type(screen.getByPlaceholderText('you@example.com'), 'student@example.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'wrong')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    await waitFor(() => expect(screen.getByText('Invalid email or password')).toBeInTheDocument())
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(
      screen.queryByText('Your session expired. Sign in again to return to where you left off.')
    ).not.toBeInTheDocument()
  })

  it('restores a saved student route after password login and clears storage', async () => {
    const user = userEvent.setup()
    sessionStorage.setItem('post_login_redirect', '/student/applications?status=applied')
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-student', user: { id: 1, role: 'student' } },
    })

    renderLogin('/login?reason=session_expired')

    await user.type(screen.getByPlaceholderText('you@example.com'), 'student@example.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'secret123')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    await waitFor(() => expect(screen.getByText('STUDENT_APPS')).toBeInTheDocument())
    expect(sessionStorage.getItem('post_login_redirect')).toBeNull()
  })

  it('restores a saved student route after Google OAuth exchange login', async () => {
    sessionStorage.setItem('post_login_redirect', '/student/applications')
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-oauth', user: { id: 9, role: 'student' } },
    })

    renderLogin('/login?exchange=code-redirect')

    await waitFor(() => expect(screen.getByText('STUDENT_APPS')).toBeInTheDocument())
    expect(sessionStorage.getItem('post_login_redirect')).toBeNull()
  })

  it('restores a saved admin route for an admin login', async () => {
    const user = userEvent.setup()
    sessionStorage.setItem('post_login_redirect', '/admin/users')
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-admin', user: { id: 3, role: 'admin' } },
    })

    renderLogin()

    await user.type(screen.getByPlaceholderText('you@example.com'), 'admin@example.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'secret123')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    await waitFor(() => expect(screen.getByText('ADMIN_USERS')).toBeInTheDocument())
    expect(sessionStorage.getItem('post_login_redirect')).toBeNull()
  })

  it('blocks open redirects and falls back to the role dashboard', async () => {
    const user = userEvent.setup()
    sessionStorage.setItem('post_login_redirect', '//evil.example/phish')
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-student', user: { id: 1, role: 'student' } },
    })

    renderLogin()

    await user.type(screen.getByPlaceholderText('you@example.com'), 'student@example.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'secret123')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
    expect(sessionStorage.getItem('post_login_redirect')).toBeNull()
  })

  it('falls back to the signed-in role dashboard when the saved route belongs to another role', async () => {
    const user = userEvent.setup()
    sessionStorage.setItem('post_login_redirect', '/admin/users')
    api.post.mockResolvedValueOnce({
      data: { access_token: 'tok-student', user: { id: 1, role: 'student' } },
    })

    renderLogin()

    await user.type(screen.getByPlaceholderText('you@example.com'), 'student@example.com')
    await user.type(screen.getByPlaceholderText('Enter your password'), 'secret123')
    await user.click(screen.getByRole('button', { name: /^sign in$/i }))

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
    expect(screen.queryByText('ADMIN_USERS')).not.toBeInTheDocument()
    expect(sessionStorage.getItem('post_login_redirect')).toBeNull()
  })

  it('describes the student workflow in the left panel without employer-alignment claims', () => {
    renderLogin()
    expect(
      screen.getByText(/parse your resume, match against approved job listings, and practise interviews with structured feedback\./i)
    ).toBeInTheDocument()
    expect(screen.queryByText(/candidates and employers/i)).not.toBeInTheDocument()
  })

  it('prefills email from sanitized location.state.email before remembered_email', () => {
    localStorage.setItem('remembered_email', 'old@example.com')
    renderLogin({
      pathname: '/login',
      state: {
        email: '  Verified@Example.COM  ',
        message: 'Email verified! Please login.',
      },
    })

    expect(screen.getByPlaceholderText('you@example.com')).toHaveValue('verified@example.com')
    expect(screen.getByText('Email verified! Please login.')).toBeInTheDocument()
  })

  it('falls back to remembered_email when location.state.email is invalid', () => {
    localStorage.setItem('remembered_email', 'saved@example.com')
    renderLogin({
      pathname: '/login',
      state: { email: 'not-an-email' },
    })

    expect(screen.getByPlaceholderText('you@example.com')).toHaveValue('saved@example.com')
  })

  it('maintains sequential heading levels across the split auth layout', () => {
    const { container } = renderLogin()
    const outline = expectSequentialHeadings(container)
    expect(outline.some((h) => h.level === 2 && h.text === 'Smart Resume Parser')).toBe(true)
    expect(outline.some((h) => h.level === 2 && h.text === 'Sign In')).toBe(true)
  })

  it('renders a warning banner with scheduled deletion date and prefilled support link when cancellation email failed', () => {
    renderLogin({
      pathname: '/login',
      state: {
        warning:
          'Your account is scheduled for deletion, but we could not send the cancellation email.',
        deletionScheduledFor: '2026-12-26T08:00:00+00:00',
        supportSubject: 'Cancel scheduled account deletion',
      },
    })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/could not send the cancellation email/i)
    expect(alert).toHaveTextContent(/December 26, 2026/i)
    const supportLink = screen.getByRole('link', { name: /support@careersync\.com/i })
    expect(supportLink.getAttribute('href')).toContain(
      'mailto:support@careersync.com?subject=Cancel%20scheduled%20account%20deletion&body='
    )
  })
})
