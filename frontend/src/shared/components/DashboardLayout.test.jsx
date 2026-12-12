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

function mockServer({ credits, me = STUDENT }) {
  api.get.mockImplementation((url) => {
    if (url === '/api/auth/me') return Promise.resolve({ data: me })
    if (url === '/api/credits/balance') return Promise.resolve({ data: credits })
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

  it('updates the wallet when another surface invalidates the credits key', async () => {
    mockServer({ credits: { current_credits: 60, weekly_limit: 100 } })
    renderLayout()

    await screen.findByText('AI Credits')
    expect(screen.getByText('/ 100')).toBeInTheDocument()

    // UpgradePage completed a plan change elsewhere; the server now reports
    // the refilled allowance.
    mockServer({ credits: { current_credits: 300, weekly_limit: 300 } })
    act(() => invalidate('credits'))

    await waitFor(() => expect(screen.getByText('/ 300')).toBeInTheDocument())
    // The stale value never disappears while the revalidation is in flight.
    expect(screen.queryByText('/ 100')).not.toBeInTheDocument()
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
    await waitFor(() => expect(screen.getByText('/ 300')).toBeInTheDocument())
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
})
