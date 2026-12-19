import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import LiveRegion from './LiveRegion'

describe('LiveRegion', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('mounts a visually-hidden atomic polite status region and stays silent on initial mount', () => {
    render(<LiveRegion message="Showing 10 results." />)

    const status = screen.getByRole('status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveAttribute('aria-atomic', 'true')
    expect(status).toHaveClass('sr-only')
    expect(status).toHaveTextContent('')
  })

  it('announces immediately when message changes after mount with no debounce', () => {
    const { rerender } = render(<LiveRegion message="Showing 10 results." />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('')

    rerender(<LiveRegion message="Showing 3 results." />)
    expect(status).toHaveTextContent('Showing 3 results.')

    // Returning to the initial string after a change still announces.
    rerender(<LiveRegion message="Showing 10 results." />)
    expect(status).toHaveTextContent('Showing 10 results.')
  })

  it('supports announcing on initial mount when announceOnMount is true', () => {
    render(<LiveRegion message="Loading jobs..." announceOnMount />)
    expect(screen.getByRole('status')).toHaveTextContent('Loading jobs...')
  })

  it('debounces rapid message updates when debounceMs is provided', () => {
    const { rerender } = render(<LiveRegion message="Showing 10 results." debounceMs={300} />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('')

    rerender(<LiveRegion message="Showing 5 results." debounceMs={300} />)
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(status).toHaveTextContent('')

    rerender(<LiveRegion message="Showing 2 results." debounceMs={300} />)
    act(() => {
      vi.advanceTimersByTime(299)
    })
    expect(status).toHaveTextContent('')

    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(status).toHaveTextContent('Showing 2 results.')
  })

  it('uses role="alert" and aria-live="assertive" when politeness="assertive" is passed', () => {
    const { rerender } = render(<LiveRegion message="" politeness="assertive" />)

    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('aria-live', 'assertive')
    expect(alert).toHaveAttribute('aria-atomic', 'true')
    expect(alert).toHaveClass('sr-only')
    expect(alert).toHaveTextContent('')

    rerender(<LiveRegion message="5 minutes remaining in the interview." politeness="assertive" />)
    expect(alert).toHaveTextContent('5 minutes remaining in the interview.')
  })
})
