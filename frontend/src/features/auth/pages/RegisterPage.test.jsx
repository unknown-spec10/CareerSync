import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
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
  clearApiReadCache: mocks.clearApiReadCache,
}))

import api from '../../../shared/api/api'
import { __resetAuthTokenForTests } from '../../../shared/utils/authToken'
import { expectSequentialHeadings } from '../../../test/headingOrder'
import RegisterPage from './RegisterPage'

function LoginMarker() {
  const location = useLocation()
  return (
    <div>
      <div>LOGIN_MARKER</div>
      <div data-testid="login-state-email">{location.state?.email || ''}</div>
      <div data-testid="login-state-message">{location.state?.message || ''}</div>
    </div>
  )
}

function registerRoutes() {
  return (
    <Routes>
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/login" element={<LoginMarker />} />
      <Route path="/student/dashboard" element={<div>STUDENT_DASH</div>} />
      <Route path="/student/applications" element={<div>STUDENT_APPS</div>} />
      <Route path="/no-portal" element={<div>NO_PORTAL</div>} />
    </Routes>
  )
}

function renderRegister(initialEntry = '/register') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      {registerRoutes()}
    </MemoryRouter>
  )
}

// The page renders its inputs without label association (the `<label>`
// elements carry no `htmlFor` and do not wrap the controls), so fields are
// reached by placeholder. NOTE: an a11y gap — owned by another phase, not
// fixed here.
const nameField = () => screen.getByPlaceholderText('Jane Smith')
const emailField = () => screen.getByPlaceholderText('you@example.com')
const passwordField = () => screen.getByPlaceholderText('Min. 8 characters')
const phoneField = () => screen.getByPlaceholderText('+91 99999 00000')
const submitButton = () => screen.getByRole('button', { name: /^create account$/i })

async function fillRegistration(user, overrides = {}) {
  const values = {
    name: 'New Student',
    email: 'new@example.com',
    password: 'strongpass123',
    phone: '+91 90000 00000',
    ...overrides,
  }
  await user.type(nameField(), values.name)
  await user.type(emailField(), values.email)
  await user.type(passwordField(), values.password)
  if (values.phone) await user.type(phoneField(), values.phone)
  return values
}

