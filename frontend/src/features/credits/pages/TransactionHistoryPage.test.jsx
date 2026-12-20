import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import TransactionHistoryPage from './TransactionHistoryPage'
import { expectSequentialHeadings } from '../../../test/headingOrder'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

import api from '../../../shared/api/api'

const transactions = [
  {
    id: 1,
    transaction_type: 'spend',
    amount: 5,
    balance_after: 55,
    activity_type: 'full_interview',
    description: 'Full interview practice',
    created_at: '2026-10-01T10:00:00Z',
  },
  {
    id: 2,
    transaction_type: 'refill',
    amount: 20,
    balance_after: 75,
    activity_type: 'weekly_refill',
    created_at: '2026-10-02T10:00:00Z',
  },
  {
    id: 3,
    transaction_type: 'bonus',
    amount: 10,
    balance_after: 85,
    activity_type: 'improvement_bonus',
    created_at: '2026-10-03T10:00:00Z',
  },
]

const renderPage = () =>
  render(
    <MemoryRouter>
      <TransactionHistoryPage />
    </MemoryRouter>
  )

describe('TransactionHistoryPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('renders the loading skeleton, then rows from GET /api/credits/transactions', async () => {
    let resolveTransactions
    api.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTransactions = resolve
        })
    )

    const { container } = renderPage()

    // Loading skeleton: no heading/rows yet, pulse placeholders only.
    expect(container.querySelector('.animate-pulse')).not.toBeNull()
    expect(screen.queryByText('Credit Transaction History')).not.toBeInTheDocument()

    await act(async () => {
      resolveTransactions({ data: transactions })
    })

    expect(await screen.findByText('Credit Transaction History')).toBeInTheDocument()
    expect(screen.getByText('Full Interview')).toBeInTheDocument()
    expect(screen.getByText('Weekly Refill')).toBeInTheDocument()
    expect(screen.getByText('Improvement Bonus')).toBeInTheDocument()
    expect(screen.queryByText('No transactions found')).not.toBeInTheDocument()
    // The page issues a bare GET with no pagination/filter params.
    expect(api.get).toHaveBeenCalledWith('/api/credits/transactions')
  })

  it('shows the alert card, not the empty state, when the request fails', async () => {
    api.get.mockRejectedValue({
      response: { status: 500, data: { detail: 'Credit ledger unavailable' } },
    })

    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/could not load your credit history/i)
    expect(alert).toHaveTextContent('Credit ledger unavailable')
    expect(within(alert).getByRole('button', { name: /^retry$/i })).toBeInTheDocument()

    // A failed read must never be presented as "you have no transactions",
    // and the summary card must not be derived from the failed payload.
    expect(screen.queryByText('No transactions found')).not.toBeInTheDocument()
    expect(screen.queryByText('Summary')).not.toBeInTheDocument()
    // A 500 is an incident: the inline alert is the user's copy, the console
    // error is the operator's trace. Both are allowed.
    expect(console.error).toHaveBeenCalled()
  })

  it('renders the onboarding empty state with a Go to profile link on HTTP 404 without alerts or filters', async () => {
    api.get.mockRejectedValue({
      response: { status: 404, data: { detail: 'Applicant profile not found' } },
    })

    renderPage()

    expect(await screen.findByText('No credit history yet')).toBeInTheDocument()
    const profileLink = screen.getByRole('link', { name: /go to profile/i })
    expect(profileLink).toHaveAttribute('href', '/student/profile')

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(/applicant profile not found/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^retry$/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^refresh$/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^all$/i })).not.toBeInTheDocument()
    expect(screen.queryByText('No transactions found')).not.toBeInTheDocument()
    expect(screen.queryByText('Summary')).not.toBeInTheDocument()
    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('logs a handled non-404 4xx at warn, not error, while keeping the inline alert', async () => {
    api.get.mockRejectedValue({
      response: { status: 400, data: { detail: 'Invalid credit history request' } },
    })

    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Invalid credit history request')
    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalled()
  })

  it('does not report an aborted read as an error', async () => {
    api.get.mockRejectedValue(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' }))

    renderPage()

    await screen.findByRole('alert')
    expect(console.error).not.toHaveBeenCalled()
  })

  it('re-issues the request when Retry is clicked and then shows the rows', async () => {
    const user = userEvent.setup()
    api.get.mockRejectedValueOnce(new Error('network down'))
    api.get.mockResolvedValueOnce({ data: [transactions[0]] })

    renderPage()
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: /^retry$/i }))

    expect(await screen.findByText('Full Interview')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  it('re-fetches the mounted page through the Refresh control', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce({ data: [transactions[0]] })
    api.get.mockResolvedValueOnce({ data: [transactions[1]] })

    renderPage()
    await screen.findByText('Full Interview')

    await user.click(screen.getByRole('button', { name: /^refresh$/i }))

    expect(await screen.findByText('Weekly Refill')).toBeInTheDocument()
    expect(screen.queryByText('Full Interview')).not.toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  it('renders the genuine empty state for a successful empty response', async () => {
    api.get.mockResolvedValue({ data: [] })

    renderPage()

    expect(await screen.findByText('No transactions found')).toBeInTheDocument()
    expect(screen.getByText('Credit Transaction History')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    // Nothing to summarise, so the summary card is absent.
    expect(screen.queryByText('Summary')).not.toBeInTheDocument()
  })

  it('renders signed amounts, activity labels, balances, and the summary totals', async () => {
    api.get.mockResolvedValue({ data: transactions })

    renderPage()
    await screen.findByText('Full Interview')

    expect(screen.getByText('-5')).toBeInTheDocument()
    expect(screen.getByText('+20')).toBeInTheDocument()
    expect(screen.getByText('+10')).toBeInTheDocument()
    expect(screen.getByText('Balance: 55')).toBeInTheDocument()
    expect(screen.getByText('Balance: 75')).toBeInTheDocument()
    expect(screen.getByText('Balance: 85')).toBeInTheDocument()

    // NOTE: the page does not read a server-provided summary payload — the
    // "Summary" card is derived client-side from this same transaction array,
    // so the derived totals are what can honestly be asserted here.
    const spent = screen.getByText('Total Spent').parentElement
    const refilled = screen.getByText('Total Refilled').parentElement
    const bonuses = screen.getByText('Total Bonuses').parentElement
    expect(within(spent).getByText('5')).toBeInTheDocument()
    expect(within(refilled).getByText('20')).toBeInTheDocument()
    expect(within(bonuses).getByText('10')).toBeInTheDocument()
  })

  it('renders negative bonus amounts with their real sign and debit colour', async () => {
    // The ledger stores these as -1 and -100; the old UI showed +1/+100 in green.
    api.get.mockResolvedValue({
      data: [
        {
          id: 4,
          transaction_type: 'bonus',
          amount: -1,
          balance_after: 84,
          activity_type: 'admin_adjustment',
          created_at: '2026-10-04T10:00:00Z',
        },
        {
          id: 5,
          transaction_type: 'bonus',
          amount: -100,
          balance_after: 84,
          activity_type: 'admin_adjustment',
          created_at: '2026-10-05T10:00:00Z',
        },
        transactions[2], // +10 bonus stays a credit
      ],
    })

    renderPage()
    await screen.findByText('Credit Transaction History')

    expect(screen.getByText('-1')).toBeInTheDocument()
    expect(screen.getByText('-100')).toBeInTheDocument()
    expect(screen.getByText('+10')).toBeInTheDocument()
    expect(screen.queryByText('+1')).not.toBeInTheDocument()
    expect(screen.queryByText('+100')).not.toBeInTheDocument()

    const amountClass = (text) => screen.getByText(text).className
    expect(amountClass('-1')).toContain('text-error-ink')
    expect(amountClass('-100')).toContain('text-error-ink')
    expect(amountClass('+10')).toContain('text-success-ink')

    // Summary uses the same signed amounts as the rows, so a negative bonus
    // reduces the bonus total rather than being silently flipped positive.
    const bonuses = screen.getByText('Total Bonuses').parentElement
    expect(within(bonuses).getByText('-91')).toBeInTheDocument()
  })

  it('renders transaction descriptions and omits null, empty, or whitespace descriptions', async () => {
    api.get.mockResolvedValue({
      data: [
        {
          id: 10,
          transaction_type: 'refund',
          amount: 10,
          balance_after: 300,
          activity_type: 'refund',
          description: 'Refund: Full interview failed after being charged',
          created_at: '2026-12-14T14:15:00Z',
        },
        {
          id: 11,
          transaction_type: 'bonus',
          amount: 240,
          balance_after: 290,
          activity_type: 'bonus_credits',
          description: null,
          created_at: '2026-12-13T16:40:00Z',
        },
        {
          id: 12,
          transaction_type: 'spend',
          amount: -5,
          balance_after: 50,
          activity_type: 'recommendation_refresh',
          description: '   ',
          created_at: '2026-12-12T11:05:00Z',
        },
      ],
    })

    const { container } = renderPage()
    await screen.findByText('Credit Refund')

    expect(
      screen.getByText('Refund: Full interview failed after being charged')
    ).toBeInTheDocument()

    // Only the first row should render a description element (.mt-1)
    const descriptionNodes = container.querySelectorAll('.app-reveal .mt-1')
    expect(descriptionNodes).toHaveLength(1)
    expect(descriptionNodes[0]).toHaveTextContent(
      'Refund: Full interview failed after being charged'
    )
  })

  it('filters by Refund and resets via Clear filter when no matching rows exist', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValue({
      data: [
        ...transactions,
        {
          id: 20,
          transaction_type: 'refund',
          amount: 10,
          balance_after: 95,
          activity_type: 'refund',
          description: 'Refund: Full interview failed after being charged',
          created_at: '2026-10-04T10:00:00Z',
        },
      ],
    })

    renderPage()
    await screen.findByText('Credit Refund')

    const refundPill = screen.getByRole('button', { name: /^refund$/i })
    await user.click(refundPill)

    expect(screen.getByText('Credit Refund')).toBeInTheDocument()
    expect(screen.queryByText('Full Interview')).not.toBeInTheDocument()
    expect(screen.queryByText('Weekly Refill')).not.toBeInTheDocument()

    // Clicking All restores all rows
    await user.click(screen.getByRole('button', { name: /^all$/i }))
    expect(screen.getByText('Full Interview')).toBeInTheDocument()
    expect(screen.getByText('Credit Refund')).toBeInTheDocument()
  })

  it('shows Clear filter when filtering by Refund with no refunds and resets to All', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValue({ data: transactions })

    renderPage()
    await screen.findByText('Full Interview')

    await user.click(screen.getByRole('button', { name: /^refund$/i }))

    expect(screen.getByText('No transactions found')).toBeInTheDocument()
    const clearButton = screen.getByRole('button', { name: /^clear filter$/i })
    expect(clearButton).toBeInTheDocument()

    await user.click(clearButton)

    expect(screen.getByText('Full Interview')).toBeInTheDocument()
    expect(screen.queryByText('No transactions found')).not.toBeInTheDocument()
  })

  it('maps live activity keys, unknown snake-case keys, and null activity types to readable labels', async () => {
    api.get.mockResolvedValue({
      data: [
        {
          id: 30,
          transaction_type: 'bonus',
          amount: 240,
          balance_after: 300,
          activity_type: 'bonus_credits',
          description: 'Upgraded to Pro: Instantly refilled to 300 credits',
          created_at: '2026-12-13T16:40:00Z',
        },
        {
          id: 31,
          transaction_type: 'spend',
          amount: -5,
          balance_after: 60,
          activity_type: 'recommendation_refresh',
          description: 'Bypassed recommendations cooldown (charged 5 credits)',
          created_at: '2026-12-12T11:05:00Z',
        },
        {
          id: 32,
          transaction_type: 'refund',
          amount: 10,
          balance_after: 70,
          activity_type: 'refund',
          description: 'Refund: Full interview failed after being charged',
          created_at: '2026-12-14T14:15:00Z',
        },
        {
          id: 33,
          transaction_type: 'bonus',
          amount: 15,
          balance_after: 85,
          activity_type: 'custom_promo_grant',
          description: null,
          created_at: '2026-12-15T10:00:00Z',
        },
        {
          id: 34,
          transaction_type: 'bonus',
          amount: 5,
          balance_after: 90,
          activity_type: null,
          description: null,
          created_at: '2026-12-15T11:00:00Z',
        },
      ],
    })

    renderPage()

    expect(await screen.findByText('Bonus Credits')).toBeInTheDocument()
    expect(screen.getByText('Recommendation Refresh')).toBeInTheDocument()
    expect(screen.getByText('Credit Refund')).toBeInTheDocument()
    expect(screen.getByText('Custom Promo Grant')).toBeInTheDocument()
    expect(screen.getByText('Activity')).toBeInTheDocument()

    expect(
      screen.getByText('Upgraded to Pro: Instantly refilled to 300 credits')
    ).toBeInTheDocument()
    expect(
      screen.getByText('Bypassed recommendations cooldown (charged 5 credits)')
    ).toBeInTheDocument()

    // Refund row icon badge uses success token styling
    const refundRow = screen.getByText('Credit Refund').closest('.app-reveal')
    const refundBadge = refundRow.querySelector('.rounded-card')
    expect(refundBadge.className).toContain('text-success-ink')
    expect(refundBadge.className).toContain('bg-success/10')
  })

  it('maintains sequential heading levels from h1 title to h2 Summary section', async () => {
    api.get.mockResolvedValue({ data: transactions })
    const { container } = renderPage()

    await screen.findByRole('heading', { level: 2, name: 'Summary' })
    expectSequentialHeadings(container)
  })
})
