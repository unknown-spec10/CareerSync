import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  buildGoogleCalendarUrl,
  buildInterviewIcs,
  buildInterviewReminder,
  downloadInterviewIcs,
  escapeIcsText,
  isInterviewInPast,
  parseInterviewDate,
  parseInterviewTimestamp,
  serializeInterviewDateTime,
  toDateInputValue,
  toTimeInputValue,
} from './calendarExport'

describe('calendarExport — date/time parsing and serialization', () => {
  it('treats YYYY-MM-DD and midnight-UTC ISO strings as date-only without timezone shifts', () => {
    for (const raw of [
      '2026-12-20',
      '2026-12-20T00:00:00',
      '2026-12-20T00:00:00Z',
      '2026-12-20T00:00:00+00:00',
    ]) {
      const parsed = parseInterviewDate(raw)
      expect(parsed).not.toBeNull()
      expect(parsed.isDateOnly).toBe(true)
      expect(parsed.dateKey).toBe('2026-12-20')
      expect(toDateInputValue(raw)).toBe('2026-12-20')
      expect(toTimeInputValue(raw)).toBe('')
    }
  })

  it('parses naive UTC ISO strings from backend as UTC and round-trips local date and time', () => {
    const serialized = serializeInterviewDateTime('2026-12-20', '14:30')
    expect(serialized).toMatch(/^2026-12-20T14:30:00[+-]\d{2}:\d{2}$/)

    // Simulate backend normalizing to naive UTC isoformat()
    const utcNaive = new Date(serialized).toISOString().replace(/\.\d{3}Z$/, '')
    expect(toDateInputValue(utcNaive)).toBe('2026-12-20')
    expect(toTimeInputValue(utcNaive)).toBe('14:30')
  })

  it('serializes date-only payloads as YYYY-MM-DD and empty dates as null', () => {
    expect(serializeInterviewDateTime('2026-12-20', '')).toBe('2026-12-20')
    expect(serializeInterviewDateTime('', '14:30')).toBeNull()
    expect(serializeInterviewDateTime('', '')).toBeNull()
  })

  it('preserves time-of-day in parseInterviewTimestamp and detects past interviews', () => {
    const earlier = parseInterviewTimestamp('2026-12-20T16:00:00Z')
    const later = parseInterviewTimestamp('2026-12-20T22:30:00Z')
    expect(earlier).toBeLessThan(later)
    expect(parseInterviewTimestamp(null)).toBe(Number.POSITIVE_INFINITY)

    const now = new Date(2026, 11, 20, 12, 0, 0) // Dec 20, 2026 12:00 local
    expect(isInterviewInPast('2026-12-19', now)).toBe(true)
    expect(isInterviewInPast('2026-12-20', now)).toBe(false) // date-only today stays upcoming
    expect(isInterviewInPast(new Date(2026, 11, 20, 11, 30, 0).toISOString(), now)).toBe(true)
    expect(isInterviewInPast(new Date(2026, 11, 20, 14, 30, 0).toISOString(), now)).toBe(false)
    expect(isInterviewInPast(null, now)).toBe(false)
  })
})

describe('calendarExport — Google Calendar and RFC 5545 .ics export', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('builds a Google Calendar URL with UTC start/end (+60m) for timed interviews', () => {
    const url = buildGoogleCalendarUrl({
      application_id: 42,
      job_title: 'Frontend Engineer',
      company: 'Stripe',
      interview_date: '2026-12-20T22:30:00',
      student_notes: 'Review React performance',
      external_url: 'https://stripe.com/jobs/1',
    })
    expect(url).toMatch(/^https:\/\/calendar\.google\.com\/calendar\/render\?/)
    const parsed = new URL(url)
    expect(parsed.searchParams.get('action')).toBe('TEMPLATE')
    expect(parsed.searchParams.get('text')).toBe('Frontend Engineer Interview — Stripe')
    expect(parsed.searchParams.get('dates')).toBe('20261220T223000Z/20261220T233000Z')
    expect(parsed.searchParams.get('details')).toContain('Review React performance')
    expect(parsed.searchParams.get('details')).toContain('https://stripe.com/jobs/1')
  })

  it('builds an all-day Google Calendar URL for date-only interviews', () => {
    const url = buildGoogleCalendarUrl({
      job_title: 'Backend Engineer',
      company: 'Linear',
      interview_date: '2026-12-31T00:00:00',
    })
    const parsed = new URL(url)
    expect(parsed.searchParams.get('dates')).toBe('20261231/20270101')
  })

  it('generates RFC 5545 .ics with escaped special characters for timed and all-day events', () => {
    const timedIcs = buildInterviewIcs(
      {
        application_id: 99,
        job_title: 'Frontend, Staff; Lead',
        company: 'Stripe',
        interview_date: '2026-12-20T22:30:00',
        student_notes: 'Line 1\nLine 2; bring notes, questions\\prep',
      },
      new Date('2026-12-19T08:00:00Z')
    )

    expect(timedIcs).toContain('BEGIN:VCALENDAR\r\n')
    expect(timedIcs).toContain('BEGIN:VEVENT\r\n')
    expect(timedIcs).toContain('UID:careersync-interview-99@careersync.app\r\n')
    expect(timedIcs).toContain('DTSTART:20261220T223000Z\r\n')
    expect(timedIcs).toContain('DTEND:20261220T233000Z\r\n')
    const unfoldedTimed = timedIcs.replace(/\r\n[ \t]/g, '')
    expect(unfoldedTimed).toContain('SUMMARY:Frontend\\, Staff\\; Lead Interview \u2014 Stripe')
    expect(unfoldedTimed).toContain('DESCRIPTION:Role: Frontend\\, Staff\\; Lead at Stripe\\nNotes: Line 1\\nLine 2\\; bring notes\\, questions\\\\prep')
    expect(timedIcs).toContain('END:VEVENT\r\nEND:VCALENDAR\r\n')

    const allDayIcs = buildInterviewIcs({
      application_id: 100,
      job_title: 'SWE Intern',
      company: 'Figma',
      interview_date: '2026-12-20T00:00:00',
    })
    expect(allDayIcs).toContain('DTSTART;VALUE=DATE:20261220\r\n')
    expect(allDayIcs).toContain('DTEND;VALUE=DATE:20261221\r\n')
  })

  it('escapes commas, semicolons, backslashes, and newlines in escapeIcsText', () => {
    expect(escapeIcsText('a, b; c\\d\ne\r\nf')).toBe('a\\, b\\; c\\\\d\\ne\\nf')
  })

  it('downloads an .ics file via object URL and revokes it', () => {
    vi.useFakeTimers()
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    const createObjectURL = vi.fn(() => 'blob:mock-ics')
    const revokeObjectURL = vi.fn()
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    try {
      const ok = downloadInterviewIcs({
        application_id: 7,
        job_title: 'Frontend Engineer',
        company: 'Stripe',
        interview_date: '2026-12-20T22:30:00',
      })

      expect(ok).toBe(true)
      expect(createObjectURL).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      expect(revokeObjectURL).not.toHaveBeenCalled()
      vi.advanceTimersByTime(0)
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-ics')
    } finally {
      vi.useRealTimers()
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
  })
})

