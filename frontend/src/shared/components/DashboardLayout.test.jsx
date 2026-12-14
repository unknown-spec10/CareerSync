import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import DashboardLayout from './DashboardLayout'
import { invalidate, clearQueryCache, CACHE_KEYS } from '../hooks/useCachedQuery'
import { logout } from '../utils/logout'

vi.mock('../api/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
  },
  clearApiReadCache: vi.fn(),
}))

import api from '../api/api'

const enc = (value) => btoa(JSON.stringify(value))

const STUDENT = { id: 5, email: 'sam@example.com', role: 'student', name: 'Sam Scholar' }

function seedSession(user) {
  sessionStorage.setItem('_secure_user', enc(user))
  sessionStorage.setItem('_secure_token', enc('token'))
}

function mockServer({ credits, me = STUDENT, creditsFailures = 0 }) {
  let balanceReads = 0
  api.get.mockImplementation((url) => {
    if (url === '/api/auth/me') return Promise.resolve({ data: me })
    if (url === '/api/credits/balance') {
      balanceReads += 1
      if (balanceReads <= creditsFailures) {
        return Promise.reject({
          response: { status: 500, data: { detail: 'Wallet service offline' } },
        })
      }
      return Promise.resolve({ data: credits })
    }
    if (url === '/api/credits/transactions') {
      return Promise.resolve({
        data: [
          { id: 1, transaction_type: 'spend', activity_type: 'full_interview', amount: -10, created_at: '2026-12-12T10:00:00Z' },
          { id: 2, transaction_type: 'refill', activity_type: 'weekly_refill', amount: 45, created_at: '2026-12-10T09:00:00Z' },
        ],
      })
    }
    if (url === '/api/student/applications/jobs') {
      return Promise.resolve({ data: { applications: [] } })
    }
    return Promise.resolve({ data: {} })
  })
}

function renderLayout() {
  return render(
    <MemoryRouter initialEntries={['/student/dashboard']}>
      <DashboardLayout>
        <div>Page body</div>
      </DashboardLayout>
    </MemoryRouter>
  )
}

const creditsCalls = () =>
  api.get.mock.calls.filter(([url]) => url === '/api/credits/balance').length
const meCalls = () => api.get.mock.calls.filter(([url]) => url === '/api/auth/me').length

