import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import TransactionHistoryPage from './TransactionHistoryPage'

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

  it('logs a handled 404 at warn, not error, while keeping the inline alert', async () => {
    api.get.mockRejectedValue({
      response: { status: 404, data: { detail: 'No ledger for this applicant yet' } },
    })

    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('No ledger for this applicant yet')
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
})
