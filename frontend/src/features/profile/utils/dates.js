const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

export const MONTH_OPTIONS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

const MONTH_LOOKUP = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
}

const PRESENT_PATTERN = /^(present|current|currently|ongoing|now)$/i

const pad2 = (value) => String(value).padStart(2, '0')

const isLeapYear = (year) =>
  (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0

export const daysInMonth = (year, month) => {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  return [4, 6, 9, 11].includes(month) ? 30 : 31
}

const isValidDateParts = (year, month, day) => {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) return false
  if (!Number.isInteger(month) || month < 1 || month > 12) return false
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth(year, month))
    return false
  return true
}

export const toIsoDate = (year, month, day) =>
  isValidDateParts(year, month, day)
    ? `${year}-${pad2(month)}-${pad2(day)}`
    : ''

/**
 * Parse the date shapes found in profile records without constructing a
 * `Date`, so a calendar date never shifts with the viewer's time zone.
 * Returns the ISO input value and its source precision (day/month/year).
 */
const parseDateValue = (value) => {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null

  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (match) {
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const iso = toIsoDate(year, month, day)
    return iso ? { iso, year, month, day, precision: 'day' } : null
  }

  match = text.match(/^(\d{4})-(\d{1,2})$/)
  if (match) {
    const year = Number(match[1])
    const month = Number(match[2])
    const iso = toIsoDate(year, month, 1)
    return iso ? { iso, year, month, day: 1, precision: 'month' } : null
  }

  match = text.match(/^([A-Za-z]{3,9})\.?\s+(\d{4})$/)
  if (match) {
    const month = MONTH_LOOKUP[match[1].toLowerCase()]
    const year = Number(match[2])
    if (!month) return null
    const iso = toIsoDate(year, month, 1)
    return iso ? { iso, year, month, day: 1, precision: 'month' } : null
  }

  match = text.match(/^(\d{4})$/)
  if (match) {
    const year = Number(match[1])
    const iso = toIsoDate(year, 1, 1)
    return iso ? { iso, year, month: 1, day: 1, precision: 'year' } : null
  }

  return null
}

export const isPresentDate = (value) =>
  typeof value === 'string' && PRESENT_PATTERN.test(value.trim())

/** Convert a stored profile date into its ISO `YYYY-MM-DD` calendar value. */
export const toDateInputValue = (value) => parseDateValue(value)?.iso || ''

/** ISO value plus its numeric parts for the calendar month/day grid. */
export const parseIsoDate = (value) => {
  const parsed = parseDateValue(value)
  return parsed
    ? {
        iso: parsed.iso,
        year: parsed.year,
        month: parsed.month,
        day: parsed.day,
      }
    : null
}

/** Local calendar date as ISO. Uses local fields deliberately, never toISOString(). */
export const todayIso = () => {
  const now = new Date()
  return toIsoDate(now.getFullYear(), now.getMonth() + 1, now.getDate())
}

/** Pure calendar arithmetic (UTC fields only) so no viewer time zone can shift a day. */
export const addDaysToIso = (iso, delta) => {
  const parts = parseIsoDate(iso)
  if (!parts) return ''
  const date = new Date(
    Date.UTC(parts.year, parts.month - 1, parts.day + delta),
  )
  return toIsoDate(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
  )
}

export const moveMonth = (year, month, delta) => {
  const total = year * 12 + (month - 1) + delta
  return {
    year: Math.floor(total / 12),
    month: (((total % 12) + 12) % 12) + 1,
  }
}

export const shiftIsoMonths = (iso, delta) => {
  const parts = parseIsoDate(iso)
  if (!parts) return ''
  const next = moveMonth(parts.year, parts.month, delta)
  const day = Math.min(parts.day, daysInMonth(next.year, next.month))
  return toIsoDate(next.year, next.month, day)
}

export const weekdayOfIso = (iso) => {
  const parts = parseIsoDate(iso)
  if (!parts) return 0
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay()
}

/** Six Sunday-first weeks for a month, including muted leading/trailing days. */
export const monthGrid = (year, month) => {
  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
  const cells = []
  for (let index = 0; index < 42; index += 1) {
    const date = new Date(Date.UTC(year, month - 1, 1 - firstWeekday + index))
    const cellYear = date.getUTCFullYear()
    const cellMonth = date.getUTCMonth() + 1
    const cellDay = date.getUTCDate()
    cells.push({
      iso: toIsoDate(cellYear, cellMonth, cellDay),
      day: cellDay,
      inMonth: cellMonth === month,
    })
  }
  return cells
}

/** Show an ISO/legacy profile date in a readable form inside profile cards. */
export const formatDateForDisplay = (value) => {
  if (isPresentDate(value)) return 'Present'
  const parsed = parseDateValue(value)
  if (!parsed) return typeof value === 'string' ? value.trim() : ''
  if (parsed.precision === 'year') return String(parsed.year)
  if (parsed.precision === 'month')
    return `${MONTH_NAMES[parsed.month - 1]} ${parsed.year}`
  return `${MONTH_NAMES[parsed.month - 1]} ${parsed.day}, ${parsed.year}`
}

/** ISO date inputs are already comparable lexically. */
export const isValidDateRange = (startDate, endDate) =>
  !startDate || !endDate || endDate >= startDate
