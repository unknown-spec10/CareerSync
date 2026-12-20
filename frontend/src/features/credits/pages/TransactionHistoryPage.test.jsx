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
    receipt_url: null,
  },
  {
    id: 2,
    transaction_type: 'refill',
    amount: 20,
    balance_after: 75,
    activity_type: 'weekly_refill',
    created_at: '2026-10-02T10:00:00Z',
    receipt_url: 'https://invoice.stripe.com/i/in_test_2',
  },
  {
    id: 3,
    transaction_type: 'bonus',
    amount: 10,
    balance_after: 85,
    activity_type: 'improvement_bonus',
    created_at: '2026-10-03T10:00:00Z',
    receipt_url: null,
  },
]

function ledgerResponse(items, overrides = {}) {
  const summary = overrides.summary ?? {
    total_spent: items
      .filter((tx) => tx.transaction_type === 'spend')
      .reduce((sum, tx) => sum + Math.abs(tx.amount), 0),
    total_refilled: items
      .filter((tx) => tx.transaction_type === 'refill')
      .reduce((sum, tx) => sum + tx.amount, 0),
    total_bonuses: items
      .filter((tx) => tx.transaction_type === 'bonus')
      .reduce((sum, tx) => sum + tx.amount, 0),
    total_refunded: items
      .filter((tx) => tx.transaction_type === 'refund')
      .reduce((sum, tx) => sum + tx.amount, 0),
  }
  return {
    data: {
      items,
      total_count: overrides.total_count ?? items.length,
      skip: overrides.skip ?? 0,
      limit: overrides.limit ?? 50,
      has_more: overrides.has_more ?? false,
      summary,
    },
  }
}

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

  it('renders the loading skeleton, then rows from GET /api/credits/transactions/ledger', async () => {
    let resolveTransactions
    api.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveTransactions = resolve
        })
    )

    const { container } = renderPage()

    expect(container.querySelector('.animate-pulse')).not.toBeNull()
    expect(screen.queryByText('Credit Transaction History')).not.toBeInTheDocument()

    await act(async () => {
      resolveTransactions(ledgerResponse(transactions))
    })

    expect(await screen.findByText('Credit Transaction History')).toBeInTheDocument()
    expect(screen.getByText('Full Interview')).toBeInTheDocument()
    expect(screen.getByText('Weekly Refill')).toBeInTheDocument()
    expect(screen.getByText('Improvement Bonus')).toBeInTheDocument()
    expect(screen.queryByText('No transactions found')).not.toBeInTheDocument()
    expect(api.get).toHaveBeenCalledWith('/api/credits/transactions/ledger', {
      params: { skip: 0, limit: 50 },
    })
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

    expect(screen.queryByText('No transactions found')).not.toBeInTheDocument()
    expect(screen.queryByText('Summary')).not.toBeInTheDocument()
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
    api.get.mockResolvedValueOnce(ledgerResponse([transactions[0]]))

    renderPage()
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: /^retry$/i }))

    expect(await screen.findByText('Full Interview')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  it('re-fetches the mounted page through the Refresh control', async () => {
    const user = userEvent.setup()
    api.get.mockResolvedValueOnce(ledgerResponse([transactions[0]]))
    api.get.mockResolvedValueOnce(ledgerResponse([transactions[1]]))

    renderPage()
    await screen.findByText('Full Interview')

    await user.click(screen.getByRole('button', { name: /^refresh$/i }))

    expect(await screen.findByText('Weekly Refill')).toBeInTheDocument()
    expect(screen.queryByText('Full Interview')).not.toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  it('renders the genuine empty state for a successful empty response', async () => {
    api.get.mockResolvedValue(ledgerResponse([]))

    renderPage()

    expect(await screen.findByText('No transactions found')).toBeInTheDocument()
    expect(screen.getByText('Credit Transaction History')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('Summary')).not.toBeInTheDocument()
  })

  it('renders signed amounts, receipt links, and server-computed lifetime summary totals beyond 50 rows', async () => {
    const user = userEvent.setup()
    api.get
      .mockResolvedValueOnce(
        ledgerResponse(transactions, {
          total_count: 75,
          skip: 0,
          limit: 50,
          has_more: true,
          summary: {
            total_spent: 420,
            total_refilled: 900,
            total_bonuses: 350,
            total_refunded: 20,
          },
        })
      )
      .mockResolvedValueOnce(
        ledgerResponse(
          [
            {
              id: 51,
              transaction_type: 'spend',
              amount: -10,
              balance_after: 45,
              activity_type: 'learning_path_generation',
              description: 'Page 2 row',
              created_at: '2026-09-15T10:00:00Z',
              receipt_url: null,
            },
          ],
          {
            total_count: 75,
            skip: 50,
            limit: 50,
            has_more: false,
            summary: {
              total_spent: 420,
              total_refilled: 900,
              total_bonuses: 350,
              total_refunded: 20,
            },
          }
        )
      )

    renderPage()
    await screen.findByText('Full Interview')

    // Receipt link rendered for rows with receipt_url
    const receiptLink = screen.getByRole('link', { name: /view receipt/i })
    expect(receiptLink).toHaveAttribute('href', 'https://invoice.stripe.com/i/in_test_2')
    expect(receiptLink).toHaveAttribute('target', '_blank')

    // Server-computed lifetime totals (larger than the 3 rows on screen)
    const spent = screen.getByText('Total Spent').parentElement
    const refilled = screen.getByText('Total Refilled').parentElement
    const bonuses = screen.getByText('Total Bonuses').parentElement
    expect(within(spent).getByText('420')).toBeInTheDocument()
    expect(within(refilled).getByText('900')).toBeInTheDocument()
    expect(within(bonuses).getByText('350')).toBeInTheDocument()

    // Pagination beyond 50 rows
    expect(screen.getByText(/showing 1–3 of 75/i)).toBeInTheDocument()
    const nextBtn = screen.getByRole('button', { name: /^next$/i })
    expect(nextBtn).toBeEnabled()
    expect(screen.getByRole('button', { name: /^previous$/i })).toBeDisabled()

    await user.click(nextBtn)

    expect(await screen.findByText('Page 2 row')).toBeInTheDocument()
    expect(api.get).toHaveBeenLastCalledWith('/api/credits/transactions/ledger', {
      params: { skip: 50, limit: 50 },
    })
    expect(screen.getByRole('button', { name: /^next$/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /^previous$/i })).toBeEnabled()
  })

  it('exports credit transactions as CSV via GET /api/credits/transactions/export', async () => {
    const user = userEvent.setup()
    const createObjectURL = vi.fn(() => 'blob:mock-csv')
    const revokeObjectURL = vi.fn()
    window.URL.createObjectURL = createObjectURL
    window.URL.revokeObjectURL = revokeObjectURL
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    api.get
      .mockResolvedValueOnce(ledgerResponse(transactions))
      .mockResolvedValueOnce({ data: new Blob(['id,amount\n1,-5\n'], { type: 'text/csv' }) })

    renderPage()
    await screen.findByText('Full Interview')

    await user.click(screen.getByRole('button', { name: /export csv/i }))

    expect(api.get).toHaveBeenLastCalledWith('/api/credits/transactions/export', {
      params: {},
      responseType: 'blob',
    })
    expect(createObjectURL).toHaveBeenCalled()
    expect(clickSpy).toHaveBeenCalled()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-csv')
  })

  it('renders negative bonus amounts with their real sign and debit colour', async () => {
    api.get.mockResolvedValue(
      ledgerResponse([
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
        transactions[2],
      ])
    )

    renderPage()
    await screen.findByText('Credit Transaction History')

    expect(screen.getByText('-1')).toBeInTheDocument()
    expect(screen.getByText('-100')).toBeInTheDocument()
    expect(screen.getByText('+10')).toBeInTheDocument()

    const bonuses = screen.getByText('Total Bonuses').parentElement
    expect(within(bonuses).getByText('-91')).toBeInTheDocument()
  })

  it('filters server-side by transaction_type and resets via Clear filter', async () => {
    const user = userEvent.setup()
    api.get
      .mockResolvedValueOnce(ledgerResponse(transactions))
      .mockResolvedValueOnce(ledgerResponse([], { total_count: 0 }))
      .mockResolvedValueOnce(ledgerResponse(transactions))

    renderPage()
    await screen.findByText('Full Interview')

    await user.click(screen.getByRole('button', { name: /^refund$/i }))

    expect(await screen.findByText('No transactions found')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledWith('/api/credits/transactions/ledger', {
      params: { skip: 0, limit: 50, transaction_type: 'refund' },
    })

    await user.click(screen.getByRole('button', { name: /^clear filter$/i }))

    expect(await screen.findByText('Full Interview')).toBeInTheDocument()
  })

  it('maintains sequential heading levels from h1 title to h2 Summary section', async () => {
    api.get.mockResolvedValue({ data: transactions })
    const { container } = renderPage()

    await screen.findByRole('heading', { level: 2, name: 'Summary' })
    expectSequentialHeadings(container)
  })
})
