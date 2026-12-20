import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import UpgradePage from './UpgradePage'
import { expectSequentialHeadings } from '../../../test/headingOrder'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

import api from '../../../shared/api/api'

function renderUpgrade() {
  return render(
    <MemoryRouter>
      <UpgradePage />
    </MemoryRouter>
  )
}

describe('UpgradePage — honest plan surface', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    api.get.mockResolvedValue({ data: { is_premium: false, current_credits: 60 } })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('states that switching plans is a demo action with no payment', async () => {
    renderUpgrade()

    await screen.findByText(/60 weekly practice credits/i)
    expect(
      screen.getByText(/switching plans is instant and takes no payment/i)
    ).toBeInTheDocument()
    expect(screen.getByText(/no card details are collected/i)).toBeInTheDocument()
  })

  it('does not advertise an enterprise tier or a sales path that does not exist', async () => {
    renderUpgrade()

    await screen.findByText(/60 weekly practice credits/i)
    expect(screen.queryByRole('button', { name: /contact sales/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/enterprise/i)).not.toBeInTheDocument()
  })

  it('does not list features the backend does not implement', async () => {
    renderUpgrade()

    await screen.findByText(/60 weekly practice credits/i)
    // Coding-question evaluation and micro-practice sessions were removed from
    // the backend; the pricing copy must not sell them.
    expect(screen.queryByText(/coding question/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/micro-session/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/priority llm/i)).not.toBeInTheDocument()
  })

  it('wires Pro activation to the live endpoint and reports the returned allowance', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({
      data: { is_premium: true, current_credits: 250, weekly_limit: 250 },
    })
    renderUpgrade()

    await user.click(await screen.findByRole('button', { name: /activate pro \(demo\)/i }))

    expect(api.post).toHaveBeenCalledWith('/api/credits/upgrade')
    // The amount comes from the response, not from a hardcoded string: a
    // response of 250 must never be reported as the old 300.
    expect(
      await screen.findByText(/pro plan activated \(demo\)\. weekly credits refilled to 250/i)
    ).toBeInTheDocument()
    expect(screen.queryByText(/weekly credits refilled to 300/i)).not.toBeInTheDocument()
  })

  it('invalidates the shared credits cache so the layout wallet picks up the new plan', async () => {
    const user = userEvent.setup()
    // First read: free. The read issued after invalidate: pro.
    api.get
      .mockResolvedValueOnce({ data: { is_premium: false, current_credits: 60 } })
      .mockResolvedValue({ data: { is_premium: true, current_credits: 300, weekly_limit: 300 } })
    api.post.mockResolvedValueOnce({
      data: { is_premium: true, current_credits: 300, weekly_limit: 300 },
    })
    renderUpgrade()

    await user.click(await screen.findByRole('button', { name: /activate pro \(demo\)/i }))

    const balanceReads = () =>
      api.get.mock.calls.filter(([url]) => url === '/api/credits/balance').length
    // invalidate('credits') revalidates the shared entry for every consumer.
    await waitFor(() => expect(balanceReads()).toBe(2))
    // The page itself renders the revalidated plan, not a stale snapshot.
    expect(await screen.findByRole('button', { name: /pro plan activated/i })).toBeInTheDocument()
  })

  it('shows a rejected upgrade exactly once and clears the processing state', async () => {
    const user = userEvent.setup()
    let rejectPost
    api.post.mockReturnValueOnce(new Promise((_, reject) => { rejectPost = reject }))
    renderUpgrade()

    const activate = await screen.findByRole('button', { name: /activate pro \(demo\)/i })
    await user.click(activate)
    expect(activate).toBeDisabled()
    expect(activate).toHaveAttribute('aria-busy', 'true')

    await act(async () => {
      rejectPost({
        response: { status: 402, data: { detail: 'Upgrade unavailable in this demo' } },
      })
      await Promise.resolve()
    })

    // The 402 detail is the only channel for this failure — one toast, no
    // duplicate inline copy — and the button comes back from processing.
    const notice = await screen.findByText('Upgrade unavailable in this demo')
    expect(screen.getAllByText('Upgrade unavailable in this demo')).toHaveLength(1)
    expect(notice.closest('.toast-item')).not.toBeNull()
    expect(activate).toBeEnabled()
    expect(activate).toHaveAttribute('aria-busy', 'false')
  })

  it('discloses the 20-credit daily usage cap for both plans', async () => {
    renderUpgrade()

    const caps = await screen.findAllByText(/20-credit daily usage cap/i)
    expect(caps).toHaveLength(2)
  })

  it('requires explicit ConfirmDialog confirmation showing exact forfeited credits before downgrading', async () => {
    const user = userEvent.setup()
    api.get
      .mockResolvedValueOnce({ data: { is_premium: true, current_credits: 240, weekly_limit: 300 } })
      .mockResolvedValue({ data: { is_premium: false, current_credits: 60, weekly_limit: 60 } })
    api.post.mockResolvedValueOnce({
      data: { is_premium: false, current_credits: 60, weekly_limit: 60 },
    })
    renderUpgrade()

    const switchBtn = await screen.findByRole('button', { name: /switch to free tier/i })
    await user.click(switchBtn)

    // Clicking Switch to Free Tier must NOT downgrade immediately.
    expect(api.post).not.toHaveBeenCalled()

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Switch to Free Student?')
    expect(dialog).toHaveTextContent(/caps your balance at 60 credits/i)
    expect(dialog).toHaveTextContent(/you will immediately lose 180 credits \(from 240 to 60\)/i)

    // Cancelling leaves the plan unchanged and never posts.
    await user.click(screen.getByRole('button', { name: /keep practice pro/i }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalled()

    // Re-opening and confirming calls POST /api/credits/downgrade.
    await user.click(switchBtn)
    await screen.findByRole('dialog')
    await user.click(screen.getByRole('button', { name: /confirm downgrade/i }))

    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/credits/downgrade'))
    expect(await screen.findByText(/switched back to the free tier \(demo\)/i)).toBeInTheDocument()
  })

  it('renders a 2-column loading skeleton inside max-w-4xl while loading', () => {
    api.get.mockReturnValueOnce(new Promise(() => {}))
    renderUpgrade()

    const skeleton = screen.getByTestId('upgrade-loading-skeleton')
    expect(skeleton).toHaveClass('lg:grid-cols-2', 'max-w-4xl')
    expect(skeleton.children).toHaveLength(2)
  })

  it('de-emphasizes the Free Tier card with an opaque sunken surface instead of opacity for Pro users', async () => {
    api.get.mockResolvedValueOnce({ data: { is_premium: true, current_credits: 300, weekly_limit: 300 } })
    renderUpgrade()

    const freeHeading = await screen.findByRole('heading', { name: /free student/i })
    const freeCard = freeHeading.closest('.surface-card')
    expect(freeCard).not.toBeNull()
    expect(freeCard).toHaveClass('bg-surface-sunken', 'shadow-none')
    expect(freeCard.className).not.toMatch(/\b(?:dark:)?opacity-\d+\b/)
  })

  it('keeps the Free Tier card raised and opaque when Free Tier is the active plan', async () => {
    renderUpgrade()

    const freeHeading = await screen.findByRole('heading', { name: /free student/i })
    const freeCard = freeHeading.closest('.surface-card')
    expect(freeCard).not.toBeNull()
    expect(freeCard).not.toHaveClass('bg-surface-sunken', 'shadow-none')
    expect(freeCard.className).not.toMatch(/\b(?:dark:)?opacity-\d+\b/)
  })

  it('maintains sequential heading levels from h1 hero to h2 plan cards', async () => {
    const { container } = renderUpgrade()
    await screen.findByRole('heading', { level: 2, name: /free student/i })
    const outline = expectSequentialHeadings(container)
    expect(outline.some((h) => h.level === 2 && h.text === 'Practice Pro')).toBe(true)
  })

  it('renders an onboarding banner and profile links without Current Plan badges when GET /api/credits/balance returns HTTP 404', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 404, data: { detail: 'Applicant profile not found' } },
    })

    const { container } = renderUpgrade()

    expect(
      await screen.findByRole('heading', { level: 2, name: /set up your profile to activate credits/i })
    ).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(/applicant profile not found/i)).not.toBeInTheDocument()

    // Both plan cards remain visible and readable, but neither claims Current Plan.
    expect(screen.getByRole('heading', { level: 2, name: /free student/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: /practice pro/i })).toBeInTheDocument()
    expect(screen.queryByText(/current plan/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /activate pro \(demo\)/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /current active plan/i })).not.toBeInTheDocument()

    // Banner and both plan cards link directly to /student/profile.
    const goToProfile = screen.getByRole('link', { name: /go to profile/i })
    expect(goToProfile).toHaveAttribute('href', '/student/profile')
    expect(screen.getByRole('link', { name: /^upload resume to unlock$/i })).toHaveAttribute(
      'href',
      '/student/profile'
    )
    expect(screen.getByRole('link', { name: /^upload resume to unlock pro$/i })).toHaveAttribute(
      'href',
      '/student/profile'
    )

    expect(api.post).not.toHaveBeenCalled()
    expectSequentialHeadings(container)
  })

  it('renders an inline error alert with a working Retry button on HTTP 500', async () => {
    const user = userEvent.setup()
    api.get
      .mockRejectedValueOnce({
        response: { status: 500, data: { detail: 'Credit service unavailable' } },
      })
      .mockResolvedValueOnce({ data: { is_premium: false, current_credits: 60 } })

    renderUpgrade()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/could not load your credit account/i)
    expect(alert).toHaveTextContent('Credit service unavailable')
    expect(screen.queryByText(/set up your profile to activate credits/i)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /^retry$/i }))

    expect(await screen.findByRole('button', { name: /activate pro \(demo\)/i })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('displays the quota status summary bar with tier, daily usage, reset time, and weekly refill date', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        is_premium: true,
        current_credits: 40,
        weekly_limit: 300,
        daily_reset_at: '2026-12-21T00:00:00Z',
        next_refill_at: '2026-12-27T18:00:00Z',
        usage_today: { credits: 20 },
        limits: { max_daily_credits: 20 },
      },
    })
    renderUpgrade()

    const summary = await screen.findByRole('region', { name: /current quota status/i })
    expect(summary).toHaveTextContent(/practice pro/i)
    expect(summary).toHaveTextContent(/40 credits available/i)
    expect(summary).toHaveTextContent(/20 \/ 20 credits today/i)
    expect(summary).toHaveTextContent(/daily reset/i)
    expect(summary).toHaveTextContent(/weekly refill/i)
  })
})
