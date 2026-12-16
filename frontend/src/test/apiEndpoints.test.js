import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ENDPOINTS,
  endpointUrl,
  oauthRedirectUrl,
  resumePreviewUrl,
  resumeDownloadUrl,
} from '../shared/api/endpoints'
import { scanApiContract } from '../../scripts/audit-ui-feedback.mjs'

const EXPECTED = {
  liveTurn: { method: 'POST', path: '/api/live-interview/:sessionId/turn' },
  liveCopilot: { method: 'POST', path: '/api/live-interview/:sessionId/copilot' },
  liveEvents: { method: 'POST', path: '/api/live-interview/:sessionId/events' },
  googleLogin: { method: 'GET', path: '/api/auth/google/login' },
  resumePreview: { method: 'GET', path: '/api/student/resume/preview' },
  resumeDownload: { method: 'GET', path: '/api/student/resume/preview?download=1' },
}

const source = (relative) => readFileSync(path.resolve(relative), 'utf8')

describe('non-axios endpoint registry', () => {
  it('declares the transport URLs with a static method and path', () => {
    expect(Object.keys(ENDPOINTS).sort()).toEqual(Object.keys(EXPECTED).sort())
    for (const [name, entry] of Object.entries(EXPECTED)) {
      expect(ENDPOINTS[name]).toEqual(entry)
      expect(entry.method).toMatch(/^[A-Z]+$/)
      expect(entry.path).toMatch(/^\/api\//)
    }
  })

  it('builds the SSE and keepalive URLs from the registry, encoding path params', () => {
    expect(endpointUrl('liveTurn', { sessionId: 'sess/9' }))
      .toBe('/api/live-interview/sess%2F9/turn')
    expect(endpointUrl('liveCopilot', { sessionId: 'sess 1' }))
      .toBe('/api/live-interview/sess%201/copilot')
    expect(endpointUrl('liveEvents', { sessionId: 'sess/2' }))
      .toBe('/api/live-interview/sess%2F2/events')
  })

  it('builds the OAuth and preview URLs from the same entries', () => {
    expect(oauthRedirectUrl('student'))
      .toBe(`${window.location.origin}/api/auth/google/login?role=student`)

    expect(resumePreviewUrl('tok en')).toBe('/api/student/resume/preview?token=tok%20en')
    expect(resumePreviewUrl('')).toBe('')
    expect(resumeDownloadUrl()).toBe('/api/student/resume/preview?download=1')
  })

  it('keeps every non-axios call site building its URL from the registry', () => {
    const sites = [
      ['src/features/interview/hooks/useLiveInterview.js', /\/api\/live-interview\/[^'"`]*\/(?:turn|copilot|events)/],
      ['src/features/interview/pages/InterviewResultsPage.jsx', /\/api\/interview\/feedback/],
      ['src/features/profile/hooks/usePreviewToken.js', /\/api\/student\/resume\/preview['"`]/],
      ['src/features/auth/pages/LoginPage.jsx', /\/api\/auth\/google\/login/],
    ]
    for (const [file, inlinePath] of sites) {
      expect(source(file), `${file} must not inline the endpoint path`).not.toMatch(inlinePath)
    }

    // No raw transport may resolve a path itself; both must go through the registry.
    const transports = [
      'src/features/interview/hooks/useLiveInterview.js',
      'src/features/interview/pages/InterviewResultsPage.jsx',
    ]
    for (const file of transports) {
      expect(source(file), `${file} must use endpointUrl from the endpoint registry`).not.toMatch(/fetch\(\s*apiUrl\(/)
    }
  })

  it('is visible to the API-contract analyzer', () => {
    const result = scanApiContract()
    expect(result.registryCalls).toHaveLength(6)
    expect(result.calls.length).toBe(result.axiosCalls.length + 6)
    // The audit must not parse the doc comment in the registry as a call.
    expect(result.calls.some((call) => call.path === '/api/...')).toBe(false)
  })
})
