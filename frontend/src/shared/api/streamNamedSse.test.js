import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../utils/session', () => ({ endSession: vi.fn() }))

import { streamNamedSse } from './streamNamedSse'
import {
  getAuthToken,
  setAuthToken,
  __resetAuthTokenForTests,
} from '../utils/authToken'
import { endSession } from '../utils/session'

function sseResponse(frames, status = 200) {
  const text = frames.join('')
  const chunks = [new TextEncoder().encode(text)]
  let i = 0
  return {
    ok: status >= 200 && status < 300,
    status,
    body: {
      getReader: () => ({
        read: async () =>
          i < chunks.length
            ? { done: false, value: chunks[i++] }
            : { done: true, value: undefined },
      }),
    },
  }
}

const frame = (event, data) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

beforeEach(() => {
  vi.clearAllMocks()
  __resetAuthTokenForTests()
  setAuthToken('old-token')
  sessionStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('streamNamedSse', () => {
  it('parses named events and skips heartbeat comments', async () => {
    global.fetch = vi.fn(async () =>
      sseResponse([
        frame('state_sync', { phase: 'INTRO', remaining_sec: 2700 }),
        ': ping\n\n',
        frame('token', { delta: 'Hello.' }),
        frame('turn_complete', { turn_id: '7', phase_ended: false }),
      ]),
    )
    const events = []
    await streamNamedSse(
      'liveTurn',
      { sessionId: 's/1' },
      { text: 'hi' },
      {
        onEvent: (event, data) => events.push([event, data]),
      },
    )
    expect(events.map(([e]) => e)).toEqual([
      'state_sync',
      'token',
      'turn_complete',
    ])
    expect(global.fetch.mock.calls[0][0]).toContain(
      '/api/live-interview/s%2F1/turn',
    )
    expect(global.fetch.mock.calls[0][1].headers.Authorization).toBe(
      'Bearer old-token',
    )
  })

  it('retries once with the refreshed token after a 401', async () => {
    global.fetch = vi.fn(async (url, init) => {
      if (String(url).includes('/api/auth/refresh')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'new-token' }),
        }
      }
      if (init.headers.Authorization === 'Bearer new-token') {
        return sseResponse([frame('token', { delta: 'ok' })])
      }
      return sseResponse([], 401)
    })
    const events = []
    await streamNamedSse(
      'liveCopilot',
      { sessionId: 's1' },
      { prompt: 'q' },
      {
        onEvent: (event, data) => events.push([event, data]),
      },
    )
    expect(events).toEqual([['token', { delta: 'ok' }]])
    expect(getAuthToken()).toBe('new-token')
    expect(endSession).not.toHaveBeenCalled()
  })

  it('does not loop when refresh is unavailable: saves return URL, ends session, redirects with expiry reason, and throws 401', async () => {
    const originalLocation = window.location
    delete window.location
    window.location = {
      pathname: '/dashboard/interview/s1',
      search: '?mode=coding',
      hash: '',
      href: '',
    }

    try {
      global.fetch = vi.fn(async (url) => {
        if (String(url).includes('/api/auth/refresh')) {
          return {
            ok: false,
            status: 404,
            json: async () => ({ detail: 'not found' }),
          }
        }
        return sseResponse([], 401)
      })
      await expect(
        streamNamedSse(
          'liveTurn',
          { sessionId: 's1' },
          {},
          { onEvent: () => {} },
        ),
      ).rejects.toThrow('HTTP 401')
      // Exactly one turn attempt + one refresh attempt; no retry loop.
      expect(global.fetch.mock.calls).toHaveLength(2)
      expect(endSession).toHaveBeenCalled()
      expect(sessionStorage.getItem('post_login_redirect')).toBe(
        '/dashboard/interview/s1?mode=coding',
      )
      expect(window.location.href).toBe('/login?reason=session_expired')
    } finally {
      window.location = originalLocation
    }
  })

  it('exposes the server detail on a non-ok response (429 pacing)', async () => {
    global.fetch = vi.fn(async () => ({
      ok: false,
      status: 429,
      json: async () => ({
        detail: 'Please wait 2s between interviewer turns.',
      }),
    }))

    await expect(
      streamNamedSse(
        'liveTurn',
        { sessionId: 's1' },
        { text: 'hi' },
        { onEvent: () => {} },
      ),
    ).rejects.toMatchObject({
      status: 429,
      response: {
        status: 429,
        data: { detail: 'Please wait 2s between interviewer turns.' },
      },
    })
  })
})
