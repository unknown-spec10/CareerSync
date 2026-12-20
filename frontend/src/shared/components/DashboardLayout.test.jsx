import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, within, fireEvent } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import DashboardLayout from './DashboardLayout'
import { invalidate, clearQueryCache, CACHE_KEYS } from '../hooks/useCachedQuery'
import { logout } from '../utils/logout'
import { getHeadingOutline } from '../../test/headingOrder'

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

  it('hides the See plans header link when GET /api/credits/balance returns HTTP 404', async () => {
    mockStudentServer({ creditsStatus: 404 })
    renderLayout()

    const wallet = await screen.findByRole('button', { name: /ai credits/i })
    await waitFor(() => expect(wallet).toHaveTextContent('No credits yet'))
    expect(screen.queryByRole('link', { name: /see plans/i })).not.toBeInTheDocument()
  })

  it('displays daily credit usage and the active daily cap in the credits drawer', async () => {
    mockServer({
      credits: {
        current_credits: 240,
        weekly_limit: 300,
        is_premium: true,
        usage_today: { credits: 40 },
        limits: { max_daily_credits: 60 },
      },
    })
    renderLayout()

    const wallet = await screen.findByRole('button', { name: /ai credits/i })
    await act(async () => wallet.click())

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Daily usage')
    expect(dialog).toHaveTextContent('40 / 60 credits today')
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
    let applications = [{ id: 1, job_id: 11, status: 'applied', job_title: 'Frontend Engineer' }]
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

    await screen.findByText('available · 100/week')
    const bell = screen.getByRole('button', { name: 'Notifications' })
    expect(bell.querySelector('.bg-error')).not.toBeInTheDocument()

    // A status write on My Applications applied elsewhere; the server now
    // reports an interviewing application and the write invalidated the shared key.
    applications = [
      ...applications,
      { id: 2, job_id: 12, status: 'interviewing', job_title: 'Backend Engineer' },
    ]
    act(() => invalidate(CACHE_KEYS.applications))

    // The bell picks up the newly interviewed application without any extra endpoint.
    expect(await screen.findByText(/Interview Scheduled/i)).toBeInTheDocument()
    expect(screen.getByText(/Backend Engineer/i)).toBeInTheDocument()
    expect(screen.queryByText(/Application Pipeline Active/i)).not.toBeInTheDocument()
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

    const profileLink = await screen.findByRole('link', { name: /sam@example.com/i })
    expect(profileLink).toHaveAccessibleName('sam@example.com student , Profile settings')
  })

  it('exposes unread notification count on the header bell, preserves it on open, and clears it on Mark read', async () => {
    mockServer({ credits: { current_credits: 10, weekly_limit: 60 } })
    renderLayout()

    // Student below the 25% credit threshold gets the Low Credits Warning = 1 unread
    const bell = await screen.findByRole('button', { name: 'Notifications (1 unread)' })
    expect(bell).toHaveAttribute('aria-expanded', 'false')

    await act(async () => bell.click())
    // Opening the popover preserves unread state so students can scan new alerts
    expect(screen.getByRole('button', { name: 'Notifications (1 unread)' })).toBeInTheDocument()

    const panel = document.getElementById('notifications-panel')
    const markReadBtn = within(panel).getByRole('button', { name: /mark read/i })
    await act(async () => markReadBtn.click())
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

function LocationProbe() {
  const { pathname } = useLocation()
  return <div data-testid="current-path">{pathname}</div>
}

function renderLayoutWithPath(initialPath = '/student/dashboard') {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <DashboardLayout>
        <LocationProbe />
      </DashboardLayout>
    </MemoryRouter>
  )
}

function mockStudentServer({
  credits = { current_credits: 60, weekly_limit: 60 },
  applications = [],
  me = STUDENT,
  creditsStatus = 200,
} = {}) {
  api.get.mockImplementation((url) => {
    if (url === '/api/auth/me') return Promise.resolve({ data: me })
    if (url === '/api/credits/balance') {
      if (creditsStatus === 404) {
        return Promise.reject({ response: { status: 404, data: { detail: 'No applicant profile' } } })
      }
      if (creditsStatus >= 500) {
        return Promise.reject({ response: { status: creditsStatus, data: { detail: 'Wallet service offline' } } })
      }
      return Promise.resolve({ data: credits })
    }
    if (url === '/api/credits/transactions') return Promise.resolve({ data: [] })
    if (url === '/api/student/applications/jobs') {
      return Promise.resolve({ data: { applications } })
    }
    return Promise.resolve({ data: {} })
  })
}

describe('DashboardLayout — notifications and fallbacks', () => {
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

  it('renders background color dot classes with aria-hidden and omits passive cards and fake timestamps', async () => {
    mockStudentServer({
      credits: { current_credits: 10, weekly_limit: 100 },
      applications: [
        { id: 1, job_id: 11, status: 'applied', job_title: 'Frontend Engineer' },
        { id: 2, job_id: 12, status: 'interviewing', job_title: 'Systems Engineer' },
      ],
    })
    renderLayoutWithPath()

    const bell = screen.getByRole('button', { name: /notifications/i })
    await waitFor(() => expect(bell.querySelector('.bg-error')).toBeInTheDocument())
    await act(async () => bell.click())

    const panel = document.getElementById('notifications-panel')
    const warningRow = within(panel).getByRole('button', { name: /low credits warning/i })
    const interviewRow = within(panel).getByRole('button', { name: /interview scheduled/i })

    expect(within(panel).queryByRole('button', { name: /application pipeline active/i })).not.toBeInTheDocument()
    expect(within(panel).queryByRole('button', { name: /quota available/i })).not.toBeInTheDocument()

    const warningDot = warningRow.querySelector('span[aria-hidden="true"]')
    const interviewDot = interviewRow.querySelector('span[aria-hidden="true"]')

    expect(warningDot).toHaveClass('bg-warning')
    expect(warningDot.className).not.toMatch(/\btext-/)
    expect(interviewDot).toHaveClass('bg-interactive-purple')
    expect(interviewDot.className).not.toMatch(/\btext-/)

    // Static fake timestamps must never appear.
    for (const fakeTime of ['Just now', '1h ago', '2h ago', '3h ago', '1d ago']) {
      expect(within(panel).queryByText(fakeTime)).not.toBeInTheDocument()
    }
  })

  it('keeps the bell quiet with an empty popover for healthy credits and non-interviewing applications', async () => {
    let credits = { current_credits: 50, weekly_limit: 60 }
    let applications = [{ id: 1, job_id: 11, status: 'applied', job_title: 'Frontend Engineer' }]
    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') return Promise.resolve({ data: STUDENT })
      if (url === '/api/credits/balance') return Promise.resolve({ data: credits })
      if (url === '/api/credits/transactions') return Promise.resolve({ data: [] })
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications } })
      return Promise.resolve({ data: {} })
    })
    renderLayoutWithPath()

    await screen.findByText('available · 60/week')
    const bell = screen.getByRole('button', { name: 'Notifications' })
    expect(bell.querySelector('.bg-error')).not.toBeInTheDocument()

    await act(async () => bell.click())
    const panel = document.getElementById('notifications-panel')
    expect(within(panel).getByText('No new notifications.')).toBeInTheDocument()
    expect(within(panel).queryByText(/quota available/i)).not.toBeInTheDocument()
    expect(within(panel).queryByText(/application pipeline active/i)).not.toBeInTheDocument()

    // Routine credit spend above 25% and adding another non-interviewing app keep the bell quiet.
    credits = { current_credits: 40, weekly_limit: 60 }
    applications = [
      ...applications,
      { id: 2, job_id: 12, status: 'applied', job_title: 'Product Engineer' },
    ]
    act(() => {
      invalidate(CACHE_KEYS.credits)
      invalidate(CACHE_KEYS.applications)
    })

    await waitFor(() => expect(screen.getByText('40')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Notifications' }).querySelector('.bg-error')).not.toBeInTheDocument()
  })

  it('keys interviewing notices by application_id from the real applications API shape', async () => {
    mockStudentServer({
      credits: { current_credits: 60, weekly_limit: 60 },
      applications: [
        { application_id: 101, job_id: 7, is_external: false, status: 'interviewing', job_title: 'API Engineer' },
      ],
    })
    renderLayoutWithPath()

    const bell = await screen.findByRole('button', { name: 'Notifications (1 unread)' })
    await act(async () => bell.click())
    expect(localStorage.getItem(`notifications-seen:${STUDENT.id}`)).toBeNull()

    const panel = document.getElementById('notifications-panel')
    await act(async () => within(panel).getByRole('button', { name: /mark read/i }).click())
    expect(localStorage.getItem(`notifications-seen:${STUDENT.id}`)).toBe('interviewing-status:101')
  })

  it('emits fresh unread date-bucketed reminders for today and tomorrow even after interviewing-status was dismissed', async () => {
    const now = new Date()
    const formatYmd = (date) => {
      const y = date.getFullYear()
      const m = String(date.getMonth() + 1).padStart(2, '0')
      const d = String(date.getDate()).padStart(2, '0')
      return `${y}-${m}-${d}`
    }
    const todayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const tomorrowDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 10, 0, 0)
    const farFutureDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 5, 10, 0, 0)

    // Pre-mark the static interviewing-status notices as already seen.
    localStorage.setItem(
      `notifications-seen:${STUDENT.id}`,
      'interviewing-status:201|interviewing-status:202|interviewing-status:203'
    )

    mockStudentServer({
      credits: { current_credits: 60, weekly_limit: 60 },
      applications: [
        {
          application_id: 201,
          job_id: 1,
          status: 'interviewing',
          job_title: 'Frontend Engineer',
          company: 'Stripe',
          interview_date: formatYmd(todayDate),
        },
        {
          application_id: 202,
          job_id: 2,
          status: 'interviewing',
          job_title: 'SWE Intern',
          company: 'Figma',
          interview_date: tomorrowDate.toISOString(),
        },
        {
          application_id: 203,
          job_id: 3,
          status: 'interviewing',
          job_title: 'Platform Engineer',
          company: 'Datadog',
          interview_date: farFutureDate.toISOString(),
        },
      ],
    })
    renderLayoutWithPath()

    // Today + Tomorrow are unread (2); >48h static notice (203) was already dismissed.
    const bell = await screen.findByRole('button', { name: 'Notifications (2 unread)' })
    await act(async () => bell.click())

    const panel = document.getElementById('notifications-panel')
    const todayRow = within(panel).getByRole('button', { name: /interview today/i })
    const tomorrowRow = within(panel).getByRole('button', { name: /interview tomorrow/i })
    const scheduledRow = within(panel).getByRole('button', { name: /interview scheduled/i })
    expect(todayRow).toHaveTextContent('Frontend Engineer at Stripe')
    expect(tomorrowRow).toHaveTextContent('SWE Intern at Figma')
    // Unread reminders use tinted surface and bold title; already-seen notice uses read styling.
    expect(todayRow).toHaveClass('bg-primary-50/70')
    expect(scheduledRow).toHaveClass('bg-transparent')
    expect(scheduledRow.querySelector('span[aria-hidden="true"]')).toHaveClass('bg-hairline-strong')

    await act(async () => within(panel).getByRole('button', { name: /mark read/i }).click())
    expect(localStorage.getItem(`notifications-seen:${STUDENT.id}`)).toBe(
      `interview-reminder:201:today:${formatYmd(todayDate)}|interview-reminder:202:tomorrow:${formatYmd(tomorrowDate)}|interviewing-status:203`
    )
  })

  it('opens CreditsDrawer when clicking the low-credits alert', async () => {
    mockStudentServer({
      credits: { current_credits: 10, weekly_limit: 60 },
      applications: [],
    })
    renderLayoutWithPath()

    const bell = screen.getByRole('button', { name: /notifications/i })
    await waitFor(() => expect(bell.querySelector('.bg-error')).toBeInTheDocument())
    await act(async () => bell.click())

    const panel = document.getElementById('notifications-panel')
    const lowCreditsRow = within(panel).getByRole('button', { name: /low credits warning/i })
    await act(async () => lowCreditsRow.click())

    expect(panel).toHaveAttribute('hidden')
    expect(bell).toHaveAttribute('aria-expanded', 'false')
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('credits available')
  })

  it('lists every interviewing application separately and navigates to /student/applications on click', async () => {
    mockStudentServer({
      credits: { current_credits: 42, weekly_limit: 60 },
      applications: [
        { id: 1, job_id: 11, status: 'applied', job_title: 'Backend Engineer' },
        { id: 2, job_id: 12, status: 'interviewing', job_title: 'Frontend Engineer' },
        { id: 3, job_id: 13, status: 'Interviewing', job_title: 'Full Stack Developer' },
      ],
    })
    renderLayoutWithPath('/student/dashboard')

    const bell = await screen.findByRole('button', { name: 'Notifications (2 unread)' })
    await act(async () => bell.click())

    const panel = document.getElementById('notifications-panel')
    const interviewRows = within(panel).getAllByRole('button', { name: /interview scheduled/i })
    expect(interviewRows).toHaveLength(2)
    expect(interviewRows[0]).toHaveTextContent('Frontend Engineer')
    expect(interviewRows[1]).toHaveTextContent('Full Stack Developer')

    await act(async () => interviewRows[0].click())

    expect(panel).toHaveAttribute('hidden')
    expect(bell).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('current-path')).toHaveTextContent('/student/applications')
  })

  it('shows the welcome alert only for onboarding students and navigates to /student/dashboard on click', async () => {
    mockStudentServer({ creditsStatus: 404, applications: [] })
    renderLayoutWithPath('/jobs')

    const bell = screen.getByRole('button', { name: /notifications/i })
    await waitFor(() => expect(bell.querySelector('.bg-error')).toBeInTheDocument())
    await act(async () => bell.click())

    const panel = document.getElementById('notifications-panel')
    const welcomeRow = within(panel).getByRole('button', { name: /welcome to careersync/i })
    expect(welcomeRow).toBeInTheDocument()

    await act(async () => welcomeRow.click())
    expect(panel).toHaveAttribute('hidden')
    expect(bell).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByTestId('current-path')).toHaveTextContent('/student/dashboard')
  })

  it('hides the welcome alert for returning students and when credits fail to load', async () => {
    // Returning student with loaded healthy credits
    mockStudentServer({ credits: { current_credits: 60, weekly_limit: 60 }, applications: [] })
    const first = renderLayoutWithPath()

    await screen.findByText('available · 60/week')
    const bell = screen.getByRole('button', { name: 'Notifications' })
    expect(bell.querySelector('.bg-error')).not.toBeInTheDocument()
    await act(async () => bell.click())

    const panel = document.getElementById('notifications-panel')
    expect(within(panel).queryByText(/welcome to careersync/i)).not.toBeInTheDocument()
    expect(within(panel).getByText('No new notifications.')).toBeInTheDocument()
    first.unmount()

    // Credits read fails with 500 — must NOT show onboarding welcome prompt
    clearQueryCache()
    mockStudentServer({ creditsStatus: 500, applications: [] })
    renderLayoutWithPath()

    const wallet = await screen.findByRole('button', { name: /ai credits/i })
    await waitFor(() => expect(wallet).toHaveTextContent('Unavailable'))

    const bellAfterError = screen.getByRole('button', { name: /notifications/i })
    await act(async () => bellAfterError.click())
    const panelAfterError = document.getElementById('notifications-panel')
    expect(within(panelAfterError).queryByText(/welcome to careersync/i)).not.toBeInTheDocument()
  })

  it('persists seen state by stable IDs across remounts and ignores low-credit balance churn', async () => {
    let credits = { current_credits: 12, weekly_limit: 60 }
    let applications = [
      { id: 1, job_id: 11, status: 'interviewing', job_title: 'Frontend Engineer' },
    ]
    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') return Promise.resolve({ data: STUDENT })
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: credits })
      }
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications } })
      }
      return Promise.resolve({ data: {} })
    })

    const first = renderLayoutWithPath()
    const bell = await screen.findByRole('button', { name: 'Notifications (2 unread)' })
    expect(bell.querySelector('.bg-error')).toBeInTheDocument()

    // Opening the bell preserves unread state; clicking "Mark read" persists the fingerprint.
    await act(async () => bell.click())
    expect(bell.querySelector('.bg-error')).toBeInTheDocument()
    const firstPanel = document.getElementById('notifications-panel')
    await act(async () => within(firstPanel).getByRole('button', { name: /mark read/i }).click())
    expect(bell.querySelector('.bg-error')).not.toBeInTheDocument()
    expect(localStorage.getItem(`notifications-seen:${STUDENT.id}`)).toBe('credits-low|interviewing-status:1')
    first.unmount()

    // Spending more credits while still in the low-credit state keeps the dot hidden.
    credits = { current_credits: 8, weekly_limit: 60 }
    clearQueryCache()
    const second = renderLayoutWithPath()
    await screen.findByText('8')
    const secondBell = screen.getByRole('button', { name: 'Notifications' })
    expect(secondBell.querySelector('.bg-error')).not.toBeInTheDocument()

    // A second interviewing application changes the stable fingerprint and restores the unread dot.
    applications = [
      ...applications,
      { id: 2, job_id: 12, status: 'interviewing', job_title: 'Platform Engineer' },
    ]
    act(() => invalidate(CACHE_KEYS.applications))

    await waitFor(() => expect(secondBell.querySelector('.bg-error')).toBeInTheDocument())

    // Clicking "Mark read" persists the updated fingerprint across remounts.
    await act(async () => secondBell.click())
    const markRead = screen.getByRole('button', { name: /mark read/i })
    await act(async () => markRead.click())
    expect(secondBell.querySelector('.bg-error')).not.toBeInTheDocument()
    expect(localStorage.getItem(`notifications-seen:${STUDENT.id}`)).toBe(
      'credits-low|interviewing-status:1|interviewing-status:2'
    )
    second.unmount()

    renderLayoutWithPath()
    await screen.findByText(/Platform Engineer/i)
    expect(screen.getByRole('button', { name: 'Notifications' }).querySelector('.bg-error')).not.toBeInTheDocument()
  })

  it('re-buckets interview reminders across midnight without a reload', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 19, 23, 59, 50))
    try {
      mockStudentServer({
        credits: { current_credits: 60, weekly_limit: 60 },
        applications: [
          {
            application_id: 301,
            job_id: 1,
            status: 'interviewing',
            job_title: 'Backend Engineer',
            company: 'Acme',
            interview_date: new Date(2026, 11, 20, 10, 0, 0).toISOString(),
          },
        ],
      })
      renderLayoutWithPath()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      const bell = screen.getByRole('button', { name: /notifications/i })
      await act(async () => bell.click())
      const panel = document.getElementById('notifications-panel')
      expect(within(panel).getByRole('button', { name: /interview tomorrow/i })).toBeInTheDocument()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(within(panel).getByRole('button', { name: /interview today/i })).toBeInTheDocument()
      expect(within(panel).queryByRole('button', { name: /interview tomorrow/i })).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refreshes date-bucketed reminders and shared reads on visibilitychange', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 19, 23, 59, 50))
    try {
      mockStudentServer({
        credits: { current_credits: 60, weekly_limit: 60 },
        applications: [
          {
            application_id: 302,
            job_id: 1,
            status: 'interviewing',
            job_title: 'Platform Engineer',
            company: 'Globex',
            interview_date: new Date(2026, 11, 20, 10, 0, 0).toISOString(),
          },
        ],
      })
      renderLayoutWithPath()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      const bell = screen.getByRole('button', { name: /notifications/i })
      await act(async () => bell.click())
      const panel = document.getElementById('notifications-panel')
      expect(within(panel).getByRole('button', { name: /interview tomorrow/i })).toBeInTheDocument()
      const creditReadsBefore = creditsCalls()

      // The tab was hidden across midnight; becoming visible re-derives reminders
      // against the new wall clock and refetches the shared wallet.
      vi.setSystemTime(new Date(2026, 11, 20, 0, 10, 0))
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(within(panel).getByRole('button', { name: /interview today/i })).toBeInTheDocument()
      expect(creditsCalls()).toBeGreaterThan(creditReadsBefore)
    } finally {
      vi.useRealTimers()
    }
  })

  it('falls back to in-memory seen state when localStorage throws', async () => {
    const origGetItem = Storage.prototype.getItem
    const origSetItem = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (key) {
      if (String(key).startsWith('notifications-seen:')) {
        throw new Error('Storage disabled')
      }
      return origGetItem.call(this, key)
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (String(key).startsWith('notifications-seen:')) {
        throw new Error('Storage disabled')
      }
      return origSetItem.call(this, key, value)
    })

    mockStudentServer({
      credits: { current_credits: 10, weekly_limit: 60 },
      applications: [],
    })
    renderLayoutWithPath()

    const bell = screen.getByRole('button', { name: /notifications/i })
    await waitFor(() => expect(bell.querySelector('.bg-error')).toBeInTheDocument())
    await act(async () => bell.click())
    expect(bell.querySelector('.bg-error')).toBeInTheDocument()
    const panel = document.getElementById('notifications-panel')
    await act(async () => within(panel).getByRole('button', { name: /mark read/i }).click())
    expect(bell.querySelector('.bg-error')).not.toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: /low credits warning/i })).toBeInTheDocument()
  })

  it('uses email or Account fallback instead of hardcoded Alex Chen in the sidebar', async () => {
    const emailOnlyUser = { id: 21, email: 'student@careersync.dev', role: 'student', name: '' }
    seedSession(emailOnlyUser)
    mockStudentServer({ me: emailOnlyUser })
    const first = renderLayoutWithPath()

    expect(await screen.findByText('student@careersync.dev')).toBeInTheDocument()
    expect(screen.queryByText('Alex Chen')).not.toBeInTheDocument()
    first.unmount()

    clearQueryCache()
    sessionStorage.clear()
    const anonymousUser = { id: 22, email: '', role: 'student', name: '' }
    seedSession(anonymousUser)
    mockStudentServer({ me: anonymousUser })
    renderLayoutWithPath()

    expect(await screen.findByText('Account')).toBeInTheDocument()
    expect(screen.queryByText('Alex Chen')).not.toBeInTheDocument()
  })
  it('keeps #main-content skip-link targetable when short and promotes it to tabIndex=0 when overflowing', async () => {
    mockServer({ credits: { current_credits: 60, weekly_limit: 100 } })
    renderLayout()

    const main = await screen.findByRole('main')
    expect(main).toHaveAttribute('id', 'main-content')
    expect(main).not.toHaveAttribute('role')
    // Non-overflowing main stays programmatically focusable for the skip link
    // without adding an extra Tab stop.
    expect(main).toHaveAttribute('tabindex', '-1')
    main.focus()
    expect(document.activeElement).toBe(main)

    // Once content overflows, main enters the Tab order for keyboard scrolling.
    Object.defineProperty(main, 'clientHeight', { configurable: true, value: 600 })
    Object.defineProperty(main, 'scrollHeight', { configurable: true, value: 1400 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })

    expect(main).toHaveAttribute('tabindex', '0')
    expect(main).not.toHaveAttribute('role')
  })
})

