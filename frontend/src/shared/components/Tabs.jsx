import { createContext, useContext, useId, useRef } from 'react'

const TabsContext = createContext(null)

/**
 * Composable accessible Tabs primitive.
 *
 * Wires `role="tablist"`, `role="tab"`, `role="tabpanel"`, `aria-selected`,
 * `aria-controls`, `aria-labelledby`, roving `tabIndex`, and ArrowLeft,
 * ArrowRight, Home, and End keyboard navigation (WCAG G108).
 *
 * Renders no wrapper element so parent flex/grid layouts remain unchanged.
 */
export default function Tabs({
  value,
  onChange,
  idPrefix,
  focusableValue,
  children,
}) {
  const generatedId = useId()
  const prefix = idPrefix || generatedId

  const ctx = {
    value,
    focusableValue: focusableValue !== undefined ? focusableValue : value,
    onChange,
    getTabId: (tabValue) => `${prefix}-${tabValue}-tab`,
    getPanelId: (tabValue) => `${prefix}-${tabValue}-panel`,
  }

  return <TabsContext.Provider value={ctx}>{children}</TabsContext.Provider>
}

export function TabList({
  label,
  'aria-label': ariaLabel,
  className = '',
  onKeyDown,
  children,
  ...rest
}) {
  const ctx = useContext(TabsContext)
  const listRef = useRef(null)

  const handleKeyDown = (event) => {
    onKeyDown?.(event)
    if (event.defaultPrevented) return

    const keys = ['ArrowRight', 'ArrowLeft', 'Home', 'End']
    if (!keys.includes(event.key)) return

    const tabs = Array.from(
      listRef.current?.querySelectorAll('[role="tab"]:not([disabled])') || []
    )
    if (tabs.length === 0) return

    const currentIndex = tabs.indexOf(document.activeElement)
    let nextIndex = currentIndex

    if (event.key === 'ArrowRight') {
      nextIndex = currentIndex === -1 ? 0 : (currentIndex + 1) % tabs.length
    } else if (event.key === 'ArrowLeft') {
      nextIndex =
        currentIndex === -1
          ? tabs.length - 1
          : (currentIndex - 1 + tabs.length) % tabs.length
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = tabs.length - 1
    }

    const nextTab = tabs[nextIndex]
    if (!nextTab) return

    event.preventDefault()
    nextTab.focus()
    const nextValue = nextTab.getAttribute('data-tab-value')
    if (nextValue !== null && nextValue !== ctx?.value) {
      ctx?.onChange?.(nextValue)
    }
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel ?? label}
      onKeyDown={handleKeyDown}
      className={className}
      {...rest}
    >
      {children}
    </div>
  )
}

export function Tab({
  value,
  selected,
  id,
  controls,
  className = '',
  onClick,
  children,
  ...rest
}) {
  const ctx = useContext(TabsContext)
  const isSelected = selected !== undefined ? selected : ctx?.value === value
  const isFocusable = isSelected || ctx?.focusableValue === value
  // Only reference the default panel while selected; TabPanel unmounts
  // inactive panels, so an aria-controls ID on an unselected tab would be
  // a dangling reference. Explicit `controls` overrides (including `null`
  // to suppress when a caller unmounts an active panel) take precedence.
  const ariaControls =
    controls !== undefined
      ? controls || undefined
      : isSelected
        ? ctx?.getPanelId(value)
        : undefined

  return (
    <button
      type="button"
      role="tab"
      id={id ?? ctx?.getTabId(value)}
      data-tab-value={value}
      aria-selected={isSelected}
      aria-controls={ariaControls}
      tabIndex={isFocusable ? 0 : -1}
      onClick={(event) => {
        ctx?.onChange?.(value)
        onClick?.(event)
      }}
      className={className}
      {...rest}
    >
      {children}
    </button>
  )
}

export function TabPanel({
  value,
  active,
  id,
  labelledBy,
  className,
  children,
  ...rest
}) {
  const ctx = useContext(TabsContext)
  const isActive = active !== undefined ? active : ctx?.value === value

  if (!isActive) return null

  return (
    <div
      role="tabpanel"
      id={id ?? ctx?.getPanelId(value)}
      aria-labelledby={labelledBy ?? ctx?.getTabId(value)}
      className={className}
      {...rest}
    >
      {children}
    </div>
  )
}
