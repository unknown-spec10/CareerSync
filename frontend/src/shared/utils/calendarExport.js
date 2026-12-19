const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const MIDNIGHT_UTC_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ]00:00(?::00(?:\.0+)?)?(?:Z|[+-]00:?00)?$/i
const HAS_TZ_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i
const DEFAULT_INTERVIEW_DURATION_MS = 60 * 60 * 1000
const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000

function pad2(num) {
  return String(num).padStart(2, '0')
}

export function formatLocalDateKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/**
 * Parses an interview_date string into structured local/UTC info while
 * preserving backward compatibility with date-only and midnight-UTC records.
 *
 * Returns null when the value is empty or invalid.
 */
export function parseInterviewDate(value) {
  if (!value) return null
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null
    return {
      isDateOnly: false,
      date: value,
      year: value.getFullYear(),
      month: value.getMonth() + 1,
      day: value.getDate(),
      dateKey: formatLocalDateKey(value),
    }
  }

  const str = String(value).trim()
  if (!str) return null

  const dateOnlyMatch = DATE_ONLY_RE.exec(str) || MIDNIGHT_UTC_RE.exec(str)
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1])
    const month = Number(dateOnlyMatch[2])
    const day = Number(dateOnlyMatch[3])
    const localDate = new Date(year, month - 1, day)
    if (Number.isNaN(localDate.getTime())) return null
    return {
      isDateOnly: true,
      date: localDate,
      year,
      month,
      day,
      dateKey: `${dateOnlyMatch[1]}-${dateOnlyMatch[2]}-${dateOnlyMatch[3]}`,
    }
  }

  // Backend stores naive UTC DateTime values and serializes via .isoformat()
  // without a trailing 'Z'. Treat naive ISO datetimes as UTC so they convert
  // accurately into the student's local timezone.
  const normalized = str.includes(' ') && !str.includes('T') ? str.replace(' ', 'T') : str
  const isoString = HAS_TZ_RE.test(normalized) ? normalized : `${normalized}Z`
  const parsed = new Date(isoString)
  if (Number.isNaN(parsed.getTime())) return null

  return {
    isDateOnly: false,
    date: parsed,
    year: parsed.getFullYear(),
    month: parsed.getMonth() + 1,
    day: parsed.getDate(),
    dateKey: formatLocalDateKey(parsed),
  }
}

/**
 * Returns the browser's short local timezone abbreviation (e.g. "PST", "EST", "UTC").
 */
export function getLocalTimeZoneAbbr(date = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(date)
    const tzPart = parts.find((part) => part.type === 'timeZoneName')
    if (tzPart?.value) return tzPart.value
  } catch {
    // Fallback below if Intl timeZoneName formatting is unavailable.
  }
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  const hours = pad2(Math.floor(abs / 60))
  const mins = pad2(abs % 60)
  return `UTC${sign}${hours}:${mins}`
}

/**
 * Extracts a YYYY-MM-DD value for <input type="date"> in the user's local timezone
 * (without shifting date-only / midnight-UTC records).
 */
export function toDateInputValue(value) {
  const parsed = parseInterviewDate(value)
  return parsed ? parsed.dateKey : ''
}

/**
 * Extracts an HH:MM value for <input type="time"> in the user's local timezone.
 * Returns '' for date-only / midnight-UTC records so optional time stays blank.
 */
export function toTimeInputValue(value) {
  const parsed = parseInterviewDate(value)
  if (!parsed || parsed.isDateOnly) return ''
  return `${pad2(parsed.date.getHours())}:${pad2(parsed.date.getMinutes())}`
}

/**
 * Combines form date (YYYY-MM-DD) and optional time (HH:MM) into an API payload:
 * - null when date is empty
 * - "YYYY-MM-DD" when time is empty (date-only compatibility)
 * - "YYYY-MM-DDTHH:MM:00±HH:MM" with local timezone offset when both are set
 */
export function serializeInterviewDateTime(dateStr, timeStr) {
  const cleanDate = String(dateStr || '').trim()
  if (!cleanDate) return null

  const cleanTime = String(timeStr || '').trim()
  if (!cleanTime) return cleanDate

  const dateMatch = DATE_ONLY_RE.exec(cleanDate)
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(cleanTime)
  if (!dateMatch || !timeMatch) return cleanDate

  const year = Number(dateMatch[1])
  const month = Number(dateMatch[2])
  const day = Number(dateMatch[3])
  const hours = Number(timeMatch[1])
  const minutes = Number(timeMatch[2])
  const seconds = timeMatch[3] ? Number(timeMatch[3]) : 0

  const localDate = new Date(year, month - 1, day, hours, minutes, seconds)
  if (Number.isNaN(localDate.getTime())) return cleanDate

  const offsetMinutes = -localDate.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absOffset = Math.abs(offsetMinutes)
  const offsetHours = pad2(Math.floor(absOffset / 60))
  const offsetMins = pad2(absOffset % 60)

  return `${cleanDate}T${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}${sign}${offsetHours}:${offsetMins}`
}