function CrashOnDashboard() {
  const { pathname } = useLocation()
  if (pathname === '/student/dashboard') {
    throw new Error('Simulated dashboard crash')
  }
  return <div data-testid="recovered-page">Loaded {pathname}</div>
}

describe('DashboardLayout — Help & Support modal and nested ErrorBoundary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    sessionStorage.clear()
    localStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    seedSession(STUDENT)
    mockStudentServer({ credits: { current_credits: 42, weekly_limit: 60 } })
  })

  afterEach(() => {
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('opens HelpSupportModal from the desktop sidebar footer with mailto:support@careersync.com', async () => {
    renderLayout()

    const helpButton = await screen.findByRole('button', { name: /^help & support$/i })
    expect(helpButton).toHaveAccessibleName('Help & Support')

    await act(async () => helpButton.click())

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Help & Support')
    const directEmail = within(dialog).getByRole('link', { name: /support@careersync\.com/i })
    expect(directEmail).toHaveAttribute('href', 'mailto:support@careersync.com')

    const reportLink = within(dialog).getByRole('link', { name: /report an issue/i })
    expect(reportLink.getAttribute('href')).toMatch(/^mailto:support@careersync\.com\?/)
  })

  it('keeps Help & Support accessible name clean when the desktop sidebar is collapsed', async () => {
    renderLayout()
    await screen.findByText('available · 60/week')

    const collapseButton = screen.getByRole('button', { name: /^collapse sidebar$/i })
    await act(async () => collapseButton.click())

    const helpButton = screen.getByRole('button', { name: /^help & support$/i })
    expect(helpButton).toHaveAccessibleName('Help & Support')
  })

  it('opens HelpSupportModal from the mobile drawer footer with mailto:support@careersync.com', async () => {
    renderLayout()

    const openMenuButton = await screen.findByRole('button', { name: /open navigation menu/i })
    await act(async () => openMenuButton.click())

    const mobileDrawer = await screen.findByRole('dialog', { name: /navigation menu/i })
    const mobileHelpButton = within(mobileDrawer).getByRole('button', { name: /^help & support$/i })
    await act(async () => mobileHelpButton.click())

    const helpDialog = await screen.findByRole('dialog', { name: /help & support/i })
    const directEmail = within(helpDialog).getByRole('link', { name: /support@careersync\.com/i })
    expect(directEmail).toHaveAttribute('href', 'mailto:support@careersync.com')
  })

  it('keeps sidebar navigation mounted when a child route crashes and resets on navigation', async () => {
    render(
      <MemoryRouter initialEntries={['/student/dashboard']}>
        <DashboardLayout>
          <CrashOnDashboard />
        </DashboardLayout>
      </MemoryRouter>
    )

    // Inline error boundary renders inside <main> while sidebar & header stay intact
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Oops! Something went wrong')
    expect(alert).toHaveTextContent('Simulated dashboard crash')
    expect(screen.getByRole('navigation', { name: /primary navigation/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^help & support$/i })).toBeInTheDocument()

    // Navigating via a sidebar link resets the keyed ErrorBoundary
    const jobsLink = screen.getByRole('link', { name: /^recommended jobs$/i })
    await act(async () => jobsLink.click())

    expect(await screen.findByTestId('recovered-page')).toHaveTextContent('Loaded /jobs')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('DashboardLayout — mobile navigation wallet parity', () => {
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

  it('shows the AI Credits wallet as Unavailable on mobile during balance errors and opens CreditsDrawer with Retry', async () => {
    mockServer({
      credits: { current_credits: 42, weekly_limit: 60 },
      creditsFailures: 1,
    })
    renderLayout()

    const openMenuButton = await screen.findByRole('button', { name: /open navigation menu/i })
    await act(async () => openMenuButton.click())

    const mobileDrawer = await screen.findByRole('dialog', { name: /navigation menu/i })
    const mobileWallet = within(mobileDrawer).getByRole('button', { name: /ai credits/i })
    await waitFor(() => expect(mobileWallet).toHaveTextContent('Unavailable'))

    await act(async () => mobileWallet.click())

    expect(screen.queryByRole('dialog', { name: /navigation menu/i })).not.toBeInTheDocument()
    const creditsDialog = await screen.findByRole('dialog', { name: /ai credits/i })
    expect(creditsDialog).toHaveTextContent('Wallet service offline')

    const retry = within(creditsDialog).getByRole('button', { name: /^retry$/i })
    await act(async () => retry.click())

    await waitFor(() => expect(creditsDialog).toHaveTextContent('42'))
    expect(creditsDialog).not.toHaveTextContent('Wallet service offline')
  })

  it('shows Loading… in the mobile wallet while balance is in flight and opens CreditsDrawer', async () => {
    let resolveBalance
    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') return Promise.resolve({ data: STUDENT })
      if (url === '/api/credits/balance') {
        return new Promise((resolve) => {
          resolveBalance = resolve
        })
      }
      if (url === '/api/credits/transactions') return Promise.resolve({ data: [] })
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      return Promise.resolve({ data: {} })
    })
    renderLayout()

    const openMenuButton = await screen.findByRole('button', { name: /open navigation menu/i })
    await act(async () => openMenuButton.click())

    const mobileDrawer = await screen.findByRole('dialog', { name: /navigation menu/i })
    const mobileWallet = within(mobileDrawer).getByRole('button', { name: /ai credits/i })
    expect(mobileWallet).toHaveTextContent('Loading…')

    await act(async () => mobileWallet.click())
    expect(screen.queryByRole('dialog', { name: /navigation menu/i })).not.toBeInTheDocument()
    const creditsDialog = await screen.findByRole('dialog', { name: /ai credits/i })
    expect(creditsDialog.querySelector('.animate-pulse')).toBeInTheDocument()

    await act(async () => {
      resolveBalance({ data: { current_credits: 55, weekly_limit: 60 } })
    })
    await waitFor(() => expect(creditsDialog).toHaveTextContent('55'))
  })

  it('shows No credits yet on mobile for 404 onboarding and opens CreditsDrawer with Go to profile link', async () => {
    mockStudentServer({ creditsStatus: 404, applications: [] })
    renderLayout()

    const openMenuButton = await screen.findByRole('button', { name: /open navigation menu/i })
    await act(async () => openMenuButton.click())

    const mobileDrawer = await screen.findByRole('dialog', { name: /navigation menu/i })
    const mobileWallet = within(mobileDrawer).getByRole('button', { name: /ai credits/i })
    await waitFor(() => expect(mobileWallet).toHaveTextContent('No credits yet'))

    await act(async () => mobileWallet.click())

    expect(screen.queryByRole('dialog', { name: /navigation menu/i })).not.toBeInTheDocument()
    const creditsDialog = await screen.findByRole('dialog', { name: /ai credits/i })
    expect(creditsDialog).toHaveTextContent('No credits yet')
    const profileLink = within(creditsDialog).getByRole('link', { name: /go to profile/i })
    expect(profileLink).toHaveAttribute('href', '/student/profile')
  })
})

describe('DashboardLayout — server-backed job alert notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    sessionStorage.clear()
    localStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    seedSession(STUDENT)
    api.post.mockResolvedValue({ data: { updated: 1 } })
  })

  afterEach(() => {
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('merges unread job alerts into the bell popover, preserves unread state on open, marks individual click read, and navigates to /job/:id', async () => {
    const alerts = [
      {
        id: 41,
        job_id: 99,
        saved_search_id: 7,
        title: 'New match: Frontend Engineer',
        body: 'Acme Robotics · remote — matches "Remote React"',
        is_read: false,
      },
    ]
    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') return Promise.resolve({ data: STUDENT })
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 60, weekly_limit: 60 } })
      }
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/notifications') {
        return Promise.resolve({ data: { notifications: alerts, unread_count: 1 } })
      }
      return Promise.resolve({ data: {} })
    })

    renderLayoutWithPath('/student/dashboard')

    // Only the 1 unread job alert counts (passive Quota Available is removed)
    const bell = await screen.findByRole('button', { name: 'Notifications (1 unread)' })
    await act(async () => bell.click())

    // Opening the popover must NOT mark alerts read automatically.
    expect(api.post).not.toHaveBeenCalledWith('/api/student/notifications/read-all')
    expect(screen.getByRole('button', { name: 'Notifications (1 unread)' })).toBeInTheDocument()

    const panel = document.getElementById('notifications-panel')
    const alertRow = within(panel).getByRole('button', { name: /new match: frontend engineer/i })
    expect(alertRow).toHaveTextContent('Acme Robotics')
    expect(alertRow).toHaveClass('bg-primary-50/70')
    expect(within(panel).queryByRole('button', { name: /quota available/i })).not.toBeInTheDocument()

    await act(async () => alertRow.click())
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/api/student/notifications/41/read')
    )
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument()
    expect(screen.getByTestId('current-path')).toHaveTextContent('/job/99')
  })

  it('keeps server alerts visible with read styling after Mark read even if read-all fails', async () => {
    api.post.mockRejectedValueOnce(new Error('Network error'))
    const alerts = [
      {
        id: 51,
        job_id: 101,
        saved_search_id: 8,
        title: 'New match: Product Designer',
        body: 'Northstar · remote',
        is_read: false,
      },
      {
        id: 52,
        job_id: 102,
        saved_search_id: 8,
        title: 'New match: Staff Engineer',
        body: 'Orbit · hybrid',
        is_read: true,
      },
    ]
    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') return Promise.resolve({ data: STUDENT })
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 60, weekly_limit: 60 } })
      }
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/notifications') {
        return Promise.resolve({ data: { notifications: alerts, unread_count: 1 } })
      }
      return Promise.resolve({ data: {} })
    })

    renderLayoutWithPath('/student/dashboard')

    const bell = await screen.findByRole('button', { name: 'Notifications (1 unread)' })
    await act(async () => bell.click())

    const panel = document.getElementById('notifications-panel')
    const unreadRow = within(panel).getByRole('button', { name: /product designer/i })
    const readRow = within(panel).getByRole('button', { name: /staff engineer/i })
    expect(unreadRow).toHaveClass('bg-primary-50/70')
    expect(within(unreadRow).getByText('New match: Product Designer')).toHaveClass('font-semibold', 'text-ink')
    expect(readRow).toHaveClass('bg-transparent', 'hov-surface')
    expect(within(readRow).getByText('New match: Staff Engineer')).toHaveClass('font-normal', 'text-ink-muted')
    expect(readRow.querySelector('span[aria-hidden="true"]')).toHaveClass('bg-hairline-strong')

    const markReadBtn = within(panel).getByRole('button', { name: /mark read/i })
    await act(async () => markReadBtn.click())

    expect(api.post).toHaveBeenCalledWith('/api/student/notifications/read-all')
    expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument()
    // Rows stay visible and transition to read styling even when read-all rejects.
    expect(within(panel).queryByText('No new notifications.')).not.toBeInTheDocument()
    const afterRow = within(panel).getByRole('button', { name: /product designer/i })
    expect(afterRow).toHaveClass('bg-transparent', 'hov-surface')
    expect(within(afterRow).getByText('New match: Product Designer')).toHaveClass('font-normal', 'text-ink-muted')
    expect(afterRow.querySelector('span[aria-hidden="true"]')).toHaveClass('bg-hairline-strong')
  })

  it('does not fetch student notifications for an admin session', async () => {
    const adminUser = { id: 9, email: 'admin@example.com', role: 'admin', name: 'Admin' }
    seedSession(adminUser)
    mockStudentServer({ me: adminUser })

    renderLayoutWithPath('/admin/dashboard')

    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/api/auth/me')
    )
    const notifCalls = api.get.mock.calls.filter(([url]) => url === '/api/student/notifications')
    expect(notifCalls).toHaveLength(0)
  })

  it('renders no heading elements before <main> and keeps the topbar route label as a non-heading <p>', async () => {
    seedSession(STUDENT)
    mockStudentServer({ me: STUDENT })

    const { container } = render(
      <MemoryRouter initialEntries={['/student/applications']}>
        <DashboardLayout>
          <h1>My Applications</h1>
        </DashboardLayout>
      </MemoryRouter>
    )

    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/api/auth/me')
    )

    const main = container.querySelector('main')
    expect(main).not.toBeNull()
    const header = container.querySelector('header')
    expect(header).not.toBeNull()
    expect(getHeadingOutline(header)).toHaveLength(0)

    const topbarLabel = within(header).getByText('My Applications')
    expect(topbarLabel.tagName).toBe('P')

    const allHeadings = getHeadingOutline(container)
    expect(allHeadings.map((h) => h.tag)).toEqual(['h1'])
    expect(main.contains(allHeadings[0].element)).toBe(true)

  })

  it('exposes region semantics and aria-controls, restores focus on Escape in fallback mode, and skips focus return on /job/:id navigation', async () => {
    const alerts = [
      {
        id: 51,
        job_id: 108,
        saved_search_id: 7,
        title: 'New match: Platform Engineer',
        body: 'Orbit Systems · remote',
        is_read: false,
      },
    ]
    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') return Promise.resolve({ data: STUDENT })
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 60, weekly_limit: 60 } })
      }
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/notifications') {
        return Promise.resolve({ data: { notifications: alerts, unread_count: 1 } })
      }
      return Promise.resolve({ data: {} })
    })

    renderLayoutWithPath('/student/dashboard')

    const bell = await screen.findByRole('button', { name: 'Notifications (1 unread)' })
    expect(bell).toHaveAttribute('aria-expanded', 'false')
    expect(bell).toHaveAttribute('aria-controls', 'notifications-panel')

    const panel = document.getElementById('notifications-panel')
    expect(panel).toHaveAttribute('role', 'region')
    expect(panel).toHaveAttribute('aria-label', 'Notifications')
    expect(panel).toHaveAttribute('hidden')

    await act(async () => bell.click())
    expect(bell).toHaveAttribute('aria-expanded', 'true')
    expect(panel).not.toHaveAttribute('hidden')

    // Move focus into panel and press Escape -> closes and restores focus to bell
    const markReadBtn = within(panel).getByRole('button', { name: /mark read/i })
    markReadBtn.focus()
    expect(markReadBtn).toHaveFocus()

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(bell).toHaveAttribute('aria-expanded', 'false')
    expect(panel).toHaveAttribute('hidden')
    expect(bell).toHaveFocus()

    // Reopen and click job alert -> navigates to /job/108 without pulling focus back to bell
    await act(async () => bell.click())
    const alertRow = within(panel).getByRole('button', { name: /new match: platform engineer/i })
    alertRow.focus()
    await act(async () => alertRow.click())

    expect(screen.getByTestId('current-path')).toHaveTextContent('/job/108')
    expect(bell).toHaveAttribute('aria-expanded', 'false')
    expect(bell).not.toHaveFocus()
  })

  it('restores focus to the bell on Escape in native popover mode', async () => {
    const proto = HTMLElement.prototype
    const openPopovers = new WeakSet()
    const hadPopover = 'popover' in proto
    const origPopoverDesc = Object.getOwnPropertyDescriptor(proto, 'popover')
    const origShow = proto.showPopover
    const origHide = proto.hidePopover
    const origToggle = proto.togglePopover

    const dispatchToggle = (el, oldState, newState) => {
      const event = new Event('toggle')
      event.oldState = oldState
      event.newState = newState
      el.dispatchEvent(event)
    }

    Object.defineProperty(proto, 'popover', {
      configurable: true,
      get() {
        return this.getAttribute('popover')
      },
      set(value) {
        if (value == null) this.removeAttribute('popover')
        else this.setAttribute('popover', value)
      },
    })
    proto.showPopover = function showPopover() {
      if (openPopovers.has(this)) return
      openPopovers.add(this)
      dispatchToggle(this, 'closed', 'open')
    }
    proto.hidePopover = function hidePopover() {
      if (!openPopovers.has(this)) return
      openPopovers.delete(this)
      dispatchToggle(this, 'open', 'closed')
    }
    proto.togglePopover = function togglePopover() {
      if (openPopovers.has(this)) {
        this.hidePopover()
        return false
      }
      this.showPopover()
      return true
    }

    const onDocumentClick = (event) => {
      const trigger = event.target?.closest?.('[popovertarget]')
      if (!trigger) return
      const targetId = trigger.getAttribute('popovertarget')
      const target = targetId ? document.getElementById(targetId) : null
      target?.togglePopover?.()
    }
    document.addEventListener('click', onDocumentClick)

    try {
      mockStudentServer({ credits: { current_credits: 10, weekly_limit: 60 }, applications: [] })
      renderLayoutWithPath('/student/dashboard')

      const bell = await screen.findByRole('button', { name: 'Notifications (1 unread)' })
      const panel = document.getElementById('notifications-panel')

      expect(bell).toHaveAttribute('popovertarget', 'notifications-panel')
      expect(bell).toHaveAttribute('aria-controls', 'notifications-panel')
      expect(panel).toHaveAttribute('popover', 'auto')
      expect(panel).toHaveAttribute('role', 'region')
      expect(panel).toHaveAttribute('aria-label', 'Notifications')

      await act(async () => bell.click())
      expect(bell).toHaveAttribute('aria-expanded', 'true')

      const markReadBtn = within(panel).getByRole('button', { name: /mark read/i, hidden: true })
      markReadBtn.focus()
      expect(markReadBtn).toHaveFocus()

      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })

      expect(bell).toHaveAttribute('aria-expanded', 'false')
      expect(bell).toHaveFocus()
    } finally {
      document.removeEventListener('click', onDocumentClick)
      if (hadPopover && origPopoverDesc) {
        Object.defineProperty(proto, 'popover', origPopoverDesc)
      } else {
        delete proto.popover
      }
      if (origShow === undefined) delete proto.showPopover
      else proto.showPopover = origShow
      if (origHide === undefined) delete proto.hidePopover
      else proto.hidePopover = origHide
      if (origToggle === undefined) delete proto.togglePopover
      else proto.togglePopover = origToggle
    }
  })
})

