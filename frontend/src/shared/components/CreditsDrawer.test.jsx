import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import CreditsDrawer from './CreditsDrawer'

vi.mock('../api/api', () => ({
  default: { get: vi.fn() },
}))

import api from '../api/api'

describe('CreditsDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.get.mockResolvedValue({
      data: [
        {
          id: 1,
          transaction_type: 'spend',
          amount: -10,
          balance_after: 50,
          activity_type: 'full_interview',
          created_at: '2026-12-12T10:00:00Z',
        },
      ],
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('requests only 4 preview rows instead of 50 when opened', async () => {
    render(
      <MemoryRouter>
        <CreditsDrawer
          isOpen
          onClose={() => {}}
          credits={{
            current_credits: 300,
            weekly_limit: 300,
            is_premium: true,
            demo_switching_enabled: false,
            next_refill_days: 5,
            next_refill_hours: 3,
          }}
        />
      </MemoryRouter>
    )

    await waitFor(() =>
      expect(api.get).toHaveBeenCalledWith('/api/credits/transactions', { params: { limit: 4 } })
    )
    expect(screen.getByText('Practice Pro')).toBeInTheDocument()
    expect(screen.queryByText('Practice Pro (demo)')).not.toBeInTheDocument()
  })
})