/**
 * Returns epoch milliseconds for chronological sorting (preserving time-of-day),
 * or Infinity when undated so undated interviews sort after dated ones.
 */
export function parseInterviewTimestamp(value) {
  const parsed = parseInterviewDate(value)
  return parsed ? parsed.date.getTime() : Number.POSITIVE_INFINITY
}

/**
 * Returns true when an interview has a scheduled date/time in the past.
 * Undated interviews return false. Date-only interviews remain upcoming
 * through the end of their local calendar day.
 */
export function isInterviewInPast(value, now = new Date()) {
  const parsed = parseInterviewDate(value)
  if (!parsed) return false
  if (parsed.isDateOnly) {
    const endOfDay = new Date(parsed.year, parsed.month - 1, parsed.day, 23, 59, 59, 999)
    return endOfDay.getTime() < now.getTime()
  }
  return parsed.date.getTime() < now.getTime()
}

function formatUtcIcsTimestamp(date) {
  return (
    `${date.getUTCFullYear()}` +
    `${pad2(date.getUTCMonth() + 1)}` +
    `${pad2(date.getUTCDate())}T` +
    `${pad2(date.getUTCHours())}` +
    `${pad2(date.getUTCMinutes())}` +
    `${pad2(date.getUTCSeconds())}Z`
  )
}

function formatDateToken(year, month, day) {
  return `${year}${pad2(month)}${pad2(day)}`
}

function nextCalendarDayToken(year, month, day) {
  const next = new Date(Date.UTC(year, month - 1, day + 1))
  return formatDateToken(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate())
}

function stripControlChars(str) {
  let out = ''
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
      out += str[i]
    }
  }
  return out
}

/**
 * Escapes text fields per RFC 5545 Section 3.3.11 and strips unsafe control chars.
 */
export function escapeIcsText(value) {
  return stripControlChars(String(value || ''))
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
}

/**
 * Fold one iCalendar content line to <= 75 UTF-8 octets (RFC 5545 3.1).
 * Continuation lines begin with a single space which counts toward the limit.
 */
export function foldIcsLine(line) {
  const text = String(line ?? '')
  const encoder = new TextEncoder()
  if (encoder.encode(text).length <= 75) return text
  const parts = []
  let current = ''
  let currentBytes = 0
  for (const ch of text) {
    const chBytes = encoder.encode(ch).length
    if (currentBytes + chBytes > 75) {
      parts.push(current)
      current = ` ${ch}`
      currentBytes = 1 + chBytes
    } else {
      current += ch
      currentBytes += chBytes
    }
  }
  if (current) parts.push(current)
  return parts.join('\r\n')
}

function buildEventMetadata(application) {
  const roleTitle = String(application?.job_title || application?.title || 'Interview').trim() || 'Interview'
  const company = String(application?.company || application?.company_name || '').trim()
  const summary = company ? `${roleTitle} Interview — ${company}` : `${roleTitle} Interview`
  const notes = String(application?.student_notes || '').trim()
  const externalUrl = String(application?.external_url || '').trim()

  const detailLines = []
  detailLines.push(company ? `Role: ${roleTitle} at ${company}` : `Role: ${roleTitle}`)
  if (externalUrl) detailLines.push(`Job Link: ${externalUrl}`)
  if (notes) detailLines.push(`Notes: ${notes}`)

  return {
    roleTitle,
    company,
    summary,
    description: detailLines.join('\n'),
    externalUrl,
  }
}

/**
 * Builds a prefilled Google Calendar event creation URL for a scheduled interview.
 */
export function buildGoogleCalendarUrl(application) {
  const parsed = parseInterviewDate(application?.interview_date)
  if (!parsed) return null

  const { summary, description } = buildEventMetadata(application)
  let datesParam
  if (parsed.isDateOnly) {
    const startToken = formatDateToken(parsed.year, parsed.month, parsed.day)
    const endToken = nextCalendarDayToken(parsed.year, parsed.month, parsed.day)
    datesParam = `${startToken}/${endToken}`
  } else {
    const start = parsed.date
    const end = new Date(start.getTime() + DEFAULT_INTERVIEW_DURATION_MS)
    datesParam = `${formatUtcIcsTimestamp(start)}/${formatUtcIcsTimestamp(end)}`
  }

  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: summary,
    dates: datesParam,
    details: description,
  })
  return `https://calendar.google.com/calendar/render?${params.toString()}`
}

/**
 * Generates an RFC 5545 compliant VCALENDAR / VEVENT string for a scheduled interview.
 */
