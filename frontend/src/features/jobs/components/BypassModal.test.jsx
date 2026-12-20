import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import BypassModal from './BypassModal'
import { expectSequentialHeadings } from '../../../test/headingOrder'
import {
  CACHE_KEYS,
  clearQueryCache,
  setCachedQueryData,
} from '../../../shared/hooks/useCachedQuery'

beforeEach(() => {
  clearQueryCache()
})

describe('BypassModal — heading hierarchy and credit recovery', () => {
  it('renders Insufficient Credits as h3 directly under the Modal h2 title', () => {
    const { container } = render(
      <MemoryRouter>
        <BypassModal
          open
          onClose={vi.fn()}
          cooldownExpiresAt={new Date(Date.now() + 3600_000).toISOString()}
          onCooldownEnd={vi.fn()}
          creditsBalance={2}
          bypassCost={5}
          recalcLoading={false}
          onConfirmBypass={vi.fn()}
        />
      </MemoryRouter>
    )

    expect(
      screen.getByRole('heading', { level: 2, name: 'Refresh Job Matches' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { level: 3, name: 'Insufficient Credits' })
    ).toBeInTheDocument()

    const dialog = container.querySelector('dialog') || container
    const outline = expectSequentialHeadings(dialog, { requireH1: false })
    expect(outline.map((h) => [h.tag, h.text])).toEqual([
      ['h2', 'Refresh Job Matches'],
      ['h3', 'Insufficient Credits'],
    ])
  })

  it('omits See plans on pre-flight low balance for Practice Pro users', () => {
    setCachedQueryData(CACHE_KEYS.credits, {
      current_credits: 2,
      is_premium: true,
      next_refill_at: '2026-12-27T18:00:00Z',
      usage_today: { credits: 0 },
      limits: { max_daily_credits: 20 },
    })

    render(
      <MemoryRouter>
        <BypassModal
          open
          onClose={vi.fn()}
          cooldownExpiresAt={new Date(Date.now() + 3600_000).toISOString()}
          onCooldownEnd={vi.fn()}
          creditsBalance={2}
          bypassCost={5}
          recalcLoading={false}
          onConfirmBypass={vi.fn()}
        />
      </MemoryRouter>
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/practice pro is active/i)
    expect(within(alert).queryByRole('link', { name: /see plans/i })).not.toBeInTheDocument()
  })

  it('omits See plans and disables spend button on pre-flight daily cap', () => {
    setCachedQueryData(CACHE_KEYS.credits, {
      current_credits: 50,
      is_premium: false,
      daily_reset_at: '2026-12-21T00:00:00Z',
      next_refill_at: '2026-12-27T18:00:00Z',
      usage_today: { credits: 20 },
      limits: { max_daily_credits: 20 },
    })

    render(
      <MemoryRouter>
        <BypassModal
          open
          onClose={vi.fn()}
          cooldownExpiresAt={new Date(Date.now() + 3600_000).toISOString()}
          onCooldownEnd={vi.fn()}
          creditsBalance={50}
          bypassCost={5}
          recalcLoading={false}
          onConfirmBypass={vi.fn()}
        />
      </MemoryRouter>
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/daily usage limit reached/i)
    expect(alert).toHaveTextContent(/resets at/i)
    expect(within(alert).queryByRole('link', { name: /see plans/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /spend 5 credits/i })).toBeDisabled()
  })
})
