import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import CreditLimitNotice from './CreditLimitNotice'

function renderNotice(props) {
  return render(
    <MemoryRouter>
      <CreditLimitNotice {...props} />
    </MemoryRouter>
  )
}

describe('CreditLimitNotice', () => {
  it('renders daily-cap reset timing and zero-credit links without See plans', () => {
    const resetAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    renderNotice({
      error: {
        status: 402,
        reason: 'daily_limit_reached',
        message: 'Daily usage limit reached (20/20 credits used today). Remaining today: 0',
        isPremium: false,
        canUpgradeToResolve: false,
        dailyResetAt: resetAt,
        creditsUsedToday: 20,
        maxDailyCredits: 20,
        remainingToday: 0,
      },
    })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Daily usage limit reached')
    expect(alert).toHaveTextContent(/20 of 20 daily credits today/i)
    expect(alert).toHaveTextContent(/resets at/i)
    expect(alert).toHaveTextContent(/upgrading your plan does not change the 20-credit daily cap/i)
    expect(within(alert).getByRole('link', { name: /review resume \(0 credits\)/i })).toHaveAttribute(
      'href',
      '/student/profile'
    )
    expect(within(alert).getByRole('link', { name: /browse jobs/i })).toHaveAttribute('href', '/jobs')
    expect(within(alert).queryByRole('link', { name: /see plans/i })).not.toBeInTheDocument()
  })

  it('renders Practice Pro active copy with refill date and omits See plans', () => {
    const refillAt = '2026-12-27T18:00:00Z'
    renderNotice({
      error: {
        status: 402,
        reason: 'insufficient_credits',
        message: 'Insufficient credits. Need 10, have 5.',
        isPremium: true,
        canUpgradeToResolve: false,
        nextRefillAt: refillAt,
      },
    })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/practice pro is active/i)
    expect(alert).toHaveTextContent(/refill on/i)
    expect(within(alert).queryByRole('link', { name: /see plans/i })).not.toBeInTheDocument()
  })

  it('renders See plans link for Free Student insufficient credits when canUpgradeToResolve is true', async () => {
    const user = userEvent.setup()
    const onActionClick = vi.fn()
    renderNotice({
      onActionClick,
      error: {
        status: 402,
        reason: 'insufficient_credits',
        message: 'Insufficient credits. Need 10, have 5.',
        isPremium: false,
        canUpgradeToResolve: true,
        nextRefillAt: '2026-12-27T18:00:00Z',
      },
    })

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Insufficient credits. Need 10, have 5.')
    expect(alert).toHaveTextContent(/next weekly refill/i)
    const link = within(alert).getByRole('link', { name: 'See plans' })
    expect(link).toHaveAttribute('href', '/dashboard/upgrade')
    await user.click(link)
    expect(onActionClick).toHaveBeenCalledTimes(1)
  })

  it('renders the learning-path daily generation cap message without credit daily-cap copy or See plans', () => {
    renderNotice({
      error: {
        status: 402,
        reason: 'daily_generation_limit_reached',
        message: 'Daily limit reached. You can only generate up to 2 learning paths per day.',
        isPremium: false,
        canUpgradeToResolve: false,
      },
    })
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/daily learning path limit reached/i)
    expect(alert).toHaveTextContent(/up to 2 learning paths per day/i)
    expect(alert).not.toHaveTextContent(/0 of 20/i)
    expect(within(alert).queryByRole('link', { name: /see plans/i })).not.toBeInTheDocument()
  })

  it('renders generic charge-failure recovery without See plans', () => {
    renderNotice({
      error: {
        status: 402,
        reason: 'credit_charge_failed',
        message: 'Could not charge credits for this session. Please try again.',
        isPremium: false,
        canUpgradeToResolve: false,
      },
    })
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/could not complete credit charge/i)
    expect(alert).toHaveTextContent(/could not charge credits for this session/i)
    expect(within(alert).queryByRole('link', { name: /see plans/i })).not.toBeInTheDocument()
  })
})
