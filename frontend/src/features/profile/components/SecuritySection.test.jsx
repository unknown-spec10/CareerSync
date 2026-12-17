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
  default: { patch: vi.fn(), post: vi.fn(), get: vi.fn(), delete: vi.fn() },
}))

import api from '../../../shared/api/api'
import SecuritySection from './SecuritySection'

const toast = { success: vi.fn(), error: vi.fn() }

// The sign-in screen renders the reason a password change sent the user there.
function LoginRoute() {
  const location = useLocation()
  return (
    <div>
      LOGIN_ROUTE
      {location.state?.message && <p>{location.state.message}</p>}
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

  it('keeps the session when the deactivation request fails', async () => {
    const user = userEvent.setup()
    api.patch.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'Cannot deactivate' } },
    })

    renderSection()

    await user.click(screen.getByRole('button', { name: /^deactivate account$/i }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: /^deactivate account$/i }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Cannot deactivate'))
    expect(mocks.logout).not.toHaveBeenCalled()
    expect(screen.queryByText('LOGIN_ROUTE')).not.toBeInTheDocument()
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.error).not.toHaveBeenCalled()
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
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-export')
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
})