export function buildInterviewIcs(application, now = new Date()) {
  const parsed = parseInterviewDate(application?.interview_date)
  if (!parsed) return null

  const { summary, description, externalUrl } = buildEventMetadata(application)
  const appKey = application?.application_id ?? application?.id ?? application?.job_id ?? 'event'
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//CareerSync//Interview Schedule//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:careersync-interview-${String(appKey).replace(/[^a-zA-Z0-9._-]/g, '')}@careersync.app`,
    `DTSTAMP:${formatUtcIcsTimestamp(now)}`,
  ]

  if (parsed.isDateOnly) {
    const startToken = formatDateToken(parsed.year, parsed.month, parsed.day)
    const endToken = nextCalendarDayToken(parsed.year, parsed.month, parsed.day)
    lines.push(`DTSTART;VALUE=DATE:${startToken}`)
    lines.push(`DTEND;VALUE=DATE:${endToken}`)
  } else {
    const start = parsed.date
    const end = new Date(start.getTime() + DEFAULT_INTERVIEW_DURATION_MS)
    lines.push(`DTSTART:${formatUtcIcsTimestamp(start)}`)
    lines.push(`DTEND:${formatUtcIcsTimestamp(end)}`)
  }

  lines.push(`SUMMARY:${escapeIcsText(summary)}`)
  if (description) {
    lines.push(`DESCRIPTION:${escapeIcsText(description)}`)
  }
  if (/^https?:\/\//i.test(externalUrl)) {
    lines.push(`URL:${externalUrl.replace(/[\r\n]/g, '')}`)
  }

  lines.push('END:VEVENT', 'END:VCALENDAR')
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`
}

function slugifyFilenamePart(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
}

/**
 * Triggers a browser file download of the RFC 5545 .ics file for an interview.
 */
export function downloadInterviewIcs(application) {
  const icsContent = buildInterviewIcs(application)
  if (!icsContent) return false

  const companySlug = slugifyFilenamePart(application?.company || application?.company_name)
  const roleSlug = slugifyFilenamePart(application?.job_title || application?.title)
  const filenameParts = ['interview', companySlug, roleSlug].filter(Boolean)
  const filename = `${filenameParts.length > 1 ? filenameParts.join('-') : 'careersync-interview'}.ics`

  const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
  return true
}

/**
 * Builds a date-aware bell notification item for an interviewing application.
 *
 * - Emits `interview-reminder:${appKey}:${bucket}:${dateKey}` for interviews
 *   scheduled `today`, `tomorrow`, or `within-48h`.
 * - Keeps static `interviewing-status:${appKey}` when `interview_date` is absent
 *   or more than 48 hours away.
 * - Falls back to the same static `interviewing-status:${appKey}` notice after the date passes.
 */
export function buildInterviewReminder(app, appKey, now = new Date()) {
  const roleTitle = app?.job_title || app?.job?.title || 'Job'
  const company = app?.company || app?.company_name || app?.job?.company_name || ''
  const roleSummary = company ? `${roleTitle} at ${company}` : roleTitle
  const parsed = parseInterviewDate(app?.interview_date)

  if (!parsed) {
    return {
      id: `interviewing-status:${appKey}`,
      title: 'Interview Scheduled',
      body: `Status updated to "Interviewing" for ${roleTitle}.`,
      type: 'interview',
      action: 'applications',
    }
  }

  if (isInterviewInPast(app.interview_date, now)) {
    // After the date passes the bucketed reminder falls back to the honest
    // static status notice instead of dropping the bell item silently.
    return {
      id: `interviewing-status:${appKey}`,
      title: 'Interview Scheduled',
      body: `Status updated to "Interviewing" for ${roleTitle}.`,
      type: 'interview',
      action: 'applications',
    }
  }

  const todayKey = formatLocalDateKey(now)
  const tomorrowDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  const tomorrowKey = formatLocalDateKey(tomorrowDate)
  const timePart = parsed.isDateOnly
    ? ''
    : parsed.date.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      })

  if (parsed.dateKey === todayKey) {
    return {
      id: `interview-reminder:${appKey}:today:${parsed.dateKey}`,
      title: timePart ? `Interview Today · ${timePart}` : 'Interview Today',
      body: roleSummary,
      type: 'warning',
      action: 'applications',
    }
  }

  if (parsed.dateKey === tomorrowKey) {
    return {
      id: `interview-reminder:${appKey}:tomorrow:${parsed.dateKey}`,
      title: timePart ? `Interview Tomorrow · ${timePart}` : 'Interview Tomorrow',
      body: roleSummary,
      type: 'interview',
      action: 'applications',
    }
  }

  const diffMs = parsed.date.getTime() - now.getTime()
  if (diffMs > 0 && diffMs <= FORTY_EIGHT_HOURS_MS) {
    const datePart = parsed.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    const scheduleLabel = timePart ? `${datePart}, ${timePart}` : datePart
    return {
      id: `interview-reminder:${appKey}:within-48h:${parsed.dateKey}`,
      title: `Interview Soon · ${scheduleLabel}`,
      body: roleSummary,
      type: 'interview',
      action: 'applications',
    }
  }

  return {
    id: `interviewing-status:${appKey}`,
    title: 'Interview Scheduled',
    body: `Status updated to "Interviewing" for ${roleTitle}.`,
    type: 'interview',
    action: 'applications',
  }
}
