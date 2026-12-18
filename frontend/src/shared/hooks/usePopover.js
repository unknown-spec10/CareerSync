import { useCallback, useEffect, useId, useRef, useState } from 'react'

/**
 * Shared progressive-enhancement popover hook for non-modal disclosure panels.
 *
 * - Uses native `popover="auto"` and `popovertarget` when the Popover API is
 *   supported, and falls back to `hidden` with `Escape` and outside-pointer
 *   handlers when unsupported.
 * - Exposes WCAG 2.2 SC 4.1.2 disclosure semantics: `aria-expanded` and
 *   `aria-controls` on the trigger, and `role="region"` plus `aria-label` or
 *   `aria-labelledby` on the panel.
 * - Restores focus to the trigger when dismissed via `Escape` or
 *   `close({ restoreFocus: true })`, and skips focus restoration on outside
 *   pointer clicks or route navigation (`close({ restoreFocus: false })`).
 */
export function usePopover({ id, label, labelledBy, onOpen } = {}) {
  const generatedId = useId()
  const panelId = id || generatedId
  const triggerRef = useRef(null)
  const panelRef = useRef(null)
  const onOpenRef = useRef(onOpen)
  onOpenRef.current = onOpen

  const [isOpen, setIsOpen] = useState(false)

  const supportsPopover =
    typeof window !== 'undefined' &&
    typeof HTMLElement !== 'undefined' &&
    'popover' in HTMLElement.prototype

  const close = useCallback(
    ({ restoreFocus = false } = {}) => {
      if (supportsPopover) {
        if (
          !restoreFocus &&
          panelRef.current &&
          document.activeElement instanceof HTMLElement &&
          panelRef.current.contains(document.activeElement)
        ) {
          // Native `hidePopover()` automatically restores focus to the trigger
          // (`previouslyFocusedElement`) whenever focus is inside the popover.
          // Blurring first prevents pulling focus back on navigation/dismiss.
          document.activeElement.blur()
        }
        try {
          panelRef.current?.hidePopover?.()
        } catch {
          // Popover may already be closed.
        }
      }
      setIsOpen(false)
      if (restoreFocus) {
        triggerRef.current?.focus?.()
      }
    },
    [supportsPopover]
  )

  // Sync open state with the native Popover API's `toggle` event.
  useEffect(() => {
    if (!supportsPopover) return undefined
    const panel = panelRef.current
    if (!panel) return undefined

    const handleToggle = (event) => {
      const nextOpen = event.newState === 'open'
      setIsOpen(nextOpen)
      if (nextOpen) {
        onOpenRef.current?.()
      }
    }

    panel.addEventListener('toggle', handleToggle)
    return () => panel.removeEventListener('toggle', handleToggle)
  }, [supportsPopover])

  // Keyboard Escape dismissal closes the popover. Restore focus to the trigger
  // only when focus is inside the popover/trigger; otherwise leave focus where
  // the user put it and avoid claiming Escape from another dialog.
  useEffect(() => {
    if (!isOpen) return undefined

    const handleKeyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const active = document.activeElement
      const focusInside = Boolean(
        (panelRef.current && panelRef.current.contains(active)) ||
          (triggerRef.current && triggerRef.current.contains(active))
      )
      if (focusInside) event.preventDefault()
      close({ restoreFocus: focusInside })
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, close])

  // Fallback outside-pointer dismissal when native `popover="auto"` light
  // dismiss is unavailable. Skips focus restoration so clicking another
  // control does not pull focus back to the trigger.
  useEffect(() => {
    if (supportsPopover || !isOpen) return undefined

    const handlePointerDown = (event) => {
      const target = event.target
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return
      }
      close({ restoreFocus: false })
    }

    document.addEventListener('pointerdown', handlePointerDown)
    return () => document.removeEventListener('pointerdown', handlePointerDown)
  }, [supportsPopover, isOpen, close])

  const handleFallbackClick = useCallback(() => {
    setIsOpen((prev) => {
      const next = !prev
      if (next) {
        onOpenRef.current?.()
      }
      return next
    })
  }, [])

  const triggerProps = {
    ref: triggerRef,
    type: 'button',
    popovertarget: supportsPopover ? panelId : undefined,
    'aria-expanded': isOpen,
    'aria-controls': panelId,
    onClick: supportsPopover ? undefined : handleFallbackClick,
  }

  const panelProps = {
    ref: panelRef,
    id: panelId,
    role: 'region',
    'aria-labelledby': labelledBy || undefined,
    'aria-label': labelledBy ? undefined : (label || undefined),
    popover: supportsPopover ? 'auto' : undefined,
    hidden: !supportsPopover && !isOpen ? true : undefined,
  }

  return {
    isOpen,
    close,
    supportsPopover,
    triggerRef,
    panelRef,
    triggerProps,
    panelProps,
  }
}

export default usePopover
