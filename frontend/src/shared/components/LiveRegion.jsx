import { useEffect, useRef, useState } from 'react'
import { useDebounce } from '../hooks/useDebounce'

/**
 * Persistent visually-hidden ARIA live region (WCAG 2.2 SC 4.1.3 / ARIA22 & ARIA19).
 *
 * Stays mounted in the DOM so assistive technologies reliably register the node
 * before status text updates. Suppresses initial-mount announcements by default
 * and optionally debounces rapid text changes via `useDebounce`.
 *
 * Defaults to `politeness="polite"` (`role="status"`, `aria-live="polite"`).
 * Pass `politeness="assertive"` (`role="alert"`, `aria-live="assertive"`) for
 * urgent time-sensitive warnings.
 */
export default function LiveRegion({
  message = '',
  debounceMs = 0,
  announceOnMount = false,
  politeness = 'polite',
  className = 'sr-only',
  ...rest
}) {
  const normalizedMessage = message == null ? '' : String(message)
  const delay = debounceMs > 0 ? debounceMs : 0
  const debouncedMessage = useDebounce(normalizedMessage, delay)
  const effectiveMessage = delay > 0 ? debouncedMessage : normalizedMessage
  const isAssertive = politeness === 'assertive'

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

  const hasChangedSinceMount = effectiveMessage !== initialMessageRef.current

  return (
    <div
      role={isAssertive ? 'alert' : 'status'}
      aria-live={isAssertive ? 'assertive' : 'polite'}
      aria-atomic="true"
      className={className}
      {...rest}
    >
      {canAnnounce || hasChangedSinceMount ? effectiveMessage : ''}
    </div>
  )
}
