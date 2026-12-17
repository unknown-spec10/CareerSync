import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import CreditsDrawer from './CreditsDrawer'

vi.mock('../api/api', () => ({
  default: {
    get: vi.fn(),
  },
}))

import api from '../api/api'

const INITIAL_TX = [
  {
    id: 1,
    transaction_type: 'refill',
    activity_type: 'weekly_refill',
    amount: 60,
    created_at: '2026-12-10T09:00:00Z',
  },
]

const UPDATED_TX = [
  {
    id: 2,
    transaction_type: 'spend',
    activity_type: 'full_interview',
    amount: -10,
    created_at: '2026-12-15T12:00:00Z',
  },
  ...INITIAL_TX,
]

function renderDrawer(props) {
  return render(
    <MemoryRouter>
      <CreditsDrawer
        isOpen
        onClose={vi.fn()}
        credits={{
          current_credits: 60,
          weekly_limit: 60,
          is_premium: false,
          usage_today: { credits: 0 },
        }}
        creditsError={null}
        creditsLoading={false}
        onRetry={vi.fn()}
        {...props}
      />
    </MemoryRouter>
  )
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('CreditsDrawer — live activity synchronization', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('requests only 4 preview rows instead of 50 when opened and omits demo label for live Pro subscribers', async () => {
    api.get.mockResolvedValue({ data: INITIAL_TX })

    renderDrawer({
      credits: {
        current_credits: 300,
        weekly_limit: 300,
        is_premium: true,
        demo_switching_enabled: false,
        next_refill_days: 5,
        next_refill_hours: 3,
      },
    })

    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/api/credits/transactions', {
        params: { limit: 4 },
        cacheFor: 0,
      })
    )
    expect(screen.getByText('Practice Pro')).toBeInTheDocument()
    expect(screen.queryByText('Practice Pro (demo)')).not.toBeInTheDocument()
  })

  it('refreshes recent activity in the background when credits balance changes while open without blanking rows', async () => {
    const secondRead = createDeferred()
    api.get
      .mockResolvedValueOnce({ data: INITIAL_TX })
      .mockReturnValueOnce(secondRead.promise)

    const { rerender } = renderDrawer()

    expect(await screen.findByText('Weekly Refill')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(1)

    // Balance changes while drawer stays open (e.g. tab visibilitychange or spend)
    rerender(
      <MemoryRouter>
        <CreditsDrawer
          isOpen
          onClose={vi.fn()}
          credits={{
            current_credits: 50,
            weekly_limit: 60,
            is_premium: false,
            usage_today: { credits: 10 },
          }}
          creditsError={null}
          creditsLoading={false}
          onRetry={vi.fn()}
        />
      </MemoryRouter>
    )

    // Existing row stays visible (no skeleton blanking) and subtle refreshing status appears
    expect(screen.getByText('Weekly Refill')).toBeInTheDocument()
    expect(screen.getByText('Refreshing…')).toBeInTheDocument()
    expect(screen.queryByText('Loading recent credit activity...')).not.toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(2)

    await act(async () => {
      secondRead.resolve({ data: UPDATED_TX })
    })

    expect(await screen.findByText('Full Interview')).toBeInTheDocument()
    expect(screen.getByText('Weekly Refill')).toBeInTheDocument()
    expect(screen.queryByText('Refreshing…')).not.toBeInTheDocument()
  })

  it('does not refetch transactions when credits revalidates with identical primitive values', async () => {
    api.get.mockResolvedValue({ data: INITIAL_TX })

    const { rerender } = renderDrawer()
    expect(await screen.findByText('Weekly Refill')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(1)

    // New object reference with identical balance, weekly_limit, is_premium, and usage_today.credits
    rerender(
      <MemoryRouter>
        <CreditsDrawer
          isOpen
          onClose={vi.fn()}
          credits={{
            current_credits: 60,
            weekly_limit: 60,
            is_premium: false,
            usage_today: { credits: 0 },
            next_refill_hours: 3,
          }}
          creditsError={null}
          creditsLoading={false}
          onRetry={vi.fn()}
        />
      </MemoryRouter>
    )

    // Give React effects a tick to confirm no duplicate request fired
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.get).toHaveBeenCalledTimes(1)
  })

  it('ignores stale in-flight transaction responses that resolve out of order', async () => {
    const firstRead = createDeferred()
    const secondRead = createDeferred()
    api.get
      .mockReturnValueOnce(firstRead.promise)
      .mockReturnValueOnce(secondRead.promise)

    const { rerender } = renderDrawer()
    expect(api.get).toHaveBeenCalledTimes(1)

    // Before first read finishes, credits changes and triggers second read
    rerender(
      <MemoryRouter>
        <CreditsDrawer
          isOpen
          onClose={vi.fn()}
          credits={{
            current_credits: 300,
            weekly_limit: 300,
            is_premium: true,
            usage_today: { credits: 0 },
          }}
          creditsError={null}
          creditsLoading={false}
          onRetry={vi.fn()}
        />
      </MemoryRouter>
    )
    expect(api.get).toHaveBeenCalledTimes(2)

    // Second (latest) read resolves first
    await act(async () => {
      secondRead.resolve({ data: UPDATED_TX })
    })
    expect(await screen.findByText('Full Interview')).toBeInTheDocument()

    // First (stale) read resolves later and must NOT overwrite newer rows
    await act(async () => {
      firstRead.resolve({ data: INITIAL_TX })
    })
    expect(screen.getByText('Full Interview')).toBeInTheDocument()
    expect(screen.getByText('Weekly Refill')).toBeInTheDocument()
  })

  it('supports manual refresh via the compact button next to Recent activity', async () => {
    api.get
      .mockResolvedValueOnce({ data: INITIAL_TX })
      .mockResolvedValueOnce({ data: UPDATED_TX })

    renderDrawer()
    expect(await screen.findByText('Weekly Refill')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(1)

    const refreshButton = screen.getByRole('button', { name: /refresh recent activity/i })
    await act(async () => {
      refreshButton.click()
    })

    expect(await screen.findByText('Full Interview')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(api.get).toHaveBeenLastCalledWith('/api/credits/transactions', {
      params: { limit: 4 },
      cacheFor: 0,
    })
  })

  it('shows inline error with Retry if a refresh fails while preserving previously loaded rows', async () => {
    api.get
      .mockResolvedValueOnce({ data: INITIAL_TX })
      .mockRejectedValueOnce({ response: { status: 500, data: { detail: 'Ledger offline' } } })
      .mockResolvedValueOnce({ data: UPDATED_TX })

    renderDrawer()
    expect(await screen.findByText('Weekly Refill')).toBeInTheDocument()

    const refreshButton = screen.getByRole('button', { name: /refresh recent activity/i })
    await act(async () => {
      refreshButton.click()
    })

    expect(await screen.findByText('Ledger offline')).toBeInTheDocument()
    // Existing rows stay visible instead of disappearing
    expect(screen.getByText('Weekly Refill')).toBeInTheDocument()

    const retryButton = screen.getByRole('button', { name: /^retry$/i })
    await act(async () => {
      retryButton.click()
    })

    await waitFor(() => expect(screen.getByText('Full Interview')).toBeInTheDocument())
    expect(screen.queryByText('Ledger offline')).not.toBeInTheDocument()
  })
})
