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
  default: { patch: vi.fn() },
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

function renderSection() {
  return render(
    <MemoryRouter initialEntries={['/student/profile']}>
      <Routes>
        <Route
          path="/student/profile"
          element={<SecuritySection accountActive toast={toast} />}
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
