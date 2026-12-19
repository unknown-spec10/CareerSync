import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('../../../shared/api/api', () => ({
  default: { patch: vi.fn() },
}))

import api from '../../../shared/api/api'
import PendingApplyPrompt from './PendingApplyPrompt'
import { PENDING_APPLY_KEY } from '../utils/externalApply'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'
import { __resetAuthTokenForTests } from '../../../shared/utils/authToken'

const enc = (v) => btoa(JSON.stringify(v))

function seedStudent() {
  sessionStorage.setItem('_secure_user', enc({ id: 5, role: 'student' }))
  sessionStorage.setItem('_secure_token', enc('tok'))
  sessionStorage.setItem('_secure_login_time', enc(Date.now()))
}

describe('PendingApplyPrompt', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    __resetAuthTokenForTests()
    clearQueryCache()
    seedStudent()
  })

  afterEach(() => {
    sessionStorage.clear()
    clearQueryCache()
  })

  it('appears on return focus and records Yes as applied through the external application route', async () => {
    sessionStorage.setItem(PENDING_APPLY_KEY, JSON.stringify({
      jobId: 55,
      title: 'SDE Intern',
      companyName: 'Acme',
      clickedAt: new Date().toISOString(),
    }))
    api.patch.mockResolvedValue({ data: { status: 'applied' } })
    render(<PendingApplyPrompt />)

    window.dispatchEvent(new Event('focus'))
    expect(await screen.findByText(/Did you apply for SDE Intern at Acme/i)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /yes, i applied/i }))
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith('/api/jobs/55/application', { status: 'applied' })
    })
    expect(sessionStorage.getItem(PENDING_APPLY_KEY)).toBeNull()
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /application follow-up/i })).not.toBeInTheDocument()
    })
  })

  it('saves for later and dismisses without changing status', async () => {
    sessionStorage.setItem(PENDING_APPLY_KEY, JSON.stringify({
      jobId: 12,
      title: 'Analyst',
      companyName: 'Beta',
      clickedAt: new Date().toISOString(),
    }))
    api.patch.mockResolvedValue({ data: { status: 'saved' } })
    render(<PendingApplyPrompt />)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(await screen.findByText(/Did you apply for Analyst at Beta/i)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /save for later/i }))
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith('/api/jobs/12/application', { status: 'saved' })
    })
  })
})
