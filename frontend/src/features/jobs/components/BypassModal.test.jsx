import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import BypassModal from './BypassModal'
import { expectSequentialHeadings } from '../../../test/headingOrder'

describe('BypassModal — heading hierarchy', () => {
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
})
