/**
 * Input sanitization utilities to prevent XSS attacks
 * Provides functions to clean user input before rendering or storing
 */

/**
 * Validate and sanitize email address
 */
export function sanitizeEmail(email) {
  if (typeof email !== 'string') return ''
  
  const trimmed = email.trim().toLowerCase()
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
  
  return emailRegex.test(trimmed) ? trimmed : ''
}

export default {
  sanitizeEmail,
}
