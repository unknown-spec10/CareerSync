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
  initialEntry = { pathname: '/reset-password', state: { email: 'student@example.com' } }
) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      {resetRoutes()}
    </MemoryRouter>
  )
}

const codeField = () => screen.getByLabelText('6-Digit Reset Code')
const newPasswordField = () => screen.getByLabelText('New Password')
const confirmPasswordField = () => screen.getByLabelText('Confirm New Password')
const submitButton = () => screen.getByRole('button', { name: /^reset password$/i })

async function fillReset(user, { code = '123456', password = 'newpassword1', confirm = password } = {}) {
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

  it('renders the code and both password fields, greeting the user by the email from router state', () => {
    renderReset()

    expect(screen.getByRole('heading', { name: /reset password/i })).toBeInTheDocument()
    expect(screen.getByText('student@example.com')).toBeInTheDocument()
    expect(codeField()).toHaveAttribute('maxLength', '6')
    expect(newPasswordField()).toHaveAttribute('type', 'password')
    expect(confirmPasswordField()).toHaveAttribute('type', 'password')
    expect(submitButton()).toBeEnabled()
    expect(screen.getByRole('link', { name: /back to login/i })).toHaveAttribute('href', '/login')
  })

  it('rejects mismatched passwords client-side without calling the API', async () => {
    const user = userEvent.setup()
    renderReset()

    await fillReset(user, { confirm: 'newpassword2' })
    await user.click(submitButton())

    expect(await screen.findByText('Passwords do not match')).toBeInTheDocument()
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

    expect(await screen.findByText('Please enter a valid 6-digit code')).toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalled()
    // NOTE: the separate `newPassword.length < 8` branch is unreachable in a
    // real browser — the input's native `minLength={8}` blocks the submit
    // before the handler runs — so it is not asserted here.
  })

  it('POSTs code, new_password and the known email to /api/auth/reset-password', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    renderReset()

    await fillReset(user, { code: '654321', password: 'brandnewpass' })
    await user.click(submitButton())

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    // The email binds the guess to one account (the backend accepts it when
    // present), so it is sent whenever the router state carries it.
    expect(api.post).toHaveBeenCalledWith('/api/auth/reset-password', {
      code: '654321',
      new_password: 'brandnewpass',
      email: 'student@example.com',
    })
  })

  it('omits the email when a refresh lost the router state', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    renderReset({ pathname: '/reset-password' })

    await fillReset(user, { code: '654321', password: 'brandnewpass' })
    await user.click(submitButton())

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    expect(api.post).toHaveBeenCalledWith('/api/auth/reset-password', {
      code: '654321',
      new_password: 'brandnewpass',
    })
  })

  it('shows the backend detail when the reset is rejected', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'Invalid or expired reset code' } },
    })
    renderReset()

    await fillReset(user)
    await user.click(submitButton())

    expect(await screen.findByText('Invalid or expired reset code')).toBeInTheDocument()
    // No success panel, no redirect — the form stays for another attempt.
    expect(screen.queryByRole('heading', { name: /password reset successful/i })).not.toBeInTheDocument()
    expect(screen.queryByText('LOGIN_MARKER')).not.toBeInTheDocument()
    expect(submitButton()).toBeEnabled()
  })

  it('shows the success panel and navigates to /login', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    renderReset()

    await fillReset(user)
    await user.click(submitButton())

    expect(await screen.findByRole('heading', { name: /password reset successful/i })).toBeInTheDocument()
    expect(screen.getByText(/your password has been updated successfully/i)).toBeInTheDocument()
    expect(screen.queryByLabelText('New Password')).not.toBeInTheDocument()

    // The page redirects itself after 2s; wait for it so the pending timer
    // cannot outlive the test.
    await waitFor(
      () => expect(screen.getByText('LOGIN_MARKER')).toBeInTheDocument(),
      { timeout: 3000 }
    )
    expect(api.post).toHaveBeenCalledTimes(1)
  })
})
