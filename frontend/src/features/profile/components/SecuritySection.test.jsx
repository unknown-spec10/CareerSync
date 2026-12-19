import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'

const mocks = vi.hoisted(() => ({ logout: vi.fn() }))

// The section must not implement its own sign-out: deactivation has to go
// through the shared logout path, which is what clears the in-memory JWT and
// both server-state caches as well as the session mirror.
vi.mock('../../../shared/utils/logout', () => ({
  default: mocks.logout,
  logout: mocks.logout,
}))

vi.mock('../../../shared/api/api', () => ({
  default: { patch: vi.fn(), get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}))

import api from '../../../shared/api/api'
import SecuritySection from './SecuritySection'

const toast = { success: vi.fn(), error: vi.fn(), warning: vi.fn() }

// The sign-in screen renders the reason a password change, email change, or
// account deletion sent the user there.
function LoginRoute() {
  const location = useLocation()
  return (
    <div>
      LOGIN_ROUTE
      {location.state?.message && <p>{location.state.message}</p>}
      {location.state?.warning && <p data-testid="login-warning">{location.state.warning}</p>}
      {location.state?.email && <p data-testid="login-email">{location.state.email}</p>}
      {location.state?.deletionScheduledFor && (
        <p data-testid="login-deletion-date">{location.state.deletionScheduledFor}</p>
      )}
      {location.state?.supportSubject && (
        <p data-testid="login-support-subject">{location.state.supportSubject}</p>
      )}
    </div>
  )
}

function renderSection(props = {}, initialEntry = '/student/profile') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route
          path="/student/profile"
          element={<SecuritySection accountActive toast={toast} {...props} />}
        />
        <Route path="/login" element={<LoginRoute />} />
      </Routes>
    </MemoryRouter>
  )
}

describe('SecuritySection — deactivate goes through the logout path', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('signs the session out with logout() and routes to /login', async () => {
    const user = userEvent.setup()
    api.patch.mockResolvedValueOnce({ data: { is_active: false } })

    renderSection()

    await user.click(screen.getByRole('button', { name: /^deactivate account$/i }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: /^deactivate account$/i }))

    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
    expect(api.patch).toHaveBeenCalledWith('/api/auth/deactivate')
    await waitFor(() => expect(screen.getByText('LOGIN_ROUTE')).toBeInTheDocument())
    // One notice: the success toast, not a failure.
    expect(toast.success).toHaveBeenCalledWith('Account deactivated successfully')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('keeps the session and shows deactivation failure inline inside the dialog without calling toast.error', async () => {
    const user = userEvent.setup()
    let resolveRetry
    const retryPromise = new Promise((resolve) => {
      resolveRetry = resolve
    })
    api.patch
      .mockRejectedValueOnce({
        response: { status: 400, data: { detail: 'Cannot deactivate' } },
      })
      .mockImplementationOnce(() => retryPromise)

    renderSection()

    await user.click(screen.getByRole('button', { name: /^deactivate account$/i }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: /^deactivate account$/i }))

    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Cannot deactivate')
    expect(toast.error).not.toHaveBeenCalled()
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(screen.queryByText('LOGIN_ROUTE')).not.toBeInTheDocument()
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.error).not.toHaveBeenCalled()

    // Retrying clears the inline alert while the request is in flight.
    await user.click(within(dialog).getByRole('button', { name: /^deactivate account$/i }))
    await waitFor(() => expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument())

    resolveRetry({ data: { is_active: false } })
    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
  })

  it('clears the deactivation error alert when the dialog is closed and reopened', async () => {
    const user = userEvent.setup()
    api.patch.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Service unavailable' } },
    })

    renderSection()

    await user.click(screen.getByRole('button', { name: /^deactivate account$/i }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: /^deactivate account$/i }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Service unavailable')
    expect(toast.error).not.toHaveBeenCalled()

    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: /^deactivate account$/i }))
    const reopenedDialog = await screen.findByRole('dialog')
    expect(within(reopenedDialog).queryByRole('alert')).not.toBeInTheDocument()
  })

  async function submitPasswordChange({ current = 'old-password', next = 'newpassword1' } = {}) {
    const user = userEvent.setup()
    await user.type(screen.getByLabelText(/^current password$/i), current)
    await user.type(screen.getByLabelText(/^new password$/i), next)
    await user.type(screen.getByLabelText(/^confirm new password$/i), next)
    await user.click(screen.getByRole('button', { name: /^update password$/i }))
  }

  it('shows a wrong current password inline, once, without ending the session', async () => {
    api.patch.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'Current password is incorrect' } },
    })

    renderSection()
    await submitPasswordChange({ current: 'wrong-password' })

    // Inline is the single channel: no toast with the same text and no logout.
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Current password is incorrect')
    expect(screen.getAllByText('Current password is incorrect')).toHaveLength(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(screen.queryByText('LOGIN_ROUTE')).not.toBeInTheDocument()
    // A wrong password is a handled 4xx: warn, never an incident-level error.
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.error).not.toHaveBeenCalled()
  })

  it('logs a server failure as an error while keeping the inline password error', async () => {
    api.patch.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Password service unavailable' } },
    })

    renderSection()
    await submitPasswordChange()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Password service unavailable')
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(console.warn).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('ends the session and routes to /login with a reason after a password change', async () => {
    api.patch.mockResolvedValueOnce({ data: { status: 'success' } })

    renderSection()
    await submitPasswordChange()

    // A successful change revokes the JWT server-side: the client must not keep
    // it alive for one more request and then bounce with no explanation.
    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
    expect(
      await screen.findByText('Password changed. Please sign in again.')
    ).toBeInTheDocument()
    expect(screen.getByText('LOGIN_ROUTE')).toBeInTheDocument()
    expect(api.patch).toHaveBeenCalledWith('/api/auth/change-password', {
      current_password: 'old-password',
      new_password: 'newpassword1',
    })
    // No misleading "you are still signed in and changed your password" toast.
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.queryByText('Password changed successfully')).not.toBeInTheDocument()
  })

  it('renders a clickable support@careersync.com link inside the deactivation dialog', async () => {
    const user = userEvent.setup()
    renderSection()

    await user.click(screen.getByRole('button', { name: /^deactivate account$/i }))
    const dialog = await screen.findByRole('dialog')
    const supportLink = within(dialog).getByRole('link', { name: /support@careersync\.com/i })
    expect(supportLink.getAttribute('href')).toMatch(/^mailto:support@careersync\.com\?/)
  })
})

