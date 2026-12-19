import { useCallback, useEffect, useRef, useState } from 'react'
import { copyTextToClipboard } from '../utils/clipboard'

const DEFAULT_TIMEOUT_MS = 1500
const DEFAULT_COPIED_MESSAGE = 'Copied to clipboard.'
const DEFAULT_FAILED_MESSAGE = 'Copy failed. Select and copy the text manually.'

/**
 * Shared clipboard copy hook with timed status reset and LiveRegion output.
 *
 * Wraps `copyTextToClipboard`, tracks `idle | copied | failed` states, clears
 * pending timers on unmount, and resets `liveMessage` before each attempt so
 * repeated clicks re-announce cleanly in assistive technologies.
 */
export function useCopyStatus({
  timeoutMs = DEFAULT_TIMEOUT_MS,
  copiedMessage = DEFAULT_COPIED_MESSAGE,
  failedMessage = DEFAULT_FAILED_MESSAGE,
} = {}) {
  const [status, setStatus] = useState('idle')
  const [liveMessage, setLiveMessage] = useState('')
  const timerRef = useRef(null)
  const mountedRef = useRef(true)
  const requestIdRef = useRef(0)

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearTimer()
    }
  }, [clearTimer])

  const reset = useCallback(() => {
    requestIdRef.current += 1
    clearTimer()
    setStatus('idle')
    setLiveMessage('')
  }, [clearTimer])

  const copy = useCallback(
    async (text, overrides = {}) => {
      const value = typeof text === 'string' ? text : ''
      if (!value) return false

      const requestId = requestIdRef.current + 1
      requestIdRef.current = requestId
      clearTimer()
      // Clear before the async clipboard write so repeated clicks within the
      // active timeout window still trigger a fresh LiveRegion announcement.
      setLiveMessage('')

      const ok = await copyTextToClipboard(value)
      if (!mountedRef.current || requestIdRef.current !== requestId) {
        return ok
      }

      const nextStatus = ok ? 'copied' : 'failed'
      const nextMessage = ok
        ? (overrides.copiedMessage ?? copiedMessage)
        : (overrides.failedMessage ?? failedMessage)

      setStatus(nextStatus)
      setLiveMessage(nextMessage)

      if (timeoutMs > 0) {
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          if (!mountedRef.current || requestIdRef.current !== requestId) return
          setStatus('idle')
          setLiveMessage('')
        }, timeoutMs)
      }

      return ok
    },
    [clearTimer, copiedMessage, failedMessage, timeoutMs]
  )

  return {
    status,
    copied: status === 'copied',
    failed: status === 'failed',
    liveMessage,
    copy,
    reset,
  }
}
