import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'

const pendingPromptMounted = vi.fn()

vi.mock('../features/jobs/components/PendingApplyPrompt', async () => {
  const actual = await vi.importActual('../features/jobs/components/PendingApplyPrompt')
  const ActualComponent = actual.default
  return {
    default: function TrackedPendingApplyPrompt(props) {
      pendingPromptMounted()
      return <ActualComponent {...props} />
    },
  }
})

// Stub public route pages so App renders fast without triggering unrelated API calls.
vi.mock('../shared/components/Navbar', () => ({ default: () => <nav>Navbar</nav> }))
vi.mock('../shared/components/Hero', () => ({ default: () => <div>Hero</div> }))
vi.mock('../shared/components/Footer', () => ({ default: () => <footer>Footer</footer> }))
vi.mock('../features/auth/pages/LoginPage', () => ({ default: () => <div>Login</div> }))
vi.mock('../features/auth/pages/RegisterPage', () => ({ default: () => <div>Register</div> }))
vi.mock('../features/jobs/pages/JobsPage', () => ({ default: () => <div>Jobs</div> }))
vi.mock('../shared/components/DashboardLayout', () => ({
  default: ({ children }) => <main id="main-content">{children}</main>,
}))

import App from './App'
import { PENDING_APPLY_KEY } from '../features/jobs/utils/externalApply'
import { __resetAuthTokenForTests } from '../shared/utils/authToken'

const enc = (value) => btoa(JSON.stringify(value))

function seedUser(user) {
  sessionStorage.setItem('_secure_user', enc(user))
  sessionStorage.setItem('_secure_token', enc('tok'))
  sessionStorage.setItem('_secure_login_time', enc(Date.now()))
}

describe('AppShell — PendingApplyPrompt role gating', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    __resetAuthTokenForTests()
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
    window.history.pushState({}, '', '/')
  })

  it.each(['/', '/login', '/register', '/jobs'])(
    'does not mount PendingApplyPrompt or attach prompt listeners for anonymous visitors on %s',
    async (route) => {
      window.history.pushState({}, '', route)
      const docAddSpy = vi.spyOn(document, 'addEventListener')
      const winAddSpy = vi.spyOn(window, 'addEventListener')

      render(<App />)
      await act(async () => {
        await Promise.resolve()
      })

      expect(pendingPromptMounted).not.toHaveBeenCalled()
      expect(docAddSpy.mock.calls.filter(([type]) => type === 'visibilitychange')).toHaveLength(0)
      expect(winAddSpy.mock.calls.filter(([type]) => type === 'focus')).toHaveLength(0)
    }
  )

  it('does not mount PendingApplyPrompt for non-student signed-in users (admin)', async () => {
    seedUser({ id: 9, role: 'admin', name: 'Admin' })
    window.history.pushState({}, '', '/jobs')
    const docAddSpy = vi.spyOn(document, 'addEventListener')
    const winAddSpy = vi.spyOn(window, 'addEventListener')

    render(<App />)
    await act(async () => {
      await Promise.resolve()
    })

    expect(pendingPromptMounted).not.toHaveBeenCalled()
    expect(docAddSpy.mock.calls.filter(([type]) => type === 'visibilitychange')).toHaveLength(0)
    expect(winAddSpy.mock.calls.filter(([type]) => type === 'focus')).toHaveLength(0)
  })

  it('mounts PendingApplyPrompt for signed-in students and shows follow-up dialog on tab focus', async () => {
    seedUser({ id: 5, role: 'student', name: 'Sam Student' })
    sessionStorage.setItem(
      PENDING_APPLY_KEY,
      JSON.stringify({
        jobId: 42,
        title: 'Backend Engineer',
        companyName: 'Acme Corp',
        clickedAt: new Date().toISOString(),
      })
    )
    window.history.pushState({}, '', '/jobs')

    render(<App />)

    expect(
      await screen.findByText(/Did you apply for Backend Engineer at Acme Corp/i)
    ).toBeInTheDocument()
    expect(pendingPromptMounted).toHaveBeenCalled()
  })
})
