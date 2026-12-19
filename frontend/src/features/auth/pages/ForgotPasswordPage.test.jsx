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
import { expectSequentialHeadings } from '../../../test/headingOrder'
import ForgotPasswordPage from './ForgotPasswordPage'

function forgotRoutes() {
  return (
    <Routes>
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<div>RESET_MARKER</div>} />
      <Route path="/login" element={<div>LOGIN_MARKER</div>} />
    </Routes>
  )
}

function renderForgot(initialEntry = '/forgot-password') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      {forgotRoutes()}
    </MemoryRouter>
  )
}

const emailField = () => screen.getByLabelText('Email Address')
const submitButton = () => screen.getByRole('button', { name: /send reset code/i })

describe('ForgotPasswordPage — reset-code request contract', () => {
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

  it('renders the labelled email field, submit button and back-to-login link', () => {
    renderForgot()

    expect(screen.getByRole('heading', { name: /forgot password/i })).toBeInTheDocument()
    // This page really does associate its label (`htmlFor="email"`), unlike
    // the other auth forms.
    expect(emailField()).toHaveAttribute('type', 'email')
    expect(emailField()).toBeRequired()
    expect(submitButton()).toBeEnabled()
    expect(screen.getByRole('link', { name: /back to login/i })).toHaveAttribute('href', '/login')
  })

  it('POSTs the sanitized email to /api/auth/forgot-password', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    renderForgot()

    // sanitizeEmail() trims and lowercases before the request is sent.
    await user.type(emailField(), 'Student@Example.COM')
    await user.click(submitButton())

    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1))
    expect(api.post).toHaveBeenCalledWith('/api/auth/forgot-password', {
      email: 'student@example.com',
    })
  })

  it('replaces the form with a check-your-email state and redirects to /reset-password', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    const { container } = renderForgot()
    expectSequentialHeadings(container)

    await user.type(emailField(), 'student@example.com')
    await user.click(submitButton())

    expect(
      await screen.findByRole('heading', { level: 2, name: /check your email/i })
    ).toBeInTheDocument()
    expectSequentialHeadings(container)
    expect(screen.getByText(/we've sent a 6-digit reset code/i)).toBeInTheDocument()
    expect(screen.getByText('student@example.com')).toBeInTheDocument()
    expect(screen.getByText(/redirecting to password reset page/i)).toBeInTheDocument()
    expect(screen.queryByLabelText('Email Address')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /send reset code/i })).not.toBeInTheDocument()

    // The page redirects itself after 2s; wait for it so the pending timer
    // cannot outlive the test.
    await waitFor(
      () => expect(screen.getByText('RESET_MARKER')).toBeInTheDocument(),
      { timeout: 3000 }
    )
    expect(screen.queryByText('LOGIN_MARKER')).not.toBeInTheDocument()
  })

  it('surfaces the backend detail when the reset-code request fails', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'No account found with that email' } },
    })
    renderForgot()

    await user.type(emailField(), 'nobody@example.com')
    await user.click(submitButton())

    expect(await screen.findByText('No account found with that email')).toBeInTheDocument()
    // Failure must not advance to the success state — the form stays usable.
    expect(screen.queryByRole('heading', { name: /check your email/i })).not.toBeInTheDocument()
    expect(screen.queryByText('RESET_MARKER')).not.toBeInTheDocument()
    expect(emailField()).toHaveValue('nobody@example.com')
    expect(submitButton()).toBeEnabled()
  })

  it('disables the submit button and marks it busy while the request is pending', async () => {
    const user = userEvent.setup()
    let rejectRequest
    api.post.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectRequest = reject }))
    renderForgot()

    await user.type(emailField(), 'student@example.com')
    await user.click(submitButton())

    await waitFor(() => expect(submitButton()).toBeDisabled())
    expect(submitButton()).toHaveAttribute('aria-busy', 'true')

    rejectRequest({ response: { status: 500, data: { detail: 'Mail service unavailable' } } })

    await waitFor(() => expect(submitButton()).toBeEnabled())
    expect(submitButton()).toHaveAttribute('aria-busy', 'false')
    expect(await screen.findByText('Mail service unavailable')).toBeInTheDocument()
  })
})
