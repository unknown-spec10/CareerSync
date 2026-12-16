import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import CircularGauge from './CircularGauge'

describe('CircularGauge', () => {
  it('exposes role="meter" with ARIA value attributes, aria-valuetext, and aria-hidden SVG', () => {
    render(
      <CircularGauge
        value={84}
        label="Overall ATS resume score"
        valueText="84%, EXCELLENT"
        strokeColor="#10b981"
      >
        <span>84%</span>
        <span>EXCELLENT</span>
      </CircularGauge>
    )

    const gauge = screen.getByRole('meter', { name: 'Overall ATS resume score' })
    expect(gauge).toHaveAttribute('aria-valuenow', '84')
    expect(gauge).toHaveAttribute('aria-valuemin', '0')
    expect(gauge).toHaveAttribute('aria-valuemax', '100')
    expect(gauge).toHaveAttribute('aria-valuetext', '84%, EXCELLENT')

    const svg = gauge.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg).toHaveAttribute('aria-hidden', 'true')

    const circles = svg.querySelectorAll('circle')
    expect(circles).toHaveLength(2)
    expect(circles[1]).toHaveStyle({ stroke: '#10b981' })

    expect(screen.getByText('84%')).toBeInTheDocument()
    expect(screen.getByText('EXCELLENT')).toBeInTheDocument()
  })

  it('supports aria-labelledby, configurable role="progressbar", and clamps out-of-range values', () => {
    render(
      <div>
        <span id="gauge-title">Upload progress</span>
        <CircularGauge
          role="progressbar"
          value={140}
          min={0}
          max={100}
          labelledBy="gauge-title"
        />
      </div>
    )

    const gauge = screen.getByRole('progressbar', { name: 'Upload progress' })
    expect(gauge).toHaveAttribute('aria-valuenow', '100')
    expect(gauge).toHaveAttribute('aria-labelledby', 'gauge-title')
    expect(gauge).not.toHaveAttribute('aria-label')
    expect(gauge.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
  })
})
