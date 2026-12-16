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
        <ProgressBar value={150} min={0} max={100} labelledBy="path-progress-label" />
      </div>
    )

    const bar = screen.getByRole('progressbar', { name: 'Course completion' })
    expect(bar).toHaveAttribute('aria-valuenow', '100')
    expect(bar).toHaveAttribute('aria-labelledby', 'path-progress-label')
    expect(bar).not.toHaveAttribute('aria-label')
  })

  it('supports role="meter", custom bounds, and aria-valuetext', () => {
    render(
      <ProgressBar
        role="meter"
        value={120}
        min={0}
        max={100}
        label="Weekly credit balance"
        valueText="120 of 100 weekly credits"
      />
    )

    const meter = screen.getByRole('meter', { name: 'Weekly credit balance' })
    expect(meter).toHaveAttribute('aria-valuenow', '100')
    expect(meter).toHaveAttribute('aria-valuemin', '0')
    expect(meter).toHaveAttribute('aria-valuemax', '100')
    expect(meter).toHaveAttribute('aria-valuetext', '120 of 100 weekly credits')
    expect(meter.firstChild).toHaveStyle({ width: '100%' })
  })

  it('merges barStyle with computed fill width', () => {
    render(
      <ProgressBar
        role="meter"
        value={82}
        label="Keyword Match"
        barStyle={{ backgroundColor: '#10b981' }}
      />
    )

    const meter = screen.getByRole('meter', { name: 'Keyword Match' })
    expect(meter.firstChild).toHaveStyle({
      width: '82%',
      backgroundColor: '#10b981',
    })
  })

  it('hides decorative bars with aria-hidden="true" and omits ARIA widget attributes', () => {
    const { container } = render(
      <ProgressBar
        decorative
        value={60}
        label="Ignored label"
        valueText="60%"
      />
    )

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    expect(screen.queryByRole('meter')).not.toBeInTheDocument()

    const track = container.firstChild
    expect(track).toHaveAttribute('aria-hidden', 'true')
    expect(track).not.toHaveAttribute('role')
    expect(track).not.toHaveAttribute('aria-valuenow')
    expect(track).not.toHaveAttribute('aria-valuemin')
    expect(track).not.toHaveAttribute('aria-valuemax')
    expect(track).not.toHaveAttribute('aria-valuetext')
    expect(track).not.toHaveAttribute('aria-label')
    expect(track.firstChild).toHaveStyle({ width: '60%' })
  })
})
