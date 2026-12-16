import { describe, expect, it } from 'vitest'
import { getApiError } from './apiError'

const axiosError = (data, status = 400) => ({ response: { status, data } })

describe('getApiError — one user-facing string, every backend shape', () => {
  it('returns a plain HTTPException detail', () => {
    expect(getApiError(axiosError({ detail: 'Invalid credentials' }))).toBe(
      'Invalid credentials',
    )
  })

  it('flattens a Pydantic 422 detail array into readable text', () => {
    const error = axiosError(
      {
        detail: [
          {
            type: 'string_too_short',
            loc: ['body', 'code'],
            msg: 'String should have at least 4 characters',
          },
          {
            type: 'value_error',
            loc: ['body', 'email'],
            msg: 'value is not a valid email address',
          },
        ],
      },
      422,
    )

    const message = getApiError(error)
    expect(message).toBe(
      'code: String should have at least 4 characters email: value is not a valid email address',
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
    expect(
      getApiError(new Error('Network Error'), 'Unable to reach the server'),
    ).toBe('Unable to reach the server')
    expect(getApiError(undefined, 'Fallback')).toBe('Fallback')
    expect(getApiError(axiosError({}), 'Fallback')).toBe('Fallback')
  })

  it('handles an empty-string detail without returning an empty message', () => {
    expect(getApiError(axiosError({ detail: '   ' }), 'Fallback')).toBe(
      'Fallback',
    )
  })

  it('accepts a nested message shape', () => {
    expect(
      getApiError(axiosError({ detail: { message: 'Try again later' } })),
    ).toBe('Try again later')
  })
})
