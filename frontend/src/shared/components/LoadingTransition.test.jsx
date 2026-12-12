import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import LoadingTransition from './LoadingTransition'

describe('LoadingTransition', () => {
  it('renders nothing when no navigation is pending', () => {
    const { container } = render(<LoadingTransition isLoading={false} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the label and a CSS-driven spinner', () => {
    // F8b: this overlay is in the entry chunk, so the fade and the rotation are
    // CSS (`animate-spin`, slowed by the reduced-motion base layer) rather than
    // inline styles written by framer-motion every frame.
    const { container } = render(<LoadingTransition isLoading />)
    expect(screen.getByText('Loading...')).toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).not.toBeNull()
    expect(container.querySelector('[style]')).toBeNull()
  })
})
