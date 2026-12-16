import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import ProgressBar from './ProgressBar'

describe('ProgressBar', () => {
  it('exposes role="progressbar" with valid ARIA value attributes and aria-label', () => {
    render(<ProgressBar value={65} label="Junior roles" />)

    const bar = screen.getByRole('progressbar', { name: 'Junior roles' })
    expect(bar).toHaveAttribute('aria-valuenow', '65')
    expect(bar).toHaveAttribute('aria-valuemin', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '100')
    expect(bar.firstChild).toHaveStyle({ width: '65%' })
  })

  it('supports aria-labelledby and clamps out-of-range values', () => {
    render(
      <div>
        <span id="path-progress-label">Course completion</span>
        <ProgressBar
          value={150}
          min={0}
          max={100}
          labelledBy="path-progress-label"
        />
      </div>,
    )

    const bar = screen.getByRole('progressbar', { name: 'Course completion' })
    expect(bar).toHaveAttribute('aria-valuenow', '100')
    expect(bar).toHaveAttribute('aria-labelledby', 'path-progress-label')
    expect(bar).not.toHaveAttribute('aria-label')
  })
})