describe('SecuritySection — password visibility toggles', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('names every toggle and exposes its pressed state', async () => {
    const user = userEvent.setup()
    renderSection()

    for (const label of ['current password', 'new password', 'confirmation password']) {
      const show = screen.getByRole('button', { name: `Show ${label}` })
      expect(show).toHaveAttribute('aria-pressed', 'false')
      await user.click(show)
      const hide = screen.getByRole('button', { name: `Hide ${label}` })
      expect(hide).toHaveAttribute('aria-pressed', 'true')
    }
  })
})

describe('SecuritySection — OAuth Set Password & Google account linking', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders Set Password mode without Current Password and disables Unlink Google when hasPassword is false', async () => {
    const user = userEvent.setup()
    api.patch.mockResolvedValueOnce({ data: { status: 'success' } })

    renderSection({
      hasPassword: false,
      loginMethod: 'google',
      googleLinked: true,
      userEmail: 'jane.smith@gmail.com',
    })

    expect(screen.getByText('jane.smith@gmail.com · Connected')).toBeInTheDocument()
    const unlinkButton = screen.getByRole('button', { name: /^unlink google$/i })
    expect(unlinkButton).toBeDisabled()
    expect(screen.getByText(/set a password first to unlink google/i)).toBeInTheDocument()
    expect(screen.getByText(/not set — create a password to sign in with email/i)).toBeInTheDocument()
    expect(screen.queryByLabelText(/^current password$/i)).not.toBeInTheDocument()

    await user.type(screen.getByLabelText(/^new password$/i), 'newpassword1')
    await user.type(screen.getByLabelText(/^confirm new password$/i), 'newpassword1')
    await user.click(screen.getByRole('button', { name: /^set password$/i }))

    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
    expect(api.patch).toHaveBeenCalledWith('/api/auth/change-password', {
      new_password: 'newpassword1',
    })
    expect(await screen.findByText('Password set. Please sign in again.')).toBeInTheDocument()
  })

  it('starts Google linking when Link Google is clicked and redirects to auth_url', async () => {
    const user = userEvent.setup()
    const originalLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        origin: 'http://localhost:3000',
        pathname: '/student/profile',
        href: 'http://localhost:3000/student/profile',
      },
    })
    api.post.mockResolvedValueOnce({
      data: { auth_url: 'https://accounts.google.com/o/oauth2/v2/auth?state=link%3A1' },
    })

    try {
      renderSection({ hasPassword: true, googleLinked: false })
      await user.click(screen.getByRole('button', { name: /^link google$/i }))

      await waitFor(() =>
        expect(api.post).toHaveBeenCalledWith(
          '/api/auth/google/link/start',
          {},
          { withCredentials: true }
        )
      )
      expect(window.location.href).toBe(
        'https://accounts.google.com/o/oauth2/v2/auth?state=link%3A1'
      )
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      })
    }
  })

  it('unlinks Google when a password is set and refreshes profile', async () => {
    const user = userEvent.setup()
    const refreshProfile = vi.fn().mockResolvedValue(undefined)
    api.delete.mockResolvedValueOnce({ data: { status: 'success', google_linked: false } })

    renderSection({
      hasPassword: true,
      googleLinked: true,
      userEmail: 'jane.smith@gmail.com',
      refreshProfile,
    })

    const unlinkButton = screen.getByRole('button', { name: /^unlink google$/i })
    expect(unlinkButton).toBeEnabled()
    await user.click(unlinkButton)

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/api/auth/google/link'))
    expect(toast.success).toHaveBeenCalledWith('Google account unlinked')
    expect(refreshProfile).toHaveBeenCalledTimes(1)
  })

  it('surfaces Google link callback success and inline errors from query params', async () => {
    const refreshProfile = vi.fn().mockResolvedValue(undefined)
    const { unmount } = renderSection(
      { hasPassword: true, googleLinked: true, refreshProfile },
      '/student/profile?google_linked=1#security'
    )

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Google account linked successfully')
    )
    expect(refreshProfile).toHaveBeenCalledTimes(1)
    unmount()

    vi.clearAllMocks()
    renderSection(
      { hasPassword: true, googleLinked: false },
      '/student/profile?google_link_error=This%20Google%20account%20is%20already%20linked#security'
    )

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('This Google account is already linked')
    expect(toast.error).not.toHaveBeenCalled()
  })
})

