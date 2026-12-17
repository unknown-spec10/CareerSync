import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import AdminPagination from './AdminPagination'

describe('AdminPagination', () => {
  it('exposes a single atomic polite status region that stays silent on mount and announces page and total changes', () => {
    const onPageChange = vi.fn()
    const { container, rerender } = render(
      <AdminPagination page={0} pageSize={20} total={45} onPageChange={onPageChange} />
    )

    // Only one status region (not separate ones on range and page spans).
    const statusRegions = screen.getAllByRole('status')
    expect(statusRegions).toHaveLength(1)
    const status = statusRegions[0]
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveAttribute('aria-atomic', 'true')
    expect(status).toHaveClass('sr-only')
    expect(status).toHaveTextContent('')

    // Visible range and page spans remain plain non-live spans.
    expect(screen.getByText('Showing 1–20 of 45').closest('[role="status"]')).toBeNull()
    expect(screen.getByText('Page 1 of 3').closest('[role="status"]')).toBeNull()
    expect(container.querySelectorAll('[aria-live]')).toHaveLength(1)

    // Page change announces once with combined range and page position.
    rerender(
      <AdminPagination page={1} pageSize={20} total={45} onPageChange={onPageChange} />
    )
    expect(status).toHaveTextContent('Showing 21–40 of 45, page 2 of 3')

    // Total change also updates the single announcement.
    rerender(
      <AdminPagination page={1} pageSize={20} total={50} onPageChange={onPageChange} />
    )
    expect(status).toHaveTextContent('Showing 21–40 of 50, page 2 of 3')
  })

  it('waits until loading finishes before announcing the new page range', () => {
    const onPageChange = vi.fn()
    const { rerender } = render(
      <AdminPagination page={0} pageSize={20} total={45} onPageChange={onPageChange} loading={false} />
    )
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('')

    rerender(
      <AdminPagination page={0} pageSize={20} total={45} onPageChange={onPageChange} loading />
    )
    expect(status).toHaveTextContent('')
    expect(screen.getAllByText(/loading/i).length).toBeGreaterThanOrEqual(2)

    rerender(
      <AdminPagination page={1} pageSize={20} total={45} onPageChange={onPageChange} loading={false} />
    )
    expect(status).toHaveTextContent('Showing 21–40 of 45, page 2 of 3')
  })
})
