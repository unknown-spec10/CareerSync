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
import VerifyCodePage from './VerifyCodePage'

function verifyRoutes() {
  return (
    <Routes>
      <Route path="/verify-code" element={<VerifyCodePage />} />
      <Route path="/login" element={<div>LOGIN_MARKER</div>} />
    </Routes>
  )
}

function renderVerify(initialEntry = '/verify-code?email=student@example.com') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      {verifyRoutes()}
    </MemoryRouter>,
  )
}

// The page renders `<label>` text without `htmlFor`/id, so the inputs have no
// accessible name. NOTE: a11y gap — another phase owns it; fields are reached
// by placeholder instead.
const emailField = () => screen.getByPlaceholderText('your-email@example.com')
const codeField = () => screen.getByPlaceholderText('Enter 6-digit code')
const verifyButton = () => screen.getByRole('button', { name: /verify code/i })
const resendButton = () => screen.getByRole('button', { name: /resend code/i })

describe('VerifyCodePage — email verification contract', () => {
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

  it('renders the email and code fields with the email prefilled from ?email=', () => {
    renderVerify('/verify-code?email=a%40b.com')

    expect(
      screen.getByRole('heading', { name: /verify your email/i }),
    ).toBeInTheDocument()
    expect(emailField()).toHaveValue('a@b.com')
    expect(codeField()).toHaveValue('')
    expect(verifyButton()).toBeEnabled()
    expect(resendButton()).toBeEnabled()
    expect(
      screen.getByRole('link', { name: /back to login/i }),
    ).toHaveAttribute('href', '/login')
  })

  it('POSTs { email, code } to /api/auth/verify-code and shows the backend confirmation message', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { message: 'Your email is now verified.' },
    })
    renderVerify()

    await user.type(codeField(), '123456')
    await user.click(verifyButton())

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    expect(api.post).toHaveBeenCalledWith('/api/auth/verify-code', {
      email: 'student@example.com',
      code: '123456',
    })
    // The success banner prefers the backend's own message over the default.
    expect(
      await screen.findByText('Your email is now verified.'),
    ).toBeInTheDocument()

    // Drain the 1.5s redirect timer so it cannot fire after teardown.
    await waitFor(
      () => expect(screen.getByText('LOGIN_MARKER')).toBeInTheDocument(),
      { timeout: 3000 },
    )
  })

  it('navigates to /login after a successful verification', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    renderVerify()

    await user.type(codeField(), '654321')
    await user.click(verifyButton())

    // No backend message supplied, so the page's default confirmation shows.
    expect(
      await screen.findByText('Email verified successfully!'),
    ).toBeInTheDocument()

    await waitFor(
      () => expect(screen.getByText('LOGIN_MARKER')).toBeInTheDocument(),
      { timeout: 3000 },
    )
  })

  it('POSTs the email to /api/auth/resend-verification when resend is clicked', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { message: 'New verification code sent!' },
    })
    renderVerify()

    await user.click(resendButton())

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    expect(api.post).toHaveBeenCalledWith('/api/auth/resend-verification', {
      email: 'student@example.com',
    })
    expect(
      await screen.findByText('New verification code sent!'),
    ).toBeInTheDocument()
    // Resend must not submit the code form.
    expect(api.post).not.toHaveBeenCalledWith(
      '/api/auth/verify-code',
      expect.anything(),
    )
    // ...and it must not redirect before the user has verified anything.
    expect(screen.queryByText('LOGIN_MARKER')).not.toBeInTheDocument()
  })

  it('shows the backend error detail and stays on the page when verification fails', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: {
        status: 400,
        data: { detail: 'Invalid or expired verification code' },
      },
    })
    renderVerify()

    await user.type(codeField(), '000000')
    await user.click(verifyButton())

    expect(
      await screen.findByText('Invalid or expired verification code'),
    ).toBeInTheDocument()
    expect(screen.queryByText('LOGIN_MARKER')).not.toBeInTheDocument()
    expect(verifyButton()).toBeEnabled()
    expect(emailField()).toHaveValue('student@example.com')
  })

  it('disables resend until an email address is present', async () => {
    const user = userEvent.setup()
    renderVerify('/verify-code')

    expect(emailField()).toHaveValue('')
    expect(resendButton()).toBeDisabled()

    await user.type(emailField(), 'late@example.com')
    expect(resendButton()).toBeEnabled()
  })
})
