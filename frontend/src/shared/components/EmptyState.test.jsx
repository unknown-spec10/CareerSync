import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import EmptyState from './EmptyState'

describe('EmptyState', () => {
  it('omits role="status" by default so callers with count live regions do not double-announce', () => {
    render(
      <EmptyState
        title="No users found"
        description="Try a different search."
      />
    )

    expect(screen.getByText('No users found')).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('sets role="status" on the root container when announce is enabled', () => {
    render(
      <EmptyState
        announce
        title="No items found"
        description="Check back later."
      />
    )

    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('No items found')
    expect(status).toHaveTextContent('Check back later.')
  })
})
