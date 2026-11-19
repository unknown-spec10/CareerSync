import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ENDPOINTS,
  abandonBeaconUrl,
  endpointUrl,
  oauthRedirectUrl,
  resumePreviewUrl,
} from '../shared/api/endpoints'
import { scanApiContract } from '../../scripts/audit-ui-feedback.mjs'

const EXPECTED = {
  interviewHint: { method: 'GET', path: '/api/interview/hint/:answerId' },
  interviewSkillGap: { method: 'GET', path: '/api/interview/skill-gap-analysis/:sessionId' },
  interviewFeedback: { method: 'GET', path: '/api/interview/feedback/:questionId' },
  interviewAbandonBeacon: { method: 'POST', path: '/api/interview/abandon-beacon/:sessionId' },
  googleLogin: { method: 'GET', path: '/api/auth/google/login' },
  resumePreview: { method: 'GET', path: '/api/student/resume/preview' },
}

const source = (relative) => readFileSync(path.resolve(relative), 'utf8')

describe('non-axios endpoint registry', () => {
  it('declares the six transport URLs with a static method and path', () => {
    expect(Object.keys(ENDPOINTS).sort()).toEqual(Object.keys(EXPECTED).sort())
    for (const [name, entry] of Object.entries(EXPECTED)) {
      expect(ENDPOINTS[name]).toEqual(entry)
      expect(entry.method).toMatch(/^[A-Z]+$/)
      expect(entry.path).toMatch(/^\/api\//)
    }
  })

  it('builds the SSE URLs from the registry, encoding path params', () => {
    expect(endpointUrl('interviewHint', { answerId: 'ans 1' }))
      .toBe('/api/interview/hint/ans%201')
    expect(endpointUrl('interviewSkillGap', { sessionId: 'sess/9' }))
      .toBe('/api/interview/skill-gap-analysis/sess%2F9')
    expect(endpointUrl('interviewFeedback', { questionId: 101 }))
      .toBe('/api/interview/feedback/101')
  })

  it('builds the beacon, OAuth and preview URLs from the same entries', () => {
    expect(abandonBeaconUrl('sess-1', 'hmac token'))
      .toBe('/api/interview/abandon-beacon/sess-1?abandon_token=hmac%20token')

    expect(oauthRedirectUrl('student'))
      .toBe(`${window.location.origin}/api/auth/google/login?role=student`)

    expect(resumePreviewUrl('tok en')).toBe('/api/student/resume/preview?token=tok%20en')
    expect(resumePreviewUrl('')).toBe('')
  })

  it('keeps every non-axios call site building its URL from the registry', () => {
    const sites = [
      ['src/features/interview/hooks/useInterviewSession.js', /\/api\/interview\/(?:hint|abandon-beacon)/],
      ['src/features/interview/components/SkillGapModal.jsx', /\/api\/interview\/skill-gap-analysis/],
      ['src/features/interview/pages/InterviewResultsPage.jsx', /\/api\/interview\/feedback/],
      ['src/features/profile/hooks/usePreviewToken.js', /\/api\/student\/resume\/preview['"`]/],
      ['src/features/auth/pages/LoginPage.jsx', /\/api\/auth\/google\/login/],
    ]
    for (const [file, inlinePath] of sites) {
      expect(source(file), `${file} must not inline the endpoint path`).not.toMatch(inlinePath)
    }

    // No raw transport may resolve a path itself; both must go through the registry.
    const transports = [
      'src/features/interview/hooks/useInterviewSession.js',
      'src/features/interview/components/SkillGapModal.jsx',
      'src/features/interview/pages/InterviewResultsPage.jsx',
    ]
    for (const file of transports) {
      expect(source(file), `${file} must use fetchEndpoint`).not.toMatch(/fetch\(\s*apiUrl\(/)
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
