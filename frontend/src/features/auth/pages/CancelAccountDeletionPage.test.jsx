import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../../../shared/api/api', () => ({
  default: { post: vi.fn() },
}))

import api from '../../../shared/api/api'
import CancelAccountDeletionPage from './CancelAccountDeletionPage'

function renderPage(entry = '/cancel-account-deletion?token=secret-token') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/cancel-account-deletion" element={<CancelAccountDeletionPage />} />
        <Route path="/login" element={<div>LOGIN_MARKER</div>} />
      </Routes>
    </MemoryRouter>
  )
}

describe('CancelAccountDeletionPage - emailed cancellation link', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows an honest error when the link is missing its token', () => {
    renderPage('/cancel-account-deletion')
    expect(screen.getByRole('alert')).toHaveTextContent(/missing its token/i)
    expect(api.post).not.toHaveBeenCalled()
  })

  it('posts the token only after the user clicks and then shows success', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: { status: 'success' } })
    renderPage()

    expect(api.post).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: /keep my account/i }))

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/api/auth/account/deletion/cancel', {
        token: 'secret-token',
      })
    )
    expect(
      await screen.findByRole('heading', { name: /account deletion cancelled/i })
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /sign in/i })).toHaveAttribute('href', '/login')
  })

  it('renders an inline error for an invalid or expired token', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'Invalid or expired account deletion cancellation link.' } },
    })
    renderPage()

    await user.click(screen.getByRole('button', { name: /keep my account/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Invalid or expired account deletion cancellation link.'
    )
  })
})