describe('DashboardLayout — collapsed sidebar portal tooltips (WCAG 1.4.13 / 2.1.1)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    sessionStorage.clear()
    localStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    seedSession(STUDENT)
    mockServer({ credits: { current_credits: 42, weekly_limit: 60 } })
  })

  afterEach(() => {
    vi.useRealTimers()
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('reveals unclipped portaled tooltips on hover and keyboard focus for all six collapsed controls', async () => {
    renderLayout()
    await screen.findByText('available · 60/week')

    // Expanded sidebar must not render tooltips
    const expandedDashboardLink = screen.getByRole('link', { name: /^dashboard$/i })
    fireEvent.mouseEnter(expandedDashboardLink)
    fireEvent.focus(expandedDashboardLink)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    fireEvent.mouseLeave(expandedDashboardLink)
    fireEvent.blur(expandedDashboardLink)

    // Collapse the sidebar
    const collapseButton = screen.getByRole('button', { name: /^collapse sidebar$/i })
    await act(async () => collapseButton.click())

    const controls = [
      {
        el: screen.getByRole('button', { name: /^expand sidebar$/i }),
        expectedTooltip: 'Expand Sidebar',
        expectedName: 'Expand sidebar',
        described: false,
      },
      {
        el: screen.getByRole('link', { name: /^dashboard$/i }),
        expectedTooltip: 'Dashboard',
        expectedName: 'Dashboard',
        described: false,
      },
      {
        el: screen.getByRole('button', { name: /ai credits/i }),
        expectedTooltip: '42 available · 60/week',
        expectedName: 'AI Credits 42',
        described: true,
      },
      {
        el: screen.getByRole('button', { name: /^help & support$/i }),
        expectedTooltip: 'Help & Support',
        expectedName: 'Help & Support',
        described: false,
      },
      {
        el: screen.getByRole('button', { name: /^dark theme$/i }),
        expectedTooltip: 'Dark Theme',
        expectedName: 'Dark Theme',
        described: false,
      },
      {
        el: screen.getByRole('button', { name: /^logout$/i }),
        expectedTooltip: 'Logout',
        expectedName: 'Logout',
        described: false,
      },
    ]

    for (const { el, expectedTooltip, expectedName, described } of controls) {
      // Keyboard focus reveals portaled tooltip in document.body
      fireEvent.focus(el)
      const tooltip = screen.getByRole('tooltip')
      expect(tooltip).toHaveTextContent(expectedTooltip)
      expect(tooltip.parentElement).toBe(document.body)
      expect(tooltip.className).not.toMatch(/pointer-events-none/)
      expect(el).toHaveAccessibleName(expectedName)

      if (described) {
        expect(el).toHaveAttribute('aria-describedby', tooltip.id)
        expect(el).toHaveAccessibleDescription(expectedTooltip)
      } else {
        expect(el).not.toHaveAttribute('aria-describedby')
      }

      fireEvent.blur(el)
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

      // Pointer hover also reveals the tooltip
      fireEvent.mouseEnter(el)
      expect(screen.getByRole('tooltip')).toHaveTextContent(expectedTooltip)
      fireEvent.mouseLeave(el)
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    }
  })

  it('keeps a collapsed tooltip visible when hovering onto its surface and dismisses on Escape without moving focus', async () => {
    renderLayout()
    await screen.findByText('available · 60/week')

    const collapseButton = screen.getByRole('button', { name: /^collapse sidebar$/i })
    await act(async () => collapseButton.click())

    vi.useFakeTimers()

    const navLink = screen.getByRole('link', { name: /^recommended jobs$/i })
    fireEvent.mouseEnter(navLink)
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip).toHaveTextContent('Recommended Jobs')

    // Move pointer from trigger onto tooltip surface -> remains visible
    fireEvent.mouseLeave(navLink)
    act(() => {
      vi.advanceTimersByTime(50)
    })
    fireEvent.mouseEnter(tooltip)
    act(() => {
      vi.advanceTimersByTime(400)
    })
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    // Leave tooltip surface -> closes cleanly
    fireEvent.mouseLeave(tooltip)
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    vi.useRealTimers()

    // Keyboard focus + Escape dismisses tooltip while keeping focus on the control
    act(() => {
      navLink.focus()
    })
    expect(document.activeElement).toBe(navLink)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Recommended Jobs')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(navLink)
  })

  it('repositions or hides open nav tooltips when the primary navigation container scrolls', async () => {
    renderLayout()
    await screen.findByText('available · 60/week')

    const collapseButton = screen.getByRole('button', { name: /^collapse sidebar$/i })
    await act(async () => collapseButton.click())

    const nav = screen.getByRole('navigation', { name: /primary navigation/i })
    const jobsLink = screen.getByRole('link', { name: /^recommended jobs$/i })

    let linkTop = 180
    nav.getBoundingClientRect = () => ({
      top: 120,
      bottom: 420,
      left: 0,
      right: 80,
      width: 80,
      height: 300,
    })
    jobsLink.getBoundingClientRect = () => ({
      top: linkTop,
      bottom: linkTop + 36,
      left: 16,
      right: 64,
      width: 48,
      height: 36,
    })

    fireEvent.focus(jobsLink)
    const initialTop = screen.getByRole('tooltip').style.top

    // Scroll within visible nav bounds -> tooltip repositions
    linkTop = 240
    fireEvent.scroll(nav)
    expect(screen.getByRole('tooltip').style.top).not.toBe(initialTop)

    // Scroll link above nav top -> tooltip hides cleanly
    linkTop = 70
    fireEvent.scroll(nav)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })
})