describe('RegisterPage — account creation contract', () => {
  beforeEach(() => {
    __resetAuthTokenForTests()
    sessionStorage.clear()
    api.defaults.headers.common = {}
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('renders the heading, the four registration fields and the sign-in link', () => {
    renderRegister()

    expect(screen.getByRole('heading', { name: /create account/i })).toBeInTheDocument()
    expect(nameField()).toBeInTheDocument()
    expect(emailField()).toHaveAttribute('type', 'email')
    expect(passwordField()).toHaveAttribute('type', 'password')
    expect(passwordField()).toHaveAttribute('minLength', '8')
    expect(phoneField()).toHaveAttribute('type', 'tel')
    expect(submitButton()).toBeEnabled()
    expect(screen.getByRole('link', { name: /sign in here/i })).toHaveAttribute('href', '/login')
  })

  it('does not submit an empty form — native constraint validation blocks the request', async () => {
    const user = userEvent.setup()
    renderRegister()

    await user.click(submitButton())

    // NOTE: this page performs no JS-level validation and renders no in-app
    // validation message. The block comes from native HTML5 constraints
    // (`required`, `type="email"`, `minLength={8}`): jsdom fires no submit
    // event for a required-but-empty form and does not paint the browser
    // validation bubble into the DOM, so "no request was sent" is the only
    // observable outcome here. A visible inline error is a gap, not a
    // behaviour this test can assert.
    expect(api.post).not.toHaveBeenCalled()
    expect(submitButton()).toBeInTheDocument()
    // NOTE: jsdom does not enforce `minLength` on submit, so the 8-character
    // rule is covered by the attribute assertion above rather than by a
    // submit-blocking test.
  })

  it('POSTs the registration payload to /api/auth/register with role forced to student', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: { message: 'User registered successfully' } })
    renderRegister()

    // A mixed-case address is normalised before it is stored or verified.
    const values = await fillRegistration(user, { email: 'New@Example.COM' })
    await user.click(submitButton())

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    expect(api.post).toHaveBeenCalledWith('/api/auth/register', {
      name: values.name,
      email: 'new@example.com',
      password: values.password,
      phone: values.phone,
      role: 'student',
    })

    // Success advances to the in-page verification step (no navigation yet).
    expect(await screen.findByRole('heading', { name: /check your email/i })).toBeInTheDocument()
    expect(screen.getByText('new@example.com')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^create account$/i })).not.toBeInTheDocument()
    expect(screen.queryByText('LOGIN_MARKER')).not.toBeInTheDocument()
  })

  it('renders backend failures as text in the inline banner, never as [object Object]', async () => {
    const user = userEvent.setup()
    // FastAPI validation errors arrive as an object/array `detail`; the page
    // must flatten it through getApiError instead of rendering the raw object.
    api.post.mockRejectedValueOnce({
      response: { status: 400, data: { detail: {} } },
    })
    renderRegister()

    const values = await fillRegistration(user)
    await user.click(submitButton())

    expect(await screen.findByText('Registration failed')).toBeInTheDocument()
    expect(screen.queryByText('[object Object]')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /check your email/i })).not.toBeInTheDocument()

    // A string detail is surfaced verbatim on the retry.
    api.post.mockRejectedValueOnce({
      response: { status: 409, data: { detail: 'Email already registered' } },
    })
    await user.click(submitButton())

    expect(await screen.findByText('Email already registered')).toBeInTheDocument()
    expect(screen.queryByText('Registration failed')).not.toBeInTheDocument()
    expect(api.post).toHaveBeenCalledTimes(2)
    // The typed values survive the failure so the user can retry.
    expect(emailField()).toHaveValue(values.email)
  })

  it('disables the submit button and marks it busy while the request is in flight', async () => {
    const user = userEvent.setup()
    let resolveRegister
    api.post.mockReturnValueOnce(new Promise((resolve) => { resolveRegister = resolve }))
    renderRegister()

    await fillRegistration(user)
    await user.click(submitButton())

    await waitFor(() => expect(submitButton()).toBeDisabled())
    expect(submitButton()).toHaveAttribute('aria-busy', 'true')
    expect(api.post).toHaveBeenCalledTimes(1)

    resolveRegister({ data: {} })
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /check your email/i })).toBeInTheDocument()
    })
  })

  it('verifies the emailed code and navigates to /login once six digits are entered', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    api.post.mockResolvedValueOnce({ data: {} })
    renderRegister()

    const values = await fillRegistration(user)
    await user.click(submitButton())
    await screen.findByRole('heading', { name: /check your email/i })

    const verifyButton = screen.getByRole('button', { name: /verify email/i })
    const codeField = screen.getByPlaceholderText('Enter 6-digit code')
    // Six digits are required before the verify action is offered.
    expect(verifyButton).toBeDisabled()

    await user.type(codeField, '123')
    expect(verifyButton).toBeDisabled()
    await user.type(codeField, '456')
    expect(verifyButton).toBeEnabled()

    await user.click(verifyButton)

    await waitFor(() => expect(screen.getByText('LOGIN_MARKER')).toBeInTheDocument())
    expect(screen.getByTestId('login-state-email')).toHaveTextContent(values.email)
    expect(screen.getByTestId('login-state-message')).toHaveTextContent(/verified/i)
    expect(api.post).toHaveBeenLastCalledWith('/api/auth/verify-code', {
      email: values.email,
      code: '123456',
    })
  })

  it('opens a session and routes directly to the student dashboard when verify-code returns a token', async () => {
    const user = userEvent.setup()
    const verifiedUser = {
      id: 7,
      email: 'new@example.com',
      name: 'New Student',
      role: 'student',
      is_verified: true,
    }
    api.post.mockResolvedValueOnce({ data: {} })
    api.post.mockResolvedValueOnce({
      data: {
        status: 'success',
        message: 'Email verified successfully',
        access_token: 'verify-tok-123',
        token_type: 'bearer',
        user: verifiedUser,
      },
    })
    renderRegister()

    await fillRegistration(user)
    await user.click(submitButton())
    await screen.findByRole('heading', { name: /check your email/i })

    await user.type(screen.getByPlaceholderText('Enter 6-digit code'), '123456')
    await user.click(screen.getByRole('button', { name: /verify email/i }))

    await waitFor(() => expect(screen.getByText('STUDENT_DASH')).toBeInTheDocument())
    expect(JSON.parse(atob(sessionStorage.getItem('_secure_token')))).toBe('verify-tok-123')
    expect(JSON.parse(atob(sessionStorage.getItem('_secure_user')))).toEqual(verifiedUser)
    expect(api.defaults.headers.common.Authorization).toBe('Bearer verify-tok-123')
    expect(mocks.clearApiReadCache).toHaveBeenCalled()
  })

  it('honours a safe post_login_redirect after code verification', async () => {
    const user = userEvent.setup()
    sessionStorage.setItem('post_login_redirect', '/student/applications')
    api.post.mockResolvedValueOnce({ data: {} })
    api.post.mockResolvedValueOnce({
      data: {
        status: 'success',
        access_token: 'verify-tok-redirect',
        user: { id: 8, email: 'new@example.com', role: 'student', is_verified: true },
      },
    })
    renderRegister()

    await fillRegistration(user)
    await user.click(submitButton())
    await screen.findByRole('heading', { name: /check your email/i })

    await user.type(screen.getByPlaceholderText('Enter 6-digit code'), '123456')
    await user.click(screen.getByRole('button', { name: /verify email/i }))

    await waitFor(() => expect(screen.getByText('STUDENT_APPS')).toBeInTheDocument())
    expect(sessionStorage.getItem('post_login_redirect')).toBeNull()
  })

  it('renders desktop and mobile CareerSync AI brand headers as links to /', () => {
    renderRegister()

    const brandLinks = screen.getAllByRole('link', { name: /careersync ai/i })
    expect(brandLinks).toHaveLength(2)
    for (const link of brandLinks) {
      expect(link).toHaveAttribute('href', '/')
    }
  })

  it('redirects to student Google OAuth when Continue with Google is clicked', async () => {
    const user = userEvent.setup()
    const originalLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { origin: 'http://localhost:3000', href: 'http://localhost:3000/register' },
    })

    try {
      renderRegister()
      const googleButton = screen.getByRole('button', { name: /continue with google/i })
      expect(googleButton).toBeEnabled()

      await user.click(googleButton)
      expect(window.location.href).toBe('http://localhost:3000/api/auth/google/login?role=student')
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      })
    }
  })

  it('shows a warning notice instead of claiming a code was sent when verification_email_sent is false', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { id: 1, email: 'new@example.com', verification_email_sent: false },
    })
    renderRegister()

    await fillRegistration(user)
    await user.click(submitButton())

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/couldn't send a verification code/i)
    expect(alert).toHaveTextContent('new@example.com')
    expect(screen.queryByText(/we sent a 6-digit code/i)).not.toBeInTheDocument()
  })

  it('provides Edit email address (preserving form fields) and Back to Sign In on the verification step', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { id: 1, email: 'typo@example.com', verification_email_sent: true },
    })
    renderRegister()

    const values = await fillRegistration(user, { email: 'typo@example.com' })
    await user.click(submitButton())
    await screen.findByRole('heading', { name: /check your email/i })

    expect(screen.getByRole('link', { name: /back to sign in/i })).toHaveAttribute('href', '/login')

    await user.click(screen.getByRole('button', { name: /edit email address/i }))

    expect(await screen.findByRole('heading', { name: /create account/i })).toBeInTheDocument()
    expect(nameField()).toHaveValue(values.name)
    expect(emailField()).toHaveValue('typo@example.com')
    expect(passwordField()).toHaveValue(values.password)
    expect(phoneField()).toHaveValue(values.phone)
  })

  it('maintains sequential heading levels across registration and verification states', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: { verification_email_sent: true } })
    const { container } = renderRegister()

    const formOutline = expectSequentialHeadings(container)
    expect(formOutline.some((h) => h.level === 2 && h.text === 'Offline resume parsing')).toBe(true)
    expect(formOutline.some((h) => h.level === 2 && h.text === 'Create Account')).toBe(true)

    await fillRegistration(user)
    await user.click(submitButton())
    await screen.findByRole('heading', { level: 2, name: /check your email/i })

    expectSequentialHeadings(container)
  })
})