describe('DashboardLayout — shared credit wallet (P1-24)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    sessionStorage.clear()
    localStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    seedSession(STUDENT)
  })

  afterEach(() => {
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('quotes only the per-action costs the backend returns', async () => {
    mockServer({
      credits: {
        current_credits: 42,
        weekly_limit: 60,
        costs: { full_interview: 10, learning_path: 10 },
      },
    })
    renderLayout()

    const wallet = await screen.findByRole('button', { name: /ai credits/i })
    await act(async () => wallet.click())

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('10 credits per live mock · 10 credits per learning path')
    // Retired per-question pricing must not reappear anywhere.
    expect(dialog).not.toHaveTextContent(/deep career analyses/i)
    expect(dialog).not.toHaveTextContent(/question count/i)
  })

  it('treats a missing balance as onboarding, not a failure', async () => {
    // loadCredits maps the 404 to null: the drawer must explain the next step
    // and must not offer a Retry that can only answer 404 again.
    mockServer({ credits: null })
    renderLayout()

    const wallet = await screen.findByRole('button', { name: /ai credits/i })
    await waitFor(() => expect(wallet).toHaveTextContent('No credits yet'))
    await act(async () => wallet.click())

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('No credits yet')
    expect(dialog).not.toHaveTextContent('Could not load your credit balance')
    expect(screen.queryByRole('button', { name: /^retry$/i })).not.toBeInTheDocument()
  })

  it('surfaces a failed balance read with a working Retry', async () => {
    mockServer({
      credits: { current_credits: 42, weekly_limit: 60 },
      creditsFailures: 1,
    })
    renderLayout()

    const wallet = await screen.findByRole('button', { name: /ai credits/i })
    await waitFor(() => expect(wallet).toHaveTextContent('Unavailable'))
    await act(async () => wallet.click())

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Wallet service offline')

    const retry = screen.getByRole('button', { name: /^retry$/i })
    await act(async () => retry.click())

    await waitFor(() => expect(dialog).toHaveTextContent('42'))
    expect(dialog).not.toHaveTextContent('Wallet service offline')
  })

  it('opens the credits drawer from the wallet with balance and recent activity', async () => {
    mockServer({ credits: { current_credits: 90, weekly_limit: 60, next_refill_days: 2, next_refill_hours: 4 } })
    renderLayout()

    const wallet = await screen.findByRole('button', { name: /ai credits/i })
    await act(async () => wallet.click())

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('credits available')
    expect(dialog).toHaveTextContent('60 per week')
    // Carried-over balance is explained rather than rendered as "90 / 60".
    expect(dialog).toHaveTextContent(/carried over/i)
    expect(await screen.findByText('Full Interview')).toBeInTheDocument()
    expect(screen.getByText('Weekly Refill')).toBeInTheDocument()
    expect(screen.getByText('−10')).toBeInTheDocument()
    expect(screen.getByText('+45')).toBeInTheDocument()
  })

  it('offers a plan link to a free student without promising a purchase', async () => {
    mockServer({ credits: { current_credits: 60, weekly_limit: 60, is_premium: false } })
    renderLayout()

    const link = await screen.findByRole('link', { name: /see plans/i })
    expect(link).toHaveAttribute('href', '/dashboard/upgrade')
    // The demo switch takes no payment, so the header must not sell one.
    expect(screen.queryByText(/upgrade pro/i)).not.toBeInTheDocument()
  })

  it('does not offer an upgrade to a student already on Pro', async () => {
    mockServer({ credits: { current_credits: 300, weekly_limit: 300, is_premium: true } })
    renderLayout()

    await screen.findByText('available · 300/week')
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: /see plans/i })).not.toBeInTheDocument()
    )
  })

  it('updates the wallet when another surface invalidates the credits key', async () => {
    mockServer({ credits: { current_credits: 60, weekly_limit: 100 } })
    renderLayout()

    await screen.findByText('AI Credits')
    expect(screen.getByText('available · 100/week')).toBeInTheDocument()

    // UpgradePage completed a plan change elsewhere; the server now reports
    // the refilled allowance.
    mockServer({ credits: { current_credits: 300, weekly_limit: 300 } })
    act(() => invalidate('credits'))

    await waitFor(() => expect(screen.getByText('available · 300/week')).toBeInTheDocument())
    // The stale value never disappears while the revalidation is in flight.
    expect(screen.queryByText('available · 100/week')).not.toBeInTheDocument()
  })

  it('reuses the cached session and wallet on a remount inside the ttl', async () => {
    mockServer({ credits: { current_credits: 60, weekly_limit: 100 } })
    const first = renderLayout()
    await screen.findByText('AI Credits')
    await waitFor(() => expect(meCalls()).toBe(1))
    expect(creditsCalls()).toBe(1)
    first.unmount()

    renderLayout()
    await screen.findByText('AI Credits')
    expect(meCalls()).toBe(1)
    expect(creditsCalls()).toBe(1)
  })

  it('starts a clean session after a sign-out, with one /api/auth/me per account', async () => {
    // First account populates the cache.
    mockServer({ credits: { current_credits: 60, weekly_limit: 100 } })
    const first = renderLayout()
    await screen.findByText('AI Credits')
    await waitFor(() => expect(meCalls()).toBe(1))
    first.unmount()

    // The Navbar's sign-out goes through the one logout path, which drops the
    // token, the session mirror and both server-state caches.
    logout()

    const secondUser = { id: 9, email: 'nine@example.com', role: 'student', name: 'Nine Rivers' }
    seedSession(secondUser)
    mockServer({ credits: { current_credits: 300, weekly_limit: 300 }, me: secondUser })

    renderLayout()

    await waitFor(() => expect(screen.getByText('Nine Rivers')).toBeInTheDocument())
    expect(screen.queryByText('Sam Scholar')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('available · 300/week')).toBeInTheDocument())
    // Exactly one read of each resource for the new session: the layout no
    // longer detects a mismatch and re-reads /api/auth/me (F7).
    expect(meCalls()).toBe(2)
    expect(creditsCalls()).toBe(2)
  })

  it('rebuilds the bell from the shared applications entry after a write invalidates it', async () => {
    let applications = [{ id: 1, job_id: 11, status: 'applied' }]
    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') return Promise.resolve({ data: STUDENT })
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 60, weekly_limit: 100 } })
      }
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications } })
      }
      return Promise.resolve({ data: {} })
    })
    renderLayout()

    // The pipeline notification is derived from the shared read, not from a
    // layout-private snapshot.
    expect(
      await screen.findByText(/tracking 1 active job application/i)
    ).toBeInTheDocument()

    // A status write on My Applications applied elsewhere; the server now
    // reports two applications and the write invalidated the shared key.
    applications = [
      ...applications,
      { id: 2, job_id: 12, status: 'interviewing' },
    ]
    act(() => invalidate(CACHE_KEYS.applications))

    expect(
      await screen.findByText(/tracking 2 active job applications/i)
    ).toBeInTheDocument()
    // The bell also picks up the newly interviewed application without any
    // extra endpoint of its own.
    expect(screen.getByText(/Interview Scheduled/i)).toBeInTheDocument()
  })

  it('does not request the student wallet for an admin session', async () => {
    mockServer({ credits: { current_credits: 60, weekly_limit: 100 }, me: { id: 9, role: 'admin' } })
    seedSession({ id: 9, email: 'admin@example.com', role: 'admin' })
    renderLayout()

    await waitFor(() => expect(meCalls()).toBe(1))
    expect(creditsCalls()).toBe(0)
    expect(screen.queryByText('AI Credits')).not.toBeInTheDocument()
  })

  it('aligns expanded and collapsed sidebar accessible names with visible labels without duplication', async () => {
    mockServer({ credits: { current_credits: 42, weekly_limit: 60 } })
    renderLayout()

    await screen.findByText('available · 60/week')

    // Expanded state: profile link starts with visible name and role, wallet preserves AI Credits text
    const profileLink = screen.getByRole('link', { name: /sam scholar/i })
    expect(profileLink).toHaveAccessibleName('Sam Scholar student , Profile settings')
    expect(profileLink).not.toHaveAttribute('aria-label')

    const walletButton = screen.getByRole('button', { name: /ai credits/i })
    expect(walletButton).toHaveAccessibleName(/^AI Credits 42\s*available · 60\/week$/)
    expect(walletButton).not.toHaveAttribute('aria-label')

    expect(screen.getByRole('link', { name: /^dashboard$/i })).toHaveAccessibleName('Dashboard')
    expect(screen.getByRole('link', { name: /^recommended jobs$/i })).toHaveAccessibleName('Recommended Jobs')
    expect(screen.getByRole('button', { name: /^dark theme$/i })).toHaveAccessibleName('Dark Theme')
    expect(screen.getByRole('button', { name: /^logout$/i })).toHaveAccessibleName('Logout')

    // Collapse the sidebar and verify non-duplicated accessible names
    const collapseButton = screen.getByRole('button', { name: /^collapse sidebar$/i })
    await act(async () => collapseButton.click())

    expect(screen.getByRole('button', { name: /^expand sidebar$/i })).toHaveAccessibleName('Expand sidebar')
    expect(screen.getByRole('link', { name: /^profile settings$/i })).toHaveAccessibleName('Profile settings')
    expect(screen.getByRole('button', { name: /ai credits/i })).toHaveAccessibleName('AI Credits 42')
    expect(screen.getByRole('link', { name: /^dashboard$/i })).toHaveAccessibleName('Dashboard')
    expect(screen.getByRole('link', { name: /^recommended jobs$/i })).toHaveAccessibleName('Recommended Jobs')
    expect(screen.getByRole('button', { name: /^dark theme$/i })).toHaveAccessibleName('Dark Theme')
    expect(screen.getByRole('button', { name: /^logout$/i })).toHaveAccessibleName('Logout')
  })

  it('uses fallback user name in expanded profile link accessible name when user.name is missing', async () => {
    const namelessStudent = { id: 5, email: 'sam@example.com', role: 'student' }
    seedSession(namelessStudent)
    mockServer({ credits: { current_credits: 42, weekly_limit: 60 }, me: namelessStudent })
    renderLayout()

    const profileLink = await screen.findByRole('link', { name: /alex chen/i })
    expect(profileLink).toHaveAccessibleName('Alex Chen student , Profile settings')
  })

  it('exposes unread notification count on the header bell and clears it on open', async () => {
    mockServer({ credits: { current_credits: 42, weekly_limit: 60 } })
    renderLayout()

    // Student with loaded credits gets Welcome + Quota Available = 2 unread notifications
    const bell = await screen.findByRole('button', { name: 'Notifications (2 unread)' })
    expect(bell).toHaveAttribute('aria-expanded', 'false')

    await act(async () => bell.click())
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument()
  })

  it('labels the header bell as Notifications when there are no unread items', async () => {
    mockServer({ credits: { current_credits: 60, weekly_limit: 100 }, me: { id: 9, role: 'admin' } })
    seedSession({ id: 9, email: 'admin@example.com', role: 'admin' })
    renderLayout()

    await waitFor(() => expect(meCalls()).toBe(1))
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument()
  })
})