describe('DashboardLayout — singular detail route active navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    sessionStorage.clear()
    localStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    seedSession(STUDENT)
    mockStudentServer({ credits: { current_credits: 42, weekly_limit: 60 } })
  })

  afterEach(() => {
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('highlights Recommended Jobs with aria-current="page" on /job/:jobId in desktop sidebar and mobile drawer', async () => {
    renderLayoutWithPath('/job/123')

    const desktopNav = await screen.findByRole('navigation', { name: /primary navigation/i })
    const desktopJobsLink = within(desktopNav).getByRole('link', { name: /^recommended jobs$/i })
    expect(desktopJobsLink).toHaveAttribute('aria-current', 'page')
    expect(within(desktopNav).getByRole('link', { name: /^learning paths$/i })).not.toHaveAttribute('aria-current')

    const openMenuButton = screen.getByRole('button', { name: /open navigation menu/i })
    await act(async () => openMenuButton.click())

    const mobileDrawer = await screen.findByRole('dialog', { name: /navigation menu/i })
    const mobileNav = within(mobileDrawer).getByRole('navigation', { name: /mobile navigation/i })
    const mobileJobsLink = within(mobileNav).getByRole('link', { name: /^recommended jobs$/i })
    expect(mobileJobsLink).toHaveAttribute('aria-current', 'page')
    expect(within(mobileNav).getByRole('link', { name: /^learning paths$/i })).not.toHaveAttribute('aria-current')
  })

  it('highlights Learning Paths with aria-current="page" on /dashboard/learning-path/:pathId in desktop sidebar and mobile drawer', async () => {
    renderLayoutWithPath('/dashboard/learning-path/45')

    const desktopNav = await screen.findByRole('navigation', { name: /primary navigation/i })
    const desktopPathsLink = within(desktopNav).getByRole('link', { name: /^learning paths$/i })
    expect(desktopPathsLink).toHaveAttribute('aria-current', 'page')
    expect(within(desktopNav).getByRole('link', { name: /^recommended jobs$/i })).not.toHaveAttribute('aria-current')

    const openMenuButton = screen.getByRole('button', { name: /open navigation menu/i })
    await act(async () => openMenuButton.click())

    const mobileDrawer = await screen.findByRole('dialog', { name: /navigation menu/i })
    const mobileNav = within(mobileDrawer).getByRole('navigation', { name: /mobile navigation/i })
    const mobilePathsLink = within(mobileNav).getByRole('link', { name: /^learning paths$/i })
    expect(mobilePathsLink).toHaveAttribute('aria-current', 'page')
    expect(within(mobileNav).getByRole('link', { name: /^recommended jobs$/i })).not.toHaveAttribute('aria-current')
  })

  it('preserves notification rows with read styling and announces read state via LiveRegion while keeping focus on Mark read', async () => {
    mockStudentServer({
      credits: { current_credits: 10, weekly_limit: 60 },
      applications: [
        { application_id: 401, job_id: 12, status: 'interviewing', job_title: 'Backend Engineer' },
      ],
    })
    renderLayoutWithPath('/student/dashboard')

    const bell = await screen.findByRole('button', { name: 'Notifications (2 unread)' })
    await act(async () => bell.click())

    const panel = document.getElementById('notifications-panel')
    expect(panel).not.toBeNull()

    const liveRegion = within(panel).getByRole('status')
    expect(liveRegion).toHaveAttribute('aria-live', 'polite')
    expect(liveRegion).toHaveTextContent('')

    const warningRow = within(panel).getByRole('button', { name: /low credits warning/i })
    const interviewRow = within(panel).getByRole('button', { name: /interview scheduled/i })
    expect(warningRow).toHaveClass('bg-primary-50/70')
    expect(within(warningRow).getByText('Low Credits Warning')).toHaveClass('font-semibold', 'text-ink')
    expect(within(warningRow).getByText(/unread notification:/i)).toHaveClass('sr-only')
    expect(warningRow.querySelector('span[aria-hidden="true"]')).toHaveClass('bg-warning')

    // Clicking an individual unread derived notice marks only that item read in state & storage.
    await act(async () => interviewRow.click())
    expect(localStorage.getItem(`notifications-seen:${STUDENT.id}`)).toBe('interviewing-status:401')
    expect(screen.getByRole('button', { name: 'Notifications (1 unread)' })).toBeInTheDocument()

    // Reopen the popover and verify mixed read/unread styling before clicking Mark read.
    await act(async () => bell.click())
    expect(within(panel).getByRole('button', { name: /low credits warning/i })).toHaveClass('bg-primary-50/70')
    const readInterviewRow = within(panel).getByRole('button', { name: /interview scheduled/i })
    expect(readInterviewRow).toHaveClass('bg-transparent', 'hov-surface')
    expect(within(readInterviewRow).getByText('Interview Scheduled')).toHaveClass('font-normal', 'text-ink-muted')
    expect(within(readInterviewRow).getByText(/read notification:/i)).toHaveClass('sr-only')
    expect(readInterviewRow.querySelector('span[aria-hidden="true"]')).toHaveClass('bg-hairline-strong')

    const markReadBtn = within(panel).getByRole('button', { name: /mark read/i })
    markReadBtn.focus()
    await act(async () => {
      fireEvent.click(markReadBtn)
      await Promise.resolve()
    })

    expect(liveRegion).toHaveTextContent('All notifications marked as read.')
    expect(markReadBtn).toHaveFocus()
    expect(within(panel).queryByText('No new notifications.')).not.toBeInTheDocument()
    const readWarningRow = within(panel).getByRole('button', { name: /low credits warning/i })
    expect(readWarningRow).toHaveClass('bg-transparent', 'hov-surface')
    expect(within(readWarningRow).getByText('Low Credits Warning')).toHaveClass('font-normal', 'text-ink-muted')
    expect(readWarningRow.querySelector('span[aria-hidden="true"]')).toHaveClass('bg-hairline-strong')

    // Repeated Mark read announces that all notifications are already read and keeps focus.
    await act(async () => {
      fireEvent.click(markReadBtn)
      await Promise.resolve()
    })
    expect(liveRegion).toHaveTextContent('All notifications are already read.')
    expect(markReadBtn).toHaveFocus()

    // Closing and reopening the panel resets the live-region message.
    await act(async () => bell.click())
    await act(async () => bell.click())
    expect(liveRegion).toHaveTextContent('')
  })
})