describe('SecuritySection — data export and permanent account deletion', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('downloads the personal data ZIP archive when clicking Download My Data', async () => {
    const user = userEvent.setup()
    const createObjectURL = vi.fn(() => 'blob:mock-export')
    const revokeObjectURL = vi.fn()
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    api.get.mockResolvedValueOnce({
      data: new Blob(['zip-bytes'], { type: 'application/zip' }),
      headers: { 'content-disposition': 'attachment; filename="careersync-data-export-1.zip"' },
    })

    try {
      renderSection()
      await user.click(screen.getByRole('button', { name: /download my data/i }))

      await waitFor(() =>
        expect(api.get).toHaveBeenCalledWith('/api/auth/export', {
          responseType: 'blob',
          cacheFor: 0,
        })
      )
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-export'))
      expect(toast.success).toHaveBeenCalledWith('Your data export download has started')
      expect(toast.error).not.toHaveBeenCalled()
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
  })

  it('shows a toast error when data export fails', async () => {
    const user = userEvent.setup()
    api.get.mockRejectedValueOnce({
      response: { status: 429, data: { detail: 'Too many requests' } },
    })

    renderSection()
    await user.click(screen.getByRole('button', { name: /download my data/i }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Too many requests'))
  })

  it('decodes a 429 JSON Blob error payload into the export toast', async () => {
    const user = userEvent.setup()
    const blob = new Blob(
      [JSON.stringify({ detail: 'Export rate limit exceeded. Maximum 5 exports per hour.' })],
      { type: 'application/json' }
    )
    api.get.mockRejectedValueOnce({
      response: { status: 429, data: blob },
    })

    renderSection()
    await user.click(screen.getByRole('button', { name: /download my data/i }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Export rate limit exceeded. Maximum 5 exports per hour.'
      )
    )
  })

  it('verifies password, schedules deletion, logs out, and navigates to /login', async () => {
    const user = userEvent.setup()
    api.delete.mockResolvedValueOnce({ data: { status: 'success' } })

    renderSection({ hasPassword: true, userEmail: 'student@example.com' })

    await user.click(screen.getByRole('button', { name: /^delete account$/i }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/^current password$/i), 'MyPassword123!')
    await user.click(within(dialog).getByRole('button', { name: /schedule account deletion/i }))

    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
    expect(api.delete).toHaveBeenCalledWith('/api/auth/account', {
      data: { password: 'MyPassword123!' },
    })
    expect(
      await screen.findByText('Your account is scheduled for deletion. Check your email for a link to cancel.')
    ).toBeInTheDocument()
    expect(screen.getByText('LOGIN_ROUTE')).toBeInTheDocument()
  })

  it('passes warning recovery state and scheduled date to /login when cancellation_email_sent is false', async () => {
    const user = userEvent.setup()
    api.delete.mockResolvedValueOnce({
      data: {
        status: 'success',
        message: 'Your account has been deactivated and is scheduled for permanent deletion on 2026-12-26. Check your email for a link to cancel.',
        deletion_scheduled_for: '2026-12-26T08:00:00+00:00',
        cancellation_email_sent: false,
      },
    })

    renderSection({ hasPassword: true, userEmail: 'student@example.com' })

    await user.click(screen.getByRole('button', { name: /^delete account$/i }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/^current password$/i), 'MyPassword123!')
    await user.click(within(dialog).getByRole('button', { name: /schedule account deletion/i }))

    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('LOGIN_ROUTE')).toBeInTheDocument()
    expect(screen.getByTestId('login-warning')).toHaveTextContent(
      /could not send the cancellation email/i
    )
    expect(screen.getByTestId('login-deletion-date')).toHaveTextContent(
      '2026-12-26T08:00:00+00:00'
    )
    expect(screen.getByTestId('login-support-subject')).toHaveTextContent(
      'Cancel scheduled account deletion'
    )
  })

  it('renders inline error inside delete dialog on wrong password without calling toast.error', async () => {
    const user = userEvent.setup()
    api.delete.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'Current password is incorrect' } },
    })

    renderSection({ hasPassword: true })

    await user.click(screen.getByRole('button', { name: /^delete account$/i }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/^current password$/i), 'wrong')
    await user.click(within(dialog).getByRole('button', { name: /schedule account deletion/i }))

    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Current password is incorrect')
    expect(toast.error).not.toHaveBeenCalled()
    expect(mocks.logout).not.toHaveBeenCalled()
  })

  it('prompts OAuth users for email and DELETE phrase before scheduling deletion', async () => {
    const user = userEvent.setup()
    api.delete.mockResolvedValueOnce({ data: { status: 'success' } })

    renderSection({ hasPassword: false, userEmail: 'oauth@example.com' })

    await user.click(screen.getByRole('button', { name: /^delete account$/i }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/confirm your email address/i), 'oauth@example.com')
    await user.type(within(dialog).getByLabelText(/type delete to confirm/i), 'DELETE')
    await user.click(within(dialog).getByRole('button', { name: /schedule account deletion/i }))

    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
    expect(api.delete).toHaveBeenCalledWith('/api/auth/account', {
      data: {
        confirm_email: 'oauth@example.com',
        confirmation_phrase: 'DELETE',
      },
    })
    expect(screen.getByText('LOGIN_ROUTE')).toBeInTheDocument()
  })

  it('marks password field invalid with aria-describedby and focuses it when submitting empty password deletion', async () => {
    const user = userEvent.setup()
    renderSection({ hasPassword: true, userEmail: 'student@example.com' })

    await user.click(screen.getByRole('button', { name: /^delete account$/i }))
    const dialog = await screen.findByRole('dialog')
    const passwordInput = within(dialog).getByLabelText(/^current password$/i)
    expect(passwordInput).toHaveAttribute('aria-required', 'true')

    await user.click(within(dialog).getByRole('button', { name: /schedule account deletion/i }))

    expect(api.delete).not.toHaveBeenCalled()
    expect(passwordInput).toHaveAttribute('aria-invalid', 'true')
    expect(passwordInput).toHaveAttribute('aria-describedby', 'delete-account-password-error')
    expect(passwordInput).toHaveFocus()
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'Please enter your current password to confirm'
    )

    // Editing clears the field error.
    await user.type(passwordInput, 's')
    expect(passwordInput).toHaveAttribute('aria-invalid', 'false')
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('links email and phrase validation errors with aria-invalid, aria-describedby, and focuses first invalid field for OAuth users', async () => {
    const user = userEvent.setup()
    renderSection({ hasPassword: false, userEmail: 'oauth@example.com' })

    await user.click(screen.getByRole('button', { name: /^delete account$/i }))
    const dialog = await screen.findByRole('dialog')
    const emailInput = within(dialog).getByLabelText(/confirm your email address/i)
    const phraseInput = within(dialog).getByLabelText(/type delete to confirm/i)
    expect(emailInput).toHaveAttribute('aria-required', 'true')
    expect(phraseInput).toHaveAttribute('aria-required', 'true')

    // Submit with both invalid -> focuses email first.
    await user.click(within(dialog).getByRole('button', { name: /schedule account deletion/i }))

    expect(api.delete).not.toHaveBeenCalled()
    expect(emailInput).toHaveAttribute('aria-invalid', 'true')
    expect(emailInput).toHaveAttribute('aria-describedby', 'delete-account-email-error')
    expect(phraseInput).toHaveAttribute('aria-invalid', 'true')
    expect(phraseInput).toHaveAttribute('aria-describedby', 'delete-account-phrase-error')
    expect(emailInput).toHaveFocus()

    // Fix email and submit with invalid phrase -> focuses phrase.
    await user.type(emailInput, 'oauth@example.com')
    expect(emailInput).toHaveAttribute('aria-invalid', 'false')
    await user.click(within(dialog).getByRole('button', { name: /schedule account deletion/i }))

    expect(phraseInput).toHaveAttribute('aria-invalid', 'true')
    expect(phraseInput).toHaveAttribute('aria-describedby', 'delete-account-phrase-error')
    expect(phraseInput).toHaveFocus()
  })
})

