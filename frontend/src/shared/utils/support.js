export const SUPPORT_EMAIL = 'support@careersync.com'
export const MAX_MAILTO_BODY_LENGTH = 1500
export const MAX_MAILTO_ENCODED_BODY_LENGTH = 3500

const TRUNCATION_SUFFIX = '\n... (truncated)'

function truncateBody(body, maxLength = MAX_MAILTO_BODY_LENGTH) {
  if (body.length <= maxLength) return body
  const sliceLength = Math.max(0, maxLength - TRUNCATION_SUFFIX.length)
  return `${body.slice(0, sliceLength)}${TRUNCATION_SUFFIX}`
}

function truncateEncodedBody(body, maxLength = MAX_MAILTO_ENCODED_BODY_LENGTH) {
  if (encodeURIComponent(body).length <= maxLength) return body
  let end = body.length
  while (end > 0 && encodeURIComponent(body.slice(0, end) + TRUNCATION_SUFFIX).length > maxLength) {
    end = Math.max(0, end - Math.max(1, Math.ceil((encodeURIComponent(body.slice(0, end)).length - maxLength) / 3)))
  }
  return `${body.slice(0, end)}${TRUNCATION_SUFFIX}`
}

/**
 * Build a prefilled mailto: link to CareerSync support with context and
 * optional error diagnostics truncated to stay within mail client URL limits.
 * Query strings and stack/component stacks are deliberately omitted so PII or
 * internals never leak into a prefilled email; route is pathname-only.
 */
export function buildSupportMailto({
  subject,
  error,
  route,
  timestamp,
  userAgent,
} = {}) {
  const resolvedSubject = subject || (error ? 'CareerSync Bug Report' : 'CareerSync Support Request')
  const resolvedRoute = (route ??
    (typeof window !== 'undefined' ? window.location.pathname : 'unknown')
  ).split(/[?#]/)[0]
  const resolvedTimestamp = timestamp || new Date().toISOString()
  const resolvedAgent =
    userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown')

  const lines = [
    'Hi CareerSync Support,',
    '',
    error ? 'I ran into an unexpected error while using CareerSync.' : 'I need help with the following issue:',
    '',
    'Details:',
    `Route: ${resolvedRoute}`,
    `Time: ${resolvedTimestamp}`,
    `Browser: ${resolvedAgent}`,
  ]

  if (error) {
    const errorMessage = typeof error === 'string' ? error : error.toString()
    lines.push('', `Error: ${errorMessage}`)
  }

  const body = truncateEncodedBody(truncateBody(lines.join('\n')))
  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(resolvedSubject)}&body=${encodeURIComponent(body)}`
}
