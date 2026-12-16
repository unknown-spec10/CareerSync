import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import Statement from './Statement'

const STATEMENT = `# Design a Reliable Webhook Delivery System

You are designing the outbound **webhook** system for a SaaS platform.

## Current Scale & Constraints
- Peak load is roughly **5,000 events/second** across **10,000+ endpoints**.
- Customer endpoints are outside your control: some hang for 30 seconds,
  and some go down for hours.

## What to Cover
1. Clarify \`payload\` limits before jumping into components.
2. Outline the architecture,
   retries included.
`

describe('Statement', () => {
  it('renders the brief as headings, paragraphs and lists, not raw markdown', () => {
    render(<Statement text={STATEMENT} />)

    // The leading title repeats the workspace header, so the pane shows an
    // eyebrow instead.
    expect(
      screen.queryByText('Design a Reliable Webhook Delivery System'),
    ).not.toBeInTheDocument()
    expect(screen.getByText('Problem brief')).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Current Scale & Constraints' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'What to Cover' }),
    ).toBeInTheDocument()
    expect(screen.queryByText(/#/)).not.toBeInTheDocument()
    expect(screen.queryByText(/\*\*/)).not.toBeInTheDocument()

    // Bold segments are real <strong> elements, not literal asterisks.
    expect(screen.getByText('5,000 events/second').tagName).toBe('STRONG')
    expect(screen.getByText('10,000+ endpoints').tagName).toBe('STRONG')

    // The bank wraps long list items over indented lines; that continuation
    // belongs to the same item instead of becoming a paragraph.
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(4)
    expect(items[1]).toHaveTextContent('and some go down for hours.')
    expect(items[3]).toHaveTextContent('retries included.')

    // Numbered items keep their own list semantics.
    const ordered = screen.getAllByRole('list')[1]
    expect(within(ordered).getAllByRole('listitem')[0]).toHaveTextContent(
      'Clarify payload limits',
    )
    expect(screen.getByText('payload').tagName).toBe('CODE')
  })

  it('accepts a mode-specific eyebrow label', () => {
    render(<Statement text={STATEMENT} label="Scenario brief" />)
    expect(screen.getByText('Scenario brief')).toBeInTheDocument()
    expect(screen.queryByText('Problem brief')).not.toBeInTheDocument()
  })
})
