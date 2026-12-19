import { createRef } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import Heading from './Heading'

describe('Heading', () => {
  it.each([1, 2, 3, 4, 5, 6])('renders semantic heading level h%i', (level) => {
    render(<Heading level={level}>Heading {level}</Heading>)

    const heading = screen.getByRole('heading', { level, name: `Heading ${level}` })
    expect(heading.tagName).toBe(`H${level}`)
  })

  it.each([
    ['page', 'app-page-title'],
    ['section', 'app-section-title'],
    ['card', 'font-display text-title text-ink'],
    ['subsection', 'font-bold text-ink'],
  ])('applies the "%s" visual variant classes', (variant, expectedClass) => {
    render(
      // eslint-disable-next-line no-restricted-syntax -- parameterized test of every literal variant
      <Heading level={2} variant={variant}>
        Styled Title
      </Heading>
    )

    const heading = screen.getByRole('heading', { level: 2, name: 'Styled Title' })
    for (const token of expectedClass.split(' ')) {
      expect(heading).toHaveClass(token)
    }
  })

  it('merges custom className with variant classes and forwards extra props and ref', () => {
    const ref = createRef()
    render(
      <Heading ref={ref} level={2} variant="section" id="custom-id" tabIndex={-1} className="mb-4 flex items-center">
        Forwarded Heading
      </Heading>
    )

    const heading = screen.getByRole('heading', { level: 2, name: 'Forwarded Heading' })
    expect(heading).toHaveClass('app-section-title', 'mb-4', 'flex', 'items-center')
    expect(heading).toHaveAttribute('id', 'custom-id')
    expect(heading).toHaveAttribute('tabindex', '-1')
    expect(ref.current).toBe(heading)
  })

  it('renders without variant classes when variant is omitted', () => {
    render(
      <Heading level={2} className="text-title-lg mt-1">
        Plain Heading
      </Heading>
    )

    const heading = screen.getByRole('heading', { level: 2, name: 'Plain Heading' })
    expect(heading.className).toBe('text-title-lg mt-1')
  })

  it('throws a RangeError for invalid heading levels', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(() => render(<Heading level={0}>Invalid</Heading>)).toThrow(RangeError)
      expect(() => render(<Heading level={7}>Invalid</Heading>)).toThrow(RangeError)
      expect(() => render(<Heading>Missing</Heading>)).toThrow(RangeError)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('throws at runtime when a dynamic level receives variant="section"', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const DynamicHeading = ({ level }) => (
      // eslint-disable-next-line no-restricted-syntax -- intentionally testing runtime RangeError with a dynamic level
      <Heading level={level} variant="section">
        Dynamic
      </Heading>
    )
    try {
      expect(() => render(<DynamicHeading level={4} />)).toThrow(RangeError)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('rejects section variant on h3-h6 to prevent skipped heading levels', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // eslint-disable-next-line no-restricted-syntax -- intentionally testing runtime RangeError
      expect(() => render(<Heading level={3} variant="section">Bad</Heading>)).toThrow(RangeError)
    } finally {
      errorSpy.mockRestore()
    }
  })
})
