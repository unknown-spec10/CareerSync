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

  it('renders a native <dialog> labelled by its heading', async () => {
    sessionStorage.setItem(PENDING_APPLY_KEY, JSON.stringify({
      jobId: 77,
      title: 'Frontend Engineer',
      companyName: 'Cobalt',
      clickedAt: new Date().toISOString(),
    }))
    render(<PendingApplyPrompt />)

    const dialog = await screen.findByRole('dialog', { name: 'Application follow-up' })
    expect(dialog.tagName).toBe('DIALOG')
    expect(dialog).not.toHaveAttribute('role')
    expect(dialog).not.toHaveAttribute('aria-modal')
    const heading = screen.getByRole('heading', { name: 'Application follow-up' })
    expect(dialog).toHaveAttribute('aria-labelledby', heading.id)
    expect(dialog).toHaveAttribute('closedby', 'any')
  })

  it('dismisses on Escape when idle and clears pending storage', async () => {
    sessionStorage.setItem(PENDING_APPLY_KEY, JSON.stringify({
      jobId: 88,
      title: 'Backend Engineer',
      companyName: 'Delta',
      clickedAt: new Date().toISOString(),
    }))
    render(<PendingApplyPrompt />)

    expect(await screen.findByRole('dialog', { name: 'Application follow-up' })).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Application follow-up' })).not.toBeInTheDocument()
    })
    expect(sessionStorage.getItem(PENDING_APPLY_KEY)).toBeNull()
  })

  it('blocks Escape dismissal and hides the close button while an update is in flight', async () => {
    sessionStorage.setItem(PENDING_APPLY_KEY, JSON.stringify({
      jobId: 91,
      title: 'Data Engineer',
      companyName: 'Echo',
      clickedAt: new Date().toISOString(),
    }))
    let resolvePatch
    api.patch.mockImplementationOnce(() => new Promise((res) => { resolvePatch = res }))
    render(<PendingApplyPrompt />)

    const dialog = await screen.findByRole('dialog', { name: 'Application follow-up' })
    expect(screen.getByRole('button', { name: 'Close dialog' })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /yes, i applied/i }))

    expect(dialog).toHaveAttribute('closedby', 'none')
    expect(screen.queryByRole('button', { name: 'Close dialog' })).not.toBeInTheDocument()

    const cancelEvent = new Event('cancel', { cancelable: true })
    dialog.dispatchEvent(cancelEvent)
    expect(cancelEvent.defaultPrevented).toBe(true)

    await userEvent.keyboard('{Escape}')
    expect(screen.getByRole('dialog', { name: 'Application follow-up' })).toBeInTheDocument()
    expect(sessionStorage.getItem(PENDING_APPLY_KEY)).not.toBeNull()

    resolvePatch({ data: { status: 'applied' } })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Application follow-up' })).not.toBeInTheDocument()
    })
  })

  it('calls dialog.close() when closing so native focus restoration runs', async () => {
    sessionStorage.setItem(PENDING_APPLY_KEY, JSON.stringify({
      jobId: 102,
      title: 'Product Designer',
      companyName: 'Fjord',
      clickedAt: new Date().toISOString(),
    }))
    render(<PendingApplyPrompt />)

    const dialog = await screen.findByRole('dialog', { name: 'Application follow-up' })
    const closeSpy = vi.fn()
    dialog.close = closeSpy

    await userEvent.click(screen.getByRole('button', { name: /no \/ dismiss/i }))

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Application follow-up' })).not.toBeInTheDocument()
    })
    expect(closeSpy).toHaveBeenCalledTimes(1)
  })

  it('announces status updates in a persistent LiveRegion that stays mounted after the modal closes', async () => {
    sessionStorage.setItem(PENDING_APPLY_KEY, JSON.stringify({
      jobId: 115,
      title: 'ML Intern',
      companyName: 'Gamma',
      clickedAt: new Date().toISOString(),
    }))
    let resolvePatch
    api.patch.mockImplementationOnce(() => new Promise((res) => { resolvePatch = res }))
    render(<PendingApplyPrompt />)

    const liveRegion = screen.getByRole('status')
    expect(liveRegion).toHaveAttribute('aria-live', 'polite')
    expect(liveRegion).toHaveAttribute('aria-atomic', 'true')
    expect(liveRegion).toHaveTextContent('')

    const dialog = await screen.findByRole('dialog', { name: 'Application follow-up' })
    expect(dialog.contains(liveRegion)).toBe(false)

    await userEvent.click(screen.getByRole('button', { name: /yes, i applied/i }))
    expect(liveRegion).toHaveTextContent('Recording application as applied…')

    resolvePatch({ data: { status: 'applied' } })
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Application follow-up' })).not.toBeInTheDocument()
    })
    expect(screen.getByRole('status')).toHaveTextContent('Marked ML Intern at Gamma as applied.')
  })

  it('renders a role="alert" error on API failure and preserves it across duplicate focus/visibility events', async () => {
    sessionStorage.setItem(PENDING_APPLY_KEY, JSON.stringify({
      jobId: 130,
      title: 'Systems Engineer',
      companyName: 'Helios',
      clickedAt: new Date().toISOString(),
    }))
    api.patch.mockRejectedValueOnce({
      response: { data: { detail: 'Unable to record application right now.' } },
    })
    render(<PendingApplyPrompt />)

    const dialog = await screen.findByRole('dialog', { name: 'Application follow-up' })
    await userEvent.click(screen.getByRole('button', { name: /save for later/i }))

    const alert = await screen.findByRole('alert')
    expect(dialog.contains(alert)).toBe(true)
    expect(alert).toHaveTextContent('Unable to record application right now.')

    // Duplicate focus and visibilitychange events for the same pending jobId must not clear the error.
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))

    expect(screen.getByRole('alert')).toHaveTextContent('Unable to record application right now.')
    expect(screen.getByRole('dialog', { name: 'Application follow-up' })).toBeInTheDocument()
  })
})
