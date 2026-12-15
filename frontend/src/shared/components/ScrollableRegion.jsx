import { forwardRef, useCallback, useRef } from 'react'
import { useScrollableFocus } from '../hooks/useScrollableFocus'

/**
 * ScrollableRegion — polymorphic container that adds keyboard focusability
 * (`tabIndex={0}`) and region semantics (`role="region"` + accessible name)
 * only when its content actually overflows (or when `alwaysFocusable` is set).
 *
 * Preserves native `<main>` landmark semantics (never adds `role="region"` to
 * `<main>`) and falls back to `tabIndex={-1}` when `id="main-content"` is not
 * overflowing so skip-link targeting (`href="#main-content"`) continues to work.
 */
const ScrollableRegion = forwardRef(function ScrollableRegion(
  {
    as: Component = 'div',
    label,
    labelledBy,
    alwaysFocusable = false,
    id,
    tabIndex,
    role,
    className = '',
    children,
    ...rest
  },
  forwardedRef
) {
  const internalRef = useRef(null)

  const setRefs = useCallback(
    (node) => {
      internalRef.current = node
      if (typeof forwardedRef === 'function') {
        forwardedRef(node)
      } else if (forwardedRef) {
        forwardedRef.current = node
      }
    },
    [forwardedRef]
  )

  const isOverflowing = useScrollableFocus(internalRef, {
    enabled: !alwaysFocusable,
  })

  const isFocusable = alwaysFocusable || isOverflowing
  const isMain = Component === 'main'

  const computedTabIndex =
    tabIndex !== undefined
      ? tabIndex
      : isFocusable
        ? 0
        : id === 'main-content'
          ? -1
          : undefined

  const computedRole = isMain
    ? undefined
    : isFocusable
      ? role ?? 'region'
      : role

  const computedAriaLabel =
    isMain || isFocusable ? label : undefined
  const computedAriaLabelledBy =
    isMain || isFocusable ? labelledBy : undefined

  return (
    <Component
      ref={setRefs}
      id={id}
      tabIndex={computedTabIndex}
      role={computedRole}
      aria-label={computedAriaLabel}
      aria-labelledby={computedAriaLabelledBy}
      data-scrollable-region=""
      className={className}
      {...rest}
    >
      {children}
    </Component>
  )
})

ScrollableRegion.displayName = 'ScrollableRegion'

export default ScrollableRegion