describe('SecuritySection — verified primary email change', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('requests, confirms, logs out, and redirects to /login for a password account', async () => {
    const user = userEvent.setup()
    const onRefreshProfile = vi.fn()
    api.post
      .mockResolvedValueOnce({
        data: {
          status: 'success',
          message: 'If the email address is eligible, a verification code has been sent.',
          pending_email: 'priya.sharma@gmail.com',
          expires_in_minutes: 15,
        },
      })
      .mockResolvedValueOnce({
        data: {
          status: 'success',
          message: 'Email address updated. Please sign in again with your new email.',
          email: 'priya.sharma@gmail.com',
        },
      })

    renderSection({
      userEmail: 'priya.sharma@university.edu',
      hasPassword: true,
      onRefreshProfile,
    })

    expect(screen.getByText('priya.sharma@university.edu')).toBeInTheDocument()
    expect(screen.getByText('Verified')).toBeInTheDocument()

    await user.type(screen.getByLabelText(/new email address/i), 'priya.sharma@gmail.com')
    await user.type(screen.getByLabelText(/^account password$/i), 'CurrentPass123!')
    await user.click(screen.getByRole('button', { name: /send verification code/i }))

    expect(await screen.findByText('priya.sharma@gmail.com')).toBeInTheDocument()
    expect(api.post).toHaveBeenCalledWith('/api/auth/email-change/request', {
      new_email: 'priya.sharma@gmail.com',
      current_password: 'CurrentPass123!',
    })
    expect(onRefreshProfile).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith(
      'If the email address is eligible, a verification code has been sent.'
    )

    await user.type(screen.getByLabelText(/verification code/i), '654321')
    await user.click(screen.getByRole('button', { name: /confirm email change/i }))

    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
    expect(api.post).toHaveBeenCalledWith('/api/auth/email-change/confirm', {
      code: '654321',
    })
    expect(
      await screen.findByText('Email address updated. Please sign in again with your new email.')
    ).toBeInTheDocument()
    expect(screen.getByText('LOGIN_ROUTE')).toBeInTheDocument()
  })

  it('disables email change for OAuth-only accounts and explains why', () => {
    renderSection({
      userEmail: 'oauth@university.edu',
      hasPassword: false,
    })

    expect(screen.getByText('oauth@university.edu')).toBeInTheDocument()
    expect(screen.getByText(/email changes are not available for accounts that sign in with google/i)).toBeInTheDocument()
    expect(screen.queryByLabelText(/new email address/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /send verification code/i })).not.toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('renders pending verification state on mount/reload and supports resend and cancel', async () => {
    const user = userEvent.setup()
    const onRefreshProfile = vi.fn()
    api.post.mockResolvedValueOnce({
      data: {
        status: 'success',
        message: 'If the email address is eligible, a verification code has been sent.',
      },
    })
    api.delete.mockResolvedValueOnce({ data: { status: 'success' } })

    renderSection({
      userEmail: 'priya.sharma@university.edu',
      pendingEmail: 'priya.sharma@gmail.com',
      hasPassword: true,
      onRefreshProfile,
    })

    expect(screen.getByText(/is eligible, a verification code has been sent/i)).toBeInTheDocument()
    expect(screen.getByText('priya.sharma@gmail.com')).toBeInTheDocument()
    expect(screen.getByLabelText(/verification code/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /resend code/i }))
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/auth/email-change/resend'))
    expect(toast.success).toHaveBeenCalledWith(
      'If the email address is eligible, a verification code has been sent.'
    )

    await user.click(screen.getByRole('button', { name: /cancel request/i }))
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/api/auth/email-change'))
    expect(
      screen.queryByText(/is eligible, a verification code has been sent/i)
    ).not.toBeInTheDocument()
    expect(screen.getByLabelText(/new email address/i)).toBeInTheDocument()
    expect(onRefreshProfile).toHaveBeenCalledTimes(1)
  })

  it('shows invalid verification code errors inline without calling toast.error or logging out', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'Invalid or expired verification code' } },
    })

    renderSection({
      userEmail: 'priya.sharma@university.edu',
      pendingEmail: 'priya.sharma@gmail.com',
      hasPassword: true,
    })

    await user.type(screen.getByLabelText(/verification code/i), '000000')
    await user.click(screen.getByRole('button', { name: /confirm email change/i }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Invalid or expired verification code')
    expect(toast.error).not.toHaveBeenCalled()
    expect(mocks.logout).not.toHaveBeenCalled()
  })

  it('shows Set Password mode for Google OAuth accounts and encodes Change primary email in the support link', () => {
    renderSection({
      userEmail: 'alex.rivera@gmail.com',
      hasPassword: false,
      googleLinked: true,
    })

    // OAuth-only accounts get Set Password mode (no Current Password or Update Password)
    expect(screen.queryByLabelText(/^current password$/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /update password/i })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /set password/i })).toBeInTheDocument()
    expect(screen.getByLabelText(/^new password$/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/^confirm new password$/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^set password$/i })).toBeInTheDocument()
    expect(api.patch).not.toHaveBeenCalled()

    // Support mailto link encodes subject=Change%20primary%20email
    const supportLink = screen.getByRole('link', { name: /support@careersync\.com/i })
    expect(supportLink.getAttribute('href')).toContain(
      'mailto:support@careersync.com?subject=Change%20primary%20email&body='
    )
  })

  it('passes the newly confirmed email to /login and clears stale remembered_email from localStorage', async () => {
    const user = userEvent.setup()
    localStorage.setItem('remembered_email', 'old@university.edu')
    api.post.mockResolvedValueOnce({
      data: {
        status: 'success',
        message: 'Email address updated. Please sign in again with your new email.',
        email: 'new@university.edu',
      },
    })

    renderSection({
      userEmail: 'old@university.edu',
      pendingEmail: 'new@university.edu',
      hasPassword: true,
    })

    await user.type(screen.getByLabelText(/verification code/i), '654321')
    await user.click(screen.getByRole('button', { name: /confirm email change/i }))

    await waitFor(() => expect(mocks.logout).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('LOGIN_ROUTE')).toBeInTheDocument()
    expect(screen.getByTestId('login-email')).toHaveTextContent('new@university.edu')
    expect(localStorage.getItem('remembered_email')).toBeNull()
  })

  it('links request email change validation errors with aria-required, aria-invalid, aria-describedby, focuses first invalid field, and clears errors on edit', async () => {
    const user = userEvent.setup()
    renderSection({
      userEmail: 'priya.sharma@university.edu',
      hasPassword: true,
    })

    const newEmailInput = screen.getByLabelText(/new email address/i)
    const passwordInput = screen.getByLabelText(/^account password$/i)
    expect(newEmailInput).toHaveAttribute('aria-required', 'true')
    expect(passwordInput).toHaveAttribute('aria-required', 'true')
    expect(newEmailInput).not.toHaveFocus()

    // Submit with both invalid -> focuses new email first in DOM order.
    await user.click(screen.getByRole('button', { name: /send verification code/i }))

    expect(api.post).not.toHaveBeenCalled()
    expect(newEmailInput).toHaveAttribute('aria-invalid', 'true')
    expect(newEmailInput).toHaveAttribute('aria-describedby', 'new-email-address-error')
    expect(passwordInput).toHaveAttribute('aria-invalid', 'true')
    expect(passwordInput).toHaveAttribute('aria-describedby', 'email-change-account-password-error')
    expect(newEmailInput).toHaveFocus()
    expect(newEmailInput).toHaveAccessibleDescription('Please enter a valid new email address')
    expect(passwordInput).toHaveAccessibleDescription(
      'Please enter your current password to confirm'
    )
    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    expect(alerts[0]).toHaveAttribute('id', 'new-email-address-error')
    expect(alerts[0]).toHaveTextContent('Please enter a valid new email address')
    expect(alerts[1]).toHaveAttribute('id', 'email-change-account-password-error')
    expect(alerts[1]).toHaveTextContent('Please enter your current password to confirm')

    // Editing email clears its error; submitting with empty password focuses password.
    await user.type(newEmailInput, 'priya.sharma@gmail.com')
    expect(newEmailInput).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByText('Please enter a valid new email address')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /send verification code/i }))
    expect(api.post).not.toHaveBeenCalled()
    expect(passwordInput).toHaveAttribute('aria-invalid', 'true')
    expect(passwordInput).toHaveAttribute('aria-describedby', 'email-change-account-password-error')
    expect(passwordInput).toHaveFocus()

    // Editing password clears its error.
    await user.type(passwordInput, 'CurrentPass123!')
    expect(passwordInput).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('marks verification code invalid with aria-required, aria-describedby, focuses it, and clears error on edit', async () => {
    const user = userEvent.setup()
    renderSection({
      userEmail: 'priya.sharma@university.edu',
      pendingEmail: 'priya.sharma@gmail.com',
      hasPassword: true,
    })

    const codeInput = screen.getByLabelText(/verification code/i)
    expect(codeInput).toHaveAttribute('aria-required', 'true')
    // Must not steal focus on initial mount with a pre-existing pendingEmail.
    expect(codeInput).not.toHaveFocus()

    await user.click(screen.getByRole('button', { name: /confirm email change/i }))

    expect(api.post).not.toHaveBeenCalled()
    expect(codeInput).toHaveAttribute('aria-invalid', 'true')
    expect(codeInput).toHaveAttribute('aria-describedby', 'email-change-verification-code-error')
    expect(codeInput).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent('Please enter the 6-digit verification code')

    // Editing clears the field error.
    await user.type(codeInput, '1')
    expect(codeInput).toHaveAttribute('aria-invalid', 'false')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('moves keyboard focus to the next step input when requesting or cancelling an email change', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: {
        status: 'success',
        pending_email: 'priya.sharma@gmail.com',
        expires_in_minutes: 15,
      },
    })
    api.delete.mockResolvedValueOnce({ data: { status: 'success' } })

    renderSection({
      userEmail: 'priya.sharma@university.edu',
      hasPassword: true,
    })

    await user.type(screen.getByLabelText(/new email address/i), 'priya.sharma@gmail.com')
    await user.type(screen.getByLabelText(/^account password$/i), 'CurrentPass123!')
    await user.click(screen.getByRole('button', { name: /send verification code/i }))

    const codeInput = await screen.findByLabelText(/verification code/i)
    await waitFor(() => expect(codeInput).toHaveFocus())

    await user.click(screen.getByRole('button', { name: /cancel request/i }))

    const newEmailInput = await screen.findByLabelText(/new email address/i)
    await waitFor(() => expect(newEmailInput).toHaveFocus())
  })
})
