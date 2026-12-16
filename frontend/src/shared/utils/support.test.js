import { describe, expect, it } from 'vitest'
import {
  MAX_MAILTO_BODY_LENGTH,
  MAX_MAILTO_ENCODED_BODY_LENGTH,
  buildSupportMailto,
} from './support'

describe('buildSupportMailto', () => {
  it('omits query strings, stack traces, and component stacks from the prefilled email', () => {
    const error = Object.assign(new Error('Something failed'), {
      stack: 'SECRET_STACK_FRAME',
    })
    const href = buildSupportMailto({
      route: '/verify-code?email=student@example.com&token=abc',
      error,
      errorInfo: { componentStack: 'SECRET_COMPONENT_STACK' },
    })
    const params = new URLSearchParams(href.split('?')[1])
    const body = params.get('body')
    expect(body).toContain('Route: /verify-code')
    expect(body).toContain('Error: Error: Something failed')
    expect(body).not.toContain('email=')
    expect(body).not.toContain('SECRET_STACK_FRAME')
    expect(body).not.toContain('SECRET_COMPONENT_STACK')
  })

  it('caps both raw and percent-encoded mailto bodies while keeping the truncation marker', () => {
    const href = buildSupportMailto({ error: '😀'.repeat(1200) })
    const params = new URLSearchParams(href.split('?')[1])
    const body = params.get('body')
    expect(body.length).toBeLessThanOrEqual(MAX_MAILTO_BODY_LENGTH)
    expect(body).toContain('... (truncated)')
    const encodedBody = href.split('&body=')[1]
    expect(encodedBody.length).toBeLessThanOrEqual(MAX_MAILTO_ENCODED_BODY_LENGTH)
  })
})
