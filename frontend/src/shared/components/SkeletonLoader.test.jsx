import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { SkeletonCard, SkeletonStats, SkeletonTable } from './SkeletonLoader'

describe('SkeletonLoader', () => {
  it('wraps SkeletonCard in a status region with sr-only text and aria-hidden placeholders', () => {
    const { container } = render(<SkeletonCard count={2} />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Loading content...')
    expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(2)
  })

  it('wraps SkeletonTable in a status region with sr-only text and aria-hidden rows', () => {
    const { container } = render(<SkeletonTable rows={3} columns={4} />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Loading table...')
    // 1 header + 3 rows
    expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(4)
  })

  it('wraps SkeletonStats in a status region with sr-only text and aria-hidden cards', () => {
    const { container } = render(<SkeletonStats />)
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Loading statistics...')
    expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(4)
  })
})