describe('DashboardLayout header avatar trigger', () => {
  it('routes student avatar clicks to /student/profile', async () => {
    seedSession(STUDENT)
    mockStudentServer({ me: STUDENT })

    renderLayoutWithPath('/student/dashboard')

    const avatarBtn = await screen.findByRole('button', { name: /open profile settings/i })
    await act(async () => avatarBtn.click())
    expect(screen.getByTestId('current-path')).toHaveTextContent('/student/profile')
  })

  it('routes admin avatar clicks to /admin/dashboard', async () => {
    const adminUser = { id: 9, email: 'admin@example.com', role: 'admin', name: 'Admin' }
    seedSession(adminUser)
    mockStudentServer({ me: adminUser })

    renderLayoutWithPath('/admin/users')

    const avatarBtn = await screen.findByRole('button', { name: /open admin dashboard/i })
    await act(async () => avatarBtn.click())
    expect(screen.getByTestId('current-path')).toHaveTextContent('/admin/dashboard')
  })

  it('renders a static avatar badge without a profile button for other roles', async () => {
    const employerUser = { id: 12, email: 'hr@example.com', role: 'employer', name: 'Hannah' }
    seedSession(employerUser)
    mockStudentServer({ me: employerUser })

    renderLayoutWithPath('/jobs')

    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/api/auth/me')
    )
    expect(screen.queryByRole('button', { name: /open profile settings/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /open admin dashboard/i })).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Hannah' })).toBeInTheDocument()
  })
})
