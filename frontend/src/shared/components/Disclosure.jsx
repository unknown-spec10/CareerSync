import { createContext, useCallback, useContext, useId, useState } from 'react'

const DisclosureContext = createContext(null)

/**
 * Shared disclosure state and ARIA wiring helper (WCAG 2.2 SC 4.1.2 / G108).
 *
 * Generates a stable panel ID and wires `aria-expanded` for trigger buttons
 * plus `aria-controls` while the collapsible panel is mounted/expanded (an
 * aria-controls reference must never point at an absent element). Supports
 * both controlled (`open` + `onOpenChange`) and uncontrolled (`defaultOpen`).
 */
export function useDisclosure({
  open,
  defaultOpen = false,
  onOpenChange,
  panelId,
} = {}) {
  const generatedId = useId()
  const resolvedPanelId = panelId || `disclosure-panel-${generatedId}`
  const isControlled = open !== undefined
  const [internalOpen, setInternalOpen] = useState(Boolean(defaultOpen))
  const isOpen = isControlled ? Boolean(open) : internalOpen

  const setOpen = useCallback(
    (next) => {
      const resolvedNext = typeof next === 'function' ? Boolean(next(isOpen)) : Boolean(next)
      if (!isControlled) {
        setInternalOpen(resolvedNext)
      }
      onOpenChange?.(resolvedNext)
    },
    [isControlled, isOpen, onOpenChange]
  )

  const openDisclosure = useCallback(() => setOpen(true), [setOpen])
  const closeDisclosure = useCallback(() => setOpen(false), [setOpen])
  const toggle = useCallback(() => setOpen(!isOpen), [isOpen, setOpen])

  const getTriggerProps = useCallback(
    ({ expanded, controls, onClick, ...rest } = {}) => {
      const resolvedExpanded = expanded !== undefined ? Boolean(expanded) : isOpen
      return {
        type: 'button',
        'aria-expanded': resolvedExpanded,
        // Only reference the panel while it is actually expanded/mounted; an
        // aria-controls ID pointing at an unmounted panel is a dangling reference.
        ...(resolvedExpanded ? { 'aria-controls': controls ?? resolvedPanelId } : {}),
        onClick: (event) => {
          onClick?.(event)
          if (!event.defaultPrevented && expanded === undefined) {
            toggle()
          }
        },
        ...rest,
      }
    },
    [isOpen, resolvedPanelId, toggle]
  )

  const getPanelProps = useCallback(
    ({ id, ...rest } = {}) => ({
      id: id ?? resolvedPanelId,
      ...rest,
    }),
    [resolvedPanelId]
  )

  return {
    isOpen,
    panelId: resolvedPanelId,
    open: openDisclosure,
    close: closeDisclosure,
    toggle,
    setOpen,
    getTriggerProps,
    getPanelProps,
  }
}

/**
 * Composable accessible Disclosure primitive (WCAG 2.2 SC 4.1.2 / G108).
 *
 * Renders no wrapper element so parent layouts remain unchanged.
 */
export default function Disclosure({
  open,
  defaultOpen = false,
  onOpenChange,
  panelId,
  children,
}) {
  const disclosure = useDisclosure({ open, defaultOpen, onOpenChange, panelId })

  return (
    <DisclosureContext.Provider value={disclosure}>
      {typeof children === 'function' ? children(disclosure) : children}
    </DisclosureContext.Provider>
  )
}

export function DisclosureTrigger({
  expanded,
  controls,
  onClick,
  className = '',
  children,
  ...rest
}) {
  const ctx = useContext(DisclosureContext)
  const isExpanded = expanded !== undefined ? Boolean(expanded) : Boolean(ctx?.isOpen)
  const ariaControls = isExpanded ? (controls ?? ctx?.panelId) : undefined

  return (
    <button
      type="button"
      aria-expanded={isExpanded}
      aria-controls={ariaControls}
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented && expanded === undefined) {
          ctx?.toggle?.()
        }
      }}
      className={className}
      {...rest}
    >
      {children}
    </button>
  )
}

export function DisclosurePanel({
  open,
  id,
  unmountOnClose = true,
  className,
  children,
  ...rest
}) {
  const ctx = useContext(DisclosureContext)
  const isOpen = open !== undefined ? Boolean(open) : Boolean(ctx?.isOpen)
  const resolvedId = id ?? ctx?.panelId

  if (!isOpen && unmountOnClose) return null

  return (
    <div
      id={resolvedId}
      hidden={!isOpen || undefined}
      className={className}
      {...rest}
    >
      {children}
    </div>
  )
}
