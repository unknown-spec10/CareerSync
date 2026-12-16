export const SUPPORT_EMAIL = 'support@careersync.com'
export const MAX_MAILTO_BODY_LENGTH = 1500

const TRUNCATION_SUFFIX = '\n... (truncated)'

function truncateBody(body, maxLength = MAX_MAILTO_BODY_LENGTH) {
  if (body.length <= maxLength) return body
  const sliceLength = Math.max(0, maxLength - TRUNCATION_SUFFIX.length)
  return `${body.slice(0, sliceLength)}${TRUNCATION_SUFFIX}`
}

/**
 * Build a prefilled mailto: link to CareerSync support with context and
 * optional error diagnostics truncated to stay within mail client URL limits.
 */
export function buildSupportMailto({
  subject,
  error,
  errorInfo,
  route,
  timestamp,
  userAgent,
} = {}) {
  const resolvedSubject = subject || (error ? 'CareerSync Bug Report' : 'CareerSync Support Request')
  const resolvedRoute =
    route ??
    (typeof window !== 'undefined'
      ? `${window.location.pathname}${window.location.search}`
      : 'unknown')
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
    if (typeof error === 'object' && error.stack) {
      lines.push('', 'Stack trace:', error.stack)
    }
  }

  if (errorInfo?.componentStack) {
    lines.push('', 'Component stack:', errorInfo.componentStack.trim())
  }

  const body = truncateBody(lines.join('\n'))
  return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(resolvedSubject)}&body=${encodeURIComponent(body)}`
}
