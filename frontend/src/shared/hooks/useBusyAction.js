import { useCallback } from 'react'

/**
 * Shared helper for keeping busy action buttons focusable (WCAG 2.2 SC 2.4.3).
 *
 * Replaces native `disabled` during async work with `aria-disabled="true"`,
 * `aria-busy="true"`, and guarded click handlers that call `preventDefault()`
 * (blocking duplicate clicks and `type="submit"` form submissions across
 * browsers without ejecting keyboard focus to `document.body`).
 */
export function useBusyAction(busy, { disabled = false, onBlocked = null } = {}) {
  const isBusy = Boolean(busy)
  const isBlocked = isBusy || Boolean(disabled)

  const handleBlocked = useCallback(
    (event, blockedHandler) => {
      event?.preventDefault?.()
      event?.stopPropagation?.()
      ;(blockedHandler || onBlocked)?.(event)
    },
    [onBlocked]
  )

  const guard = useCallback(
    (handler, { onBlocked: blockedHandler } = {}) => (event) => {
      if (isBlocked) {
        handleBlocked(event, blockedHandler)
        return
      }
      return handler?.(event)
    },
    [handleBlocked, isBlocked]
  )

  const getButtonProps = useCallback(
    ({ onClick, onBlocked: blockedHandler, ...rest } = {}) => ({
      ...rest,
      'aria-disabled': isBlocked ? 'true' : undefined,
      'aria-busy': isBusy ? 'true' : undefined,
      onClick: (event) => {
        if (isBlocked) {
          handleBlocked(event, blockedHandler)
          return
        }
        onClick?.(event)
      },
    }),
    [handleBlocked, isBlocked, isBusy]
  )

  return { guard, getButtonProps }
}
