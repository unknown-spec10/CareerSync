import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../shared/api/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    defaults: { headers: { common: {} } },
  },
  apiUrl: (path) => path,
  clearApiReadCache: vi.fn(),
  API_BASE_URL: '',
}))

import api from '../shared/api/api'
import LoginPage from '../features/auth/pages/LoginPage'
import { __resetAuthTokenForTests } from '../shared/utils/authToken'
import { clearQueryCache } from '../shared/hooks/useCachedQuery'

const renderLogin = (entry = '/login') =>
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/student/dashboard" element={<div>DASH</div>} />
      </Routes>
    </MemoryRouter>
  )

async function submit() {
  const user = userEvent.setup()
  await user.type(screen.getByPlaceholderText('you@example.com'), 'student@example.com')
  await user.type(screen.getByPlaceholderText('Enter your password'), 'pw')
  await user.click(screen.getByRole('button', { name: /^sign in$/i }))
  return screen.findByRole('alert')
}

const refusal = ({ status, detail, code }) => ({
  response: { status, data: code ? { detail, code } : { detail } },
})

const verificationLink = () =>
  screen.queryByRole('link', { name: /enter your verification code/i })

describe('LoginPage — machine-readable refusal codes', () => {
  beforeEach(() => {
    __resetAuthTokenForTests()
    sessionStorage.clear()
    localStorage.clear()
    clearQueryCache()
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    clearQueryCache()
    __resetAuthTokenForTests()
    vi.restoreAllMocks()
  })

  it('offers the verification path only for email_not_verified', async () => {
    api.post.mockRejectedValueOnce(refusal({
      status: 403,
      detail: 'Please confirm your address before signing in.',
      code: 'email_not_verified',
    }))
    renderLogin()
    const alert = await submit()

    expect(alert).toHaveTextContent('Please confirm your address before signing in.')
    expect(verificationLink()).toHaveAttribute(
      'href',
      `/verify-code?email=${encodeURIComponent('student@example.com')}`
    )
  })

  it('does not offer the verification path for account_deactivated, even if the prose says verify', async () => {
    api.post.mockRejectedValueOnce(refusal({
      status: 403,
      detail: 'Verification is not the issue; this account is deactivated.',
      code: 'account_deactivated',
    }))
    renderLogin()
    const alert = await submit()

    expect(alert).toHaveTextContent(/account is deactivated/i)
    expect(verificationLink()).toBeNull()
  })

  it('does not offer the verification path for invalid_credentials', async () => {
    api.post.mockRejectedValueOnce(refusal({
      status: 401,
      detail: 'Incorrect email or password',
      code: 'invalid_credentials',
    }))
    renderLogin()
    await submit()

    expect(verificationLink()).toBeNull()
  })

  it('falls back to the status + prose when an older response has no code', async () => {
    api.post.mockRejectedValueOnce(refusal({
      status: 403,
      detail: 'Email not verified. Enter your verification code or request a new one.',
    }))
    renderLogin()
    await submit()

    expect(verificationLink()).not.toBeNull()
  })

  it('does not treat every 403 as unverified (legacy fallback stays narrow)', async () => {
    api.post.mockRejectedValueOnce(refusal({
      status: 403,
      detail: 'Account is deactivated',
    }))
    renderLogin()
    await submit()

    expect(verificationLink()).toBeNull()
  })

  it('reads ?code= on the Google callback redirect instead of the prose', async () => {
    // The prose mentions verification, but the stable code says the login
    // method is wrong — the code wins, so no verification action is offered.
    renderLogin(
      '/login?error=Email%20not%20verified%20for%20this%20provider&code=login_method_mismatch'
    )

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Email not verified for this provider')
    expect(verificationLink()).toBeNull()
  })

  it('does not offer the password verification path for oauth_email_unverified', async () => {
    localStorage.setItem('remembered_email', 'prefill@example.com')
    renderLogin(
      '/login?error=Your%20Google%20account%20email%20must%20be%20verified%20to%20sign%20in.&code=oauth_email_unverified'
    )

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Your Google account email must be verified to sign in.')
    expect(verificationLink()).toBeNull()
  })

  it('offers the verification path from a callback ?code= when an email can be prefilled', async () => {
    localStorage.setItem('remembered_email', 'prefill@example.com')
    renderLogin('/login?error=Please%20verify%20your%20email.&code=email_not_verified')

    const link = await screen.findByRole('link', { name: /enter your verification code/i })
    expect(link).toHaveAttribute(
      'href',
      `/verify-code?email=${encodeURIComponent('prefill@example.com')}`
    )
  })

  it('falls back to the prose for an unknown code', async () => {
    api.post.mockRejectedValueOnce(refusal({
      status: 403,
      detail: 'Email not verified. Enter your verification code.',
      code: 'a_future_code_this_client_does_not_know',
    }))
    renderLogin()
    await submit()

    expect(verificationLink()).not.toBeNull()
  })
})
