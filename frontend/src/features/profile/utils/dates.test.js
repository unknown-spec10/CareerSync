import { describe, expect, it } from 'vitest'
import {
  addDaysToIso,
  formatDateForDisplay,
  isPresentDate,
  isValidDateRange,
  monthGrid,
  moveMonth,
  shiftIsoMonths,
  toDateInputValue,
} from './dates'

describe('profile date helpers', () => {
  it('normalizes legacy profile date strings for calendar inputs', () => {
    expect(toDateInputValue('2025-05-14')).toBe('2025-05-14')
    expect(toDateInputValue('2025-05')).toBe('2025-05-01')
    expect(toDateInputValue('Aug 2025')).toBe('2025-08-01')
    expect(toDateInputValue('Sept. 2022')).toBe('2022-09-01')
    expect(toDateInputValue('2022')).toBe('2022-01-01')
    expect(toDateInputValue('Present')).toBe('')
    expect(toDateInputValue('next summer')).toBe('')
  })

  it('formats dates for display without shifting by time zone', () => {
    expect(formatDateForDisplay('2025-05-14')).toBe('May 14, 2025')
    expect(formatDateForDisplay('Aug 2025')).toBe('Aug 2025')
    expect(formatDateForDisplay('2022')).toBe('2022')
    expect(formatDateForDisplay('Present')).toBe('Present')
    expect(formatDateForDisplay('spring')).toBe('spring')
    expect(formatDateForDisplay('2025-02-30')).toBe('2025-02-30')
  })

  it('recognizes present sentinels and validates date ranges', () => {
    expect(isPresentDate('Present')).toBe(true)
    expect(isPresentDate('currently')).toBe(true)
    expect(isPresentDate('2025-05-01')).toBe(false)
    expect(isValidDateRange('2025-05-01', '2025-08-01')).toBe(true)
    expect(isValidDateRange('2025-05-01', '2025-01-01')).toBe(false)
    expect(isValidDateRange('', '2025-01-01')).toBe(true)
  })

  it('does calendar arithmetic without time-zone drift', () => {
    expect(addDaysToIso('2025-03-01', -1)).toBe('2025-02-28')
    expect(addDaysToIso('2024-02-28', 1)).toBe('2024-02-29')
    expect(moveMonth(2025, 1, -1)).toEqual({ year: 2024, month: 12 })
    expect(moveMonth(2025, 12, 1)).toEqual({ year: 2026, month: 1 })
    expect(shiftIsoMonths('2025-01-31', 1)).toBe('2025-02-28')
    expect(shiftIsoMonths('2024-01-31', 1)).toBe('2024-02-29')
  })

  it('builds a Sunday-first six-week month grid', () => {
    const cells = monthGrid(2025, 5)
    expect(cells).toHaveLength(42)
    expect(cells[0]).toEqual({ iso: '2025-04-27', day: 27, inMonth: false })
    expect(cells[4]).toEqual({ iso: '2025-05-01', day: 1, inMonth: true })
    expect(cells[41]).toEqual({ iso: '2025-06-07', day: 7, inMonth: false })
  })
})
