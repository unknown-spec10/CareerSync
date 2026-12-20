import { describe, expect, it } from 'vitest'
import { getApiError, getApiErrorAsync, parseCreditError } from './apiError'

const axiosError = (data, status = 400) => ({ response: { status, data } })

describe('getApiError — one user-facing string, every backend shape', () => {
  it('returns a plain HTTPException detail', () => {
    expect(getApiError(axiosError({ detail: 'Invalid credentials' }))).toBe('Invalid credentials')
  })

  it('flattens a Pydantic 422 detail array into readable text', () => {
    const error = axiosError(
      {
        detail: [
          { type: 'string_too_short', loc: ['body', 'code'], msg: 'String should have at least 4 characters' },
          { type: 'value_error', loc: ['body', 'email'], msg: 'value is not a valid email address' },
        ],
      },
      422
    )

    const message = getApiError(error)
    expect(message).toBe(
      'code: String should have at least 4 characters email: value is not a valid email address'
    )
  })

  it('never returns an object or array (the crash this guards against)', () => {
    const shapes = [
      { detail: [{ msg: 'boom' }] },
      { detail: { message: 'nested' } },
      { detail: { unexpected: true } },
      { detail: 42 },
      { detail: null },
      { message: 'top level' },
      { unexpected: 'shape' },
    ]

    for (const data of shapes) {
      expect(typeof getApiError(axiosError(data))).toBe('string')
    }
  })

  it('falls back when there is no response body at all', () => {
    expect(getApiError(new Error('Network Error'), 'Unable to reach the server')).toBe(
      'Unable to reach the server'
    )
    expect(getApiError(undefined, 'Fallback')).toBe('Fallback')
    expect(getApiError(axiosError({}), 'Fallback')).toBe('Fallback')
  })

  it('handles an empty-string detail without returning an empty message', () => {
    expect(getApiError(axiosError({ detail: '   ' }), 'Fallback')).toBe('Fallback')
  })

  it('accepts a nested message shape', () => {
    expect(getApiError(axiosError({ detail: { message: 'Try again later' } }))).toBe('Try again later')
  })
})

describe('getApiErrorAsync — decodes Blob error responses', () => {
  it('extracts detail from a JSON Blob response (e.g. 429 on responseType: blob)', async () => {
    const blob = new Blob(
      [JSON.stringify({ detail: 'Rate limit exceeded. Try again later.' })],
      { type: 'application/json' }
    )
    const message = await getApiErrorAsync(
      axiosError(blob, 429),
      'Failed to export your personal data'
    )
    expect(message).toBe('Rate limit exceeded. Try again later.')
  })

  it('flattens a Pydantic 422 detail array inside a JSON Blob', async () => {
    const blob = new Blob(
      [JSON.stringify({ detail: [{ loc: ['body', 'format'], msg: 'unsupported format' }] })],
      { type: 'application/json' }
    )
    expect(await getApiErrorAsync(axiosError(blob, 422), 'Fallback')).toBe(
      'format: unsupported format'
    )
  })

  it('returns plain-text Blob content when not valid JSON', async () => {
    const blob = new Blob(['Service temporarily unavailable'], { type: 'text/plain' })
    expect(await getApiErrorAsync(axiosError(blob, 503), 'Fallback')).toBe(
      'Service temporarily unavailable'
    )
  })

  it('falls back on empty or unreadable Blobs', async () => {
    const emptyBlob = new Blob(['   '], { type: 'application/json' })
    expect(await getApiErrorAsync(axiosError(emptyBlob, 500), 'Fallback')).toBe('Fallback')

    const brokenBlob = new Blob(['{}'], { type: 'application/json' })
    brokenBlob.text = () => Promise.reject(new Error('read error'))
    expect(await getApiErrorAsync(axiosError(brokenBlob, 500), 'Fallback')).toBe('Fallback')
  })

  it('delegates non-Blob errors directly to getApiError', async () => {
    expect(await getApiErrorAsync(axiosError({ detail: 'Too many requests' }, 429), 'Fallback')).toBe(
      'Too many requests'
    )
    expect(await getApiErrorAsync(new Error('Network Error'), 'Fallback')).toBe('Fallback')
  })
})

describe('parseCreditError — structured HTTP 402 extraction', () => {
  it('returns null for non-402 errors', () => {
    expect(parseCreditError(axiosError({ detail: 'Server error' }, 500))).toBeNull()
    expect(parseCreditError(null)).toBeNull()
  })

  it('extracts all structured 402 fields for daily_limit_reached', () => {
    const parsed = parseCreditError(
      axiosError(
        {
          detail: {
            message: 'Daily usage limit reached (20/20 credits used today). Remaining today: 0',
            reason: 'daily_limit_reached',
            is_premium: false,
            can_upgrade_to_resolve: false,
            daily_reset_at: '2026-12-21T00:00:00Z',
            next_refill_at: '2026-12-27T00:00:00Z',
            credits_used_today: 20,
            max_daily_credits: 20,
            remaining_today: 0,
          },
        },
        402
      )
    )

    expect(parsed).toMatchObject({
      status: 402,
      reason: 'daily_limit_reached',
      isPremium: false,
      canUpgradeToResolve: false,
      dailyResetAt: '2026-12-21T00:00:00Z',
      nextRefillAt: '2026-12-27T00:00:00Z',
      creditsUsedToday: 20,
      maxDailyCredits: 20,
      remainingToday: 0,
    })
  })

  it('infers daily_limit_reached and suppresses upgrade for legacy plain-string daily-cap 402', () => {
    const parsed = parseCreditError(
      axiosError({ detail: 'Daily usage limit reached (20/20 credits used today).' }, 402)
    )

    expect(parsed.reason).toBe('daily_limit_reached')
    expect(parsed.canUpgradeToResolve).toBe(false)
  })

  it('treats unknown legacy 402 strings as credit_charge_failed without an upgrade link', () => {
    const parsed = parseCreditError(
      axiosError({ detail: 'Could not charge credits for this session. Please try again.' }, 402)
    )
    expect(parsed.reason).toBe('credit_charge_failed')
    expect(parsed.canUpgradeToResolve).toBe(false)
  })

  it('infers daily_generation_limit_reached from the legacy learning-path cap message', () => {
    const parsed = parseCreditError(
      axiosError(
        { detail: 'Daily limit reached. You can only generate up to 2 learning paths per day.' },
        402
      )
    )
    expect(parsed.reason).toBe('daily_generation_limit_reached')
    expect(parsed.canUpgradeToResolve).toBe(false)
  })
})
