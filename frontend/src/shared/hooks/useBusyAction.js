import { useCallback } from 'react'

/**
 * Shared helper for keeping busy action buttons focusable (WCAG 2.2 SC 2.4.3).
 *
 * Replaces native `disabled` during async work with `aria-disabled="true"`,
 * `aria-busy="true"`, and guarded click handlers that call `preventDefault()`
 * (blocking duplicate clicks and `type="submit"` form submissions across
 * browsers without ejecting keyboard focus to `document.body`).
 */
export function useBusyAction(busy, { disabled = false } = {}) {
  const isBusy = Boolean(busy)
  const isBlocked = isBusy || Boolean(disabled)

  const guard = useCallback(
    (handler) => (event) => {
      if (isBlocked) {
        event?.preventDefault?.()
        event?.stopPropagation?.()
        return
      }
      return handler?.(event)
    },
    [isBlocked]
  )

  const getButtonProps = useCallback(
    ({ onClick, ...rest } = {}) => ({
      ...rest,
      'aria-disabled': isBlocked ? 'true' : undefined,
      'aria-busy': isBusy ? 'true' : undefined,
      onClick: (event) => {
        if (isBlocked) {
          event?.preventDefault?.()
          event?.stopPropagation?.()
          return
        }
        onClick?.(event)
      },
    }),
    [isBlocked, isBusy]
  )

  return {
    busy: isBusy,
    disabled: isBlocked,
    ariaDisabled: isBlocked ? 'true' : undefined,
    ariaBusy: isBusy ? 'true' : undefined,
    guard,
    getButtonProps,
  }
}
