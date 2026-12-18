import {
  Children,
  cloneElement,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'

const VIEWPORT_PADDING = 8
const DEFAULT_OFFSET = 8
const DEFAULT_CLOSE_DELAY = 150

function assignRef(ref, node) {
  if (!ref) return
  if (typeof ref === 'function') {
    ref(node)
  } else {
    ref.current = node
  }
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), Math.max(min, max))
}

function computeTooltipPosition(triggerRect, tooltipRect, placement, offset) {
  const viewportWidth = window.innerWidth || 0
  const viewportHeight = window.innerHeight || 0
  const tooltipWidth = tooltipRect.width || 0
  const tooltipHeight = tooltipRect.height || 0

  let top = 0
  let left = 0

  if (placement === 'left') {
    left = triggerRect.left - offset - tooltipWidth
    if (left < VIEWPORT_PADDING && triggerRect.right + offset + tooltipWidth + VIEWPORT_PADDING <= viewportWidth) {
      left = triggerRect.right + offset
    }
    top = triggerRect.top + triggerRect.height / 2 - tooltipHeight / 2
  } else if (placement === 'top') {
    left = triggerRect.left + triggerRect.width / 2 - tooltipWidth / 2
    top = triggerRect.top - offset - tooltipHeight
    if (top < VIEWPORT_PADDING && triggerRect.bottom + offset + tooltipHeight + VIEWPORT_PADDING <= viewportHeight) {
      top = triggerRect.bottom + offset
    }
  } else if (placement === 'bottom') {
    left = triggerRect.left + triggerRect.width / 2 - tooltipWidth / 2
    top = triggerRect.bottom + offset
    if (
      viewportHeight > 0 &&
      top + tooltipHeight + VIEWPORT_PADDING > viewportHeight &&
      triggerRect.top - offset - tooltipHeight >= VIEWPORT_PADDING
    ) {
      top = triggerRect.top - offset - tooltipHeight
    }
  } else {
    // Default: 'right'
    left = triggerRect.right + offset
    if (
      viewportWidth > 0 &&
      left + tooltipWidth + VIEWPORT_PADDING > viewportWidth &&
      triggerRect.left - offset - tooltipWidth >= VIEWPORT_PADDING
    ) {
      left = triggerRect.left - offset - tooltipWidth
    }
    top = triggerRect.top + triggerRect.height / 2 - tooltipHeight / 2
  }

  if (viewportWidth > 0) {
    left = clamp(left, VIEWPORT_PADDING, viewportWidth - tooltipWidth - VIEWPORT_PADDING)
  }
  if (viewportHeight > 0) {
    top = clamp(top, VIEWPORT_PADDING, viewportHeight - tooltipHeight - VIEWPORT_PADDING)
  }

  return { top, left }
}

function isTriggerOutOfBounds(triggerRect, scrollTarget) {
  if (triggerRect.width === 0 && triggerRect.height === 0) {
    return false
  }

  const viewportWidth = window.innerWidth || 0
  const viewportHeight = window.innerHeight || 0
  if (
    viewportHeight > 0 &&
    (triggerRect.bottom <= 0 || triggerRect.top >= viewportHeight)
  ) {
    return true
  }
  if (
    viewportWidth > 0 &&
    (triggerRect.right <= 0 || triggerRect.left >= viewportWidth)
  ) {
    return true
  }

  if (
    scrollTarget &&
    scrollTarget !== document &&
    scrollTarget !== document.documentElement &&
    scrollTarget !== document.body &&
    typeof scrollTarget.getBoundingClientRect === 'function'
  ) {
    const containerRect = scrollTarget.getBoundingClientRect()
    if (
      containerRect.height > 0 &&
      (triggerRect.bottom <= containerRect.top || triggerRect.top >= containerRect.bottom)
    ) {
      return true
    }
    if (
      containerRect.width > 0 &&
      (triggerRect.right <= containerRect.left || triggerRect.left >= containerRect.right)
    ) {
      return true
    }
  }

  return false
}

/**
 * Shared portal tooltip satisfying WCAG 2.2 SC 1.4.13 (hoverable, dismissible,
 * persistent) and SC 2.1.1 (keyboard operable).
 *
 * Renders into `document.body` via `createPortal` so scrolling ancestors with
 * `overflow-y-auto` never clip it, and keeps accessible names clean by only
 * attaching `aria-describedby` when `describeTrigger` is explicitly enabled
 * for supplemental descriptions.
 */
