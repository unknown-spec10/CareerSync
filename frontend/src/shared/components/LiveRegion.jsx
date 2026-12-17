import { useEffect, useRef, useState } from 'react'
import { useDebounce } from '../hooks/useDebounce'

/**
 * Persistent visually-hidden polite ARIA live region (WCAG 2.2 SC 4.1.3 / ARIA22).
 *
 * Stays mounted in the DOM so assistive technologies reliably register the node
 * before status text updates. Suppresses initial-mount announcements by default
 * and optionally debounces rapid text changes via `useDebounce`.
 */
export default function LiveRegion({
  message = '',
  debounceMs = 0,
  announceOnMount = false,
  className = 'sr-only',
  ...rest
}) {
  const normalizedMessage = message == null ? '' : String(message)
  const delay = debounceMs > 0 ? debounceMs : 0
  const debouncedMessage = useDebounce(normalizedMessage, delay)
  const effectiveMessage = delay > 0 ? debouncedMessage : normalizedMessage

  const initialMessageRef = useRef(effectiveMessage)
  const [canAnnounce, setCanAnnounce] = useState(Boolean(announceOnMount))

  useEffect(() => {
    if (announceOnMount) {
      setCanAnnounce(true)
      return
    }
    if (!canAnnounce && effectiveMessage !== initialMessageRef.current) {
      setCanAnnounce(true)
    }
  }, [announceOnMount, canAnnounce, effectiveMessage])

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={className}
      {...rest}
    >
      {canAnnounce ? effectiveMessage : ''}
    </div>
  )
}
