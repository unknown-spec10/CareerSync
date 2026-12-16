import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../../../shared/api/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}))

import api from '../../../shared/api/api'
import ResetPasswordPage from './ResetPasswordPage'

function resetRoutes() {
  return (
    <Routes>
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/login" element={<div>LOGIN_MARKER</div>} />
      <Route path="/forgot-password" element={<div>FORGOT_MARKER</div>} />
    </Routes>
  )
}

// The email arrives from the forgot-password page as router state, so the
// page can greet the user by address and offer a resend.
function renderReset(
  initialEntry = {
    pathname: '/reset-password',
    state: { email: 'student@example.com' },
  },
) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      {resetRoutes()}
    </MemoryRouter>,
  )
}

const emailField = () => screen.getByLabelText('Email Address')
const codeField = () => screen.getByLabelText('6-Digit Reset Code')
const newPasswordField = () => screen.getByLabelText('New Password')
const confirmPasswordField = () => screen.getByLabelText('Confirm New Password')
const submitButton = () =>
  screen.getByRole('button', { name: /^reset password$/i })

async function fillReset(
  user,
  {
    code = '123456',
    password = 'newpassword1',
    confirm = password,
    email,
  } = {},
) {
  if (email !== undefined) {
    await user.clear(emailField())
    await user.type(emailField(), email)
  }
  await user.type(codeField(), code)
  await user.type(newPasswordField(), password)
  await user.type(confirmPasswordField(), confirm)
}

describe('ResetPasswordPage — code + new password contract', () => {
  beforeEach(() => {
    sessionStorage.clear()
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('renders the email, code and both password fields, greeting the user by the email from router state', () => {
    renderReset()

    expect(
      screen.getByRole('heading', { name: /reset password/i }),
    ).toBeInTheDocument()
    expect(emailField()).toHaveValue('student@example.com')
    expect(screen.getByText('student@example.com')).toBeInTheDocument()
    expect(codeField()).toHaveAttribute('maxLength', '6')
    expect(newPasswordField()).toHaveAttribute('type', 'password')
    expect(confirmPasswordField()).toHaveAttribute('type', 'password')
    expect(submitButton()).toBeEnabled()
    expect(
      screen.getByRole('link', { name: /back to login/i }),
    ).toHaveAttribute('href', '/login')
  })

  it('does not submit without an email address', async () => {
    const user = userEvent.setup()
    renderReset({ pathname: '/reset-password' })

    await fillReset(user)
    await user.click(submitButton())

    // Native required/type=email validation blocks the submit (jsdom does not
    // paint a bubble), so no request is sent with an empty address.
    expect(emailField()).toBeInvalid()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('rejects mismatched passwords client-side without calling the API', async () => {
    const user = userEvent.setup()
    renderReset()

    await fillReset(user, { confirm: 'newpassword2' })
    await user.click(submitButton())

    expect(
      await screen.findByText('Passwords do not match'),
    ).toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalled()
    // Client-side rejection leaves the entered code intact for a retry.
    expect(codeField()).toHaveValue('123456')
  })

  it('rejects an incomplete code client-side without calling the API', async () => {
    const user = userEvent.setup()
    renderReset()

    // The code input accepts only digits (non-digits are stripped on change),
    // so three digits is the reachable "not a 6-digit code" case. There is no
    // `minLength` on this input, so the native constraint does not block it
    // first and the page's own check is what runs.
    await fillReset(user, { code: '123' })
    await user.click(submitButton())

    expect(
      await screen.findByText('Please enter a valid 6-digit code'),
    ).toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalled()
    // NOTE: the separate `newPassword.length < 8` branch is unreachable in a
    // real browser — the input's native `minLength={8}` blocks the submit
    // before the handler runs — so it is not asserted here.
  })

  it('keeps alphabetic code input visible and explains the error inline', async () => {
    const user = userEvent.setup()
    renderReset()

    await fillReset(user, { code: '12ab56' })

    // L12: nothing is silently stripped; the user can see and fix the typo.
    expect(codeField()).toHaveValue('12ab56')
    expect(codeField()).toHaveAttribute('aria-invalid', 'true')
    expect(await screen.findByText(/use digits only/i)).toBeInTheDocument()
    expect(codeField()).toHaveAttribute('aria-describedby', 'code-error')

    await user.click(submitButton())
    expect(api.post).not.toHaveBeenCalled()
  })

  it('gives an inline count hint while the code is incomplete', async () => {
    const user = userEvent.setup()
    renderReset()

    await fillReset(user, { code: '123' })
    expect(
      await screen.findByText(/enter all 6 digits \(3 entered\)/i),
    ).toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('POSTs code, new_password and the known email to /api/auth/reset-password', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    renderReset()

    await fillReset(user, { code: '654321', password: 'brandnewpass' })
    await user.click(submitButton())

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    // The email binds the guess to one account and is now required.
    expect(api.post).toHaveBeenCalledWith('/api/auth/reset-password', {
      code: '654321',
      new_password: 'brandnewpass',
      email: 'student@example.com',
    })
  })

  it('sends the email typed after a refresh lost the router state', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    renderReset({ pathname: '/reset-password' })

    await fillReset(user, {
      code: '654321',
      password: 'brandnewpass',
      email: 'Student@Example.COM',
    })
    await user.click(submitButton())

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    // The address is required by the backend and normalised before sending.
    expect(api.post).toHaveBeenCalledWith('/api/auth/reset-password', {
      code: '654321',
      new_password: 'brandnewpass',
      email: 'student@example.com',
    })
  })

  it('shows the backend detail when the reset is rejected', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: {
        status: 400,
        data: { detail: 'Invalid or expired reset code' },
      },
    })
    renderReset()

    await fillReset(user)
    await user.click(submitButton())

    expect(
      await screen.findByText('Invalid or expired reset code'),
    ).toBeInTheDocument()
    // No success panel, no redirect — the form stays for another attempt.
    expect(
      screen.queryByRole('heading', { name: /password reset successful/i }),
    ).not.toBeInTheDocument()
    expect(screen.queryByText('LOGIN_MARKER')).not.toBeInTheDocument()
    expect(submitButton()).toBeEnabled()
  })

  it('shows the success panel and navigates to /login', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    renderReset()

    await fillReset(user)
    await user.click(submitButton())

    expect(
      await screen.findByRole('heading', {
        name: /password reset successful/i,
      }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/your password has been updated successfully/i),
    ).toBeInTheDocument()
    expect(screen.queryByLabelText('New Password')).not.toBeInTheDocument()

    // The page redirects itself after 2s; wait for it so the pending timer
    // cannot outlive the test.
    await waitFor(
      () => expect(screen.getByText('LOGIN_MARKER')).toBeInTheDocument(),
      { timeout: 3000 },
    )
    expect(api.post).toHaveBeenCalledTimes(1)
  })

  it('surfaces backend 429 rate-limit error message when resending a reset code', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: {
        status: 429,
        data: { detail: 'Too many requests. Try again later.' },
      },
    })
    renderReset()

    await user.click(screen.getByRole('button', { name: /resend/i }))

    expect(
      await screen.findByText('Too many requests. Try again later.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('Failed to resend code')).not.toBeInTheDocument()
    expect(api.post).toHaveBeenCalledWith('/api/auth/forgot-password', {
      email: 'student@example.com',
    })
  })
})