export default function Tooltip({
  content,
  children,
  disabled = false,
  placement = 'right',
  offset = DEFAULT_OFFSET,
  closeDelay = DEFAULT_CLOSE_DELAY,
  describeTrigger = false,
  className = '',
}) {
  const tooltipId = useId()
  const triggerRef = useRef(null)
  const tooltipRef = useRef(null)
  const closeTimerRef = useRef(null)
  const triggerHoveredRef = useRef(false)
  const tooltipHoveredRef = useRef(false)
  const focusedRef = useRef(false)
  const pointerDownRef = useRef(false)

  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState({ top: 0, left: 0 })

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }, [])

  const closeImmediately = useCallback(() => {
    clearCloseTimer()
    setOpen(false)
  }, [clearCloseTimer])

  const scheduleClose = useCallback(() => {
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      if (!triggerHoveredRef.current && !tooltipHoveredRef.current && !focusedRef.current) {
        setOpen(false)
      }
    }, closeDelay)
  }, [clearCloseTimer, closeDelay])

  const updatePosition = useCallback((scrollTarget = null) => {
    const triggerEl = triggerRef.current
    const tooltipEl = tooltipRef.current
    if (!triggerEl || !tooltipEl) return

    const triggerRect = triggerEl.getBoundingClientRect()
    if (scrollTarget && isTriggerOutOfBounds(triggerRect, scrollTarget)) {
      triggerHoveredRef.current = false
      tooltipHoveredRef.current = false
      focusedRef.current = false
      closeImmediately()
      return
    }

    const tooltipRect = tooltipEl.getBoundingClientRect()
    setPosition(computeTooltipPosition(triggerRect, tooltipRect, placement, offset))
  }, [closeImmediately, offset, placement])

  useEffect(() => {
    if (disabled || !content) {
      triggerHoveredRef.current = false
      tooltipHoveredRef.current = false
      focusedRef.current = false
      pointerDownRef.current = false
      closeImmediately()
      return
    }
    // If the trigger already had keyboard focus while tooltips were disabled
    // (e.g. the sidebar collapse toggled), open on the enabled render.
    if (triggerRef.current && document.activeElement === triggerRef.current) {
      focusedRef.current = true
      setOpen(true)
    }
  }, [disabled, content, closeImmediately])

  useEffect(() => {
    return () => {
      clearCloseTimer()
    }
  }, [clearCloseTimer])

  useLayoutEffect(() => {
    if (!open || disabled || !content) return
    updatePosition()
  }, [open, disabled, content, updatePosition])

  useEffect(() => {
    if (!open || disabled || !content) return undefined

    const handleScroll = (event) => {
      updatePosition(event.target)
    }
    const handleResize = () => {
      updatePosition()
    }
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        // Dismiss without moving focus or blocking Escape in open dialogs.
        focusedRef.current = false
        triggerHoveredRef.current = false
        tooltipHoveredRef.current = false
        closeImmediately()
      }
    }

    window.addEventListener('scroll', handleScroll, true)
    window.addEventListener('resize', handleResize)
    document.addEventListener('keydown', handleKeyDown)

    return () => {
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', handleResize)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, disabled, content, updatePosition, closeImmediately])

  if (disabled || !content) {
    return children
  }
  const child = Children.only(children)
  if (!isValidElement(child)) {
    return children
  }

  const childRef = child.ref
  const mergedRef = (node) => {
    triggerRef.current = node
    assignRef(childRef, node)
  }

  const handleTriggerPointerDown = (event) => {
    pointerDownRef.current = true
    child.props.onPointerDown?.(event)
  }

  const handleTriggerMouseDown = (event) => {
    pointerDownRef.current = true
    child.props.onMouseDown?.(event)
  }

  const handleTriggerPointerUp = (event) => {
    pointerDownRef.current = false
    child.props.onPointerUp?.(event)
  }

  const handleTriggerMouseUp = (event) => {
    pointerDownRef.current = false
    child.props.onMouseUp?.(event)
  }

  const handleTriggerMouseEnter = (event) => {
    clearCloseTimer()
    triggerHoveredRef.current = true
    setOpen(true)
    child.props.onMouseEnter?.(event)
  }

  const handleTriggerMouseLeave = (event) => {
    pointerDownRef.current = false
    triggerHoveredRef.current = false
    scheduleClose()
    child.props.onMouseLeave?.(event)
  }

  const handleTriggerFocus = (event) => {
    const cameFromPointer = pointerDownRef.current
    pointerDownRef.current = false
    if (!cameFromPointer) {
      clearCloseTimer()
      focusedRef.current = true
      setOpen(true)
    }
    child.props.onFocus?.(event)
  }

  const handleTriggerBlur = (event) => {
    focusedRef.current = false
    pointerDownRef.current = false
    if (!triggerHoveredRef.current && !tooltipHoveredRef.current) {
      closeImmediately()
    }
    child.props.onBlur?.(event)
  }

  const handleTooltipMouseEnter = () => {
    clearCloseTimer()
    tooltipHoveredRef.current = true
  }

  const handleTooltipMouseLeave = () => {
    tooltipHoveredRef.current = false
    scheduleClose()
  }

  const existingDescribedBy = child.props['aria-describedby']
  const describedBy = open && describeTrigger
    ? [existingDescribedBy, tooltipId].filter(Boolean).join(' ')
    : existingDescribedBy

  const trigger = cloneElement(child, {
    ref: mergedRef,
    onPointerDown: handleTriggerPointerDown,
    onMouseDown: handleTriggerMouseDown,
    onPointerUp: handleTriggerPointerUp,
    onMouseUp: handleTriggerMouseUp,
    onMouseEnter: handleTriggerMouseEnter,
    onMouseLeave: handleTriggerMouseLeave,
    onFocus: handleTriggerFocus,
    onBlur: handleTriggerBlur,
    ...(describedBy !== undefined ? { 'aria-describedby': describedBy } : {}),
  })

  const portalTarget = typeof document !== 'undefined' ? document.body : null

  return (
    <>
      {trigger}
      {open && portalTarget && createPortal(
        <div
          ref={tooltipRef}
          id={describeTrigger ? tooltipId : undefined}
          role="tooltip"
          onMouseEnter={handleTooltipMouseEnter}
          onMouseLeave={handleTooltipMouseLeave}
          style={{ top: `${position.top}px`, left: `${position.left}px` }}
          className={`fixed z-50 px-md py-sm rounded-card border border-hairline bg-surface-overlay text-ink text-caption shadow-soft whitespace-nowrap ${className}`.trim()}
        >
          {content}
        </div>,
        portalTarget
      )}
    </>
  )
}