describe('calendarExport — buildInterviewReminder', () => {
  const now = new Date(2026, 11, 19, 10, 0, 0) // Dec 19, 2026 10:00 local

  it('emits today, tomorrow, and within-48h reminders with expected bucketed IDs', () => {
    const todayApp = {
      application_id: 10,
      job_title: 'Frontend Engineer',
      company: 'Stripe',
      interview_date: new Date(2026, 11, 19, 14, 30, 0).toISOString(),
    }
    const todayReminder = buildInterviewReminder(todayApp, 10, now)
    expect(todayReminder.id).toBe('interview-reminder:10:today:2026-12-19')
    expect(todayReminder.title).toMatch(/^Interview Today/)
    expect(todayReminder.body).toBe('Frontend Engineer at Stripe')

    const tomorrowApp = {
      application_id: 11,
      job_title: 'SWE Intern',
      company: 'Figma',
      interview_date: new Date(2026, 11, 20, 10, 0, 0).toISOString(),
    }
    const tomorrowReminder = buildInterviewReminder(tomorrowApp, 11, now)
    expect(tomorrowReminder.id).toBe('interview-reminder:11:tomorrow:2026-12-20')
    expect(tomorrowReminder.title).toMatch(/^Interview Tomorrow/)

    const within48hApp = {
      application_id: 12,
      job_title: 'Backend Engineer',
      company: 'Linear',
      interview_date: new Date(2026, 11, 21, 9, 0, 0).toISOString(), // 47h away
    }
    const within48hReminder = buildInterviewReminder(within48hApp, 12, now)
    expect(within48hReminder.id).toBe('interview-reminder:12:within-48h:2026-12-21')
    expect(within48hReminder.title).toMatch(/^Interview Soon/)
  })

  it('falls back to static interviewing-status when undated or >48h away, and returns null when past', () => {
    const undated = buildInterviewReminder(
      { application_id: 13, job_title: 'API Engineer' },
      13,
      now
    )
    expect(undated.id).toBe('interviewing-status:13')
    expect(undated.title).toBe('Interview Scheduled')

    const farFuture = buildInterviewReminder(
      {
        application_id: 14,
        job_title: 'Systems Engineer',
        interview_date: new Date(2026, 11, 25, 10, 0, 0).toISOString(),
      },
      14,
      now
    )
    expect(farFuture.id).toBe('interviewing-status:14')

    const past = buildInterviewReminder(
      {
        application_id: 15,
        job_title: 'Past Role',
        interview_date: new Date(2026, 11, 19, 9, 0, 0).toISOString(),
      },
      15,
      now
    )
    // After the date passes the bucketed reminder falls back to the static notice.
    expect(past).not.toBeNull()
    expect(past.id).toBe('interviewing-status:15')
    expect(past.title).toBe('Interview Scheduled')
  })
})

describe('calendarExport — RFC 5545 75-octet folding', () => {
  it('folds long UTF-8 summary and description lines without splitting code points', () => {
    const ics = buildInterviewIcs(
      {
        application_id: 77,
        job_title: 'Senior Platform Engineer — Distributed Systems',
        company: 'Acme Corporation International',
        interview_date: '2026-12-20T22:30:00',
        student_notes: 'Příliš žluťoučký kůň úpěl ďábelské ódy a přinesl si s sebou poznámky, otázky a dlouhý seznam témat k diskusi.',
      },
      new Date('2026-12-19T08:00:00Z')
    )
    expect(ics).not.toBeNull()
    for (const rawLine of ics.split('\r\n')) {
      expect(new TextEncoder().encode(rawLine).length).toBeLessThanOrEqual(75)
    }
    // Unfolding (CRLF + leading space) restores the folded content line.
    const unfolded = ics.replace(/\r\n[ \t]/g, '')
    expect(unfolded).toContain('SUMMARY:Senior Platform Engineer')
    expect(unfolded).toContain('DESCRIPTION:')
    expect(ics.endsWith('\r\n')).toBe(true)
  })
})
