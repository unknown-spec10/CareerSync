import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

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

function renderSection() {
  return render(
    <MemoryRouter initialEntries={['/student/profile']}>
      <Routes>
        <Route
          path="/student/profile"
          element={<SecuritySection accountActive toast={toast} />}
        />
        <Route path="/login" element={<div>LOGIN_ROUTE</div>} />
      </Routes>
    </MemoryRouter>
  )
}

describe('SecuritySection — deactivate goes through the logout path', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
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
  })
})
