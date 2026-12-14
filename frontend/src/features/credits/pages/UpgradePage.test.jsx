import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import UpgradePage from './UpgradePage'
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

  it('renders a 2-column loading skeleton inside max-w-4xl while loading', () => {
    api.get.mockReturnValueOnce(new Promise(() => {}))
    renderUpgrade()

    const skeleton = screen.getByTestId('upgrade-loading-skeleton')
    expect(skeleton).toHaveClass('lg:grid-cols-2', 'max-w-4xl')
    expect(skeleton.children).toHaveLength(2)
  })

  it('discloses daily usage caps on both plan cards and reflects server-returned limits', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        is_premium: true,
        current_credits: 300,
        weekly_limit: 300,
        limits: { max_daily_credits: 60 },
      },
    })
    renderUpgrade()

    expect(await screen.findByText(/20-credit daily usage cap/i)).toBeInTheDocument()
    expect(screen.getByText(/60-credit daily usage cap/i)).toBeInTheDocument()
  })

  it('opens a destructive confirmation modal showing exact credit forfeiture and does not downgrade when cancelled', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({
      data: {
        is_premium: true,
        current_credits: 300,
        weekly_limit: 300,
        limits: { max_daily_credits: 60 },
      },
    })
    renderUpgrade()

    await user.click(await screen.findByRole('button', { name: /switch to free tier/i }))

    expect(api.post).not.toHaveBeenCalled()
    expect(await screen.findByRole('heading', { name: /switch to free student\?/i })).toBeInTheDocument()
    expect(
      screen.getByText(
        /switching to free student caps your balance at 60 credits\. you will immediately lose 240 credits \(from 300 to 60\) and your daily usage limit will drop from 60 to 20 credits per day\./i
      )
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /keep practice pro/i }))
    expect(api.post).not.toHaveBeenCalled()
    expect(screen.queryByRole('heading', { name: /switch to free student\?/i })).not.toBeInTheDocument()
  })

  it('downgrades and invalidates credits cache only after confirming in the modal', async () => {
    const user = userEvent.setup()
    api.get
      .mockResolvedValueOnce({
        data: {
          is_premium: true,
          current_credits: 300,
          weekly_limit: 300,
          limits: { max_daily_credits: 60 },
        },
      })
      .mockResolvedValue({
        data: {
          is_premium: false,
          current_credits: 60,
          weekly_limit: 60,
          limits: { max_daily_credits: 20 },
        },
      })
    api.post.mockResolvedValueOnce({
      data: {
        is_premium: false,
        current_credits: 60,
        weekly_limit: 60,
        limits: { max_daily_credits: 20 },
      },
    })
    renderUpgrade()

    await user.click(await screen.findByRole('button', { name: /switch to free tier/i }))
    await user.click(await screen.findByRole('button', { name: /confirm downgrade/i }))

    expect(api.post).toHaveBeenCalledWith('/api/credits/downgrade')
    expect(await screen.findByText(/switched back to the free tier \(demo\)\./i)).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: /switch to free student\?/i })).not.toBeInTheDocument()
    )
    expect(await screen.findByRole('button', { name: /current active plan/i })).toBeInTheDocument()
  })

  it('shows 0 credits lost when downgrading with a balance at or below 60', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({
      data: {
        is_premium: true,
        current_credits: 45,
        weekly_limit: 300,
        limits: { max_daily_credits: 60 },
      },
    })
    renderUpgrade()

    await user.click(await screen.findByRole('button', { name: /switch to free tier/i }))

    expect(
      await screen.findByText(/you will lose 0 credits \(your current balance of 45 credits will stay the same\)/i)
    ).toBeInTheDocument()
  })
})
