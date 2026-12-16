import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useMemo,
  useRef,
} from 'react'
import { useScrollableFocus } from '../hooks/useScrollableFocus'

export const ScrollportContext = createContext(null)

export function useScrollportContext() {
  return useContext(ScrollportContext)
}

function getMaxPadding(map) {
  let max = 0
  for (const value of map.values()) {
    if (value > max) max = value
  }
  return max
}

/**
 * ScrollableRegion — polymorphic container that adds keyboard focusability
 * (`tabIndex={0}`) and region semantics (`role="region"` + accessible name)
 * only when its content actually overflows (or when `alwaysFocusable` is set).
 *
 * Also provides `ScrollportContext` so descendant sticky bars can dynamically
 * register their occlusion height to update `--scroll-pad-top` and
 * `--scroll-pad-bottom` on this scrollport (WCAG 2.2 SC 2.4.11, Technique C43).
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
  const stickyRegistryRef = useRef({
    top: new Map(),
    bottom: new Map(),
  })

  const applyEdgePadding = useCallback((edge) => {
    const node = internalRef.current
    if (!node) return
    const normalizedEdge = edge === 'bottom' ? 'bottom' : 'top'
    const px = getMaxPadding(stickyRegistryRef.current[normalizedEdge])
    const cssVar =
      normalizedEdge === 'bottom' ? '--scroll-pad-bottom' : '--scroll-pad-top'
    node.style.setProperty(cssVar, `${px}px`)
  }, [])

  const setStickyPadding = useCallback(
    (registrationId, edge, px) => {
      const normalizedEdge = edge === 'bottom' ? 'bottom' : 'top'
      const map = stickyRegistryRef.current[normalizedEdge]
      if (px > 0) {
        map.set(registrationId, px)
      } else {
        map.delete(registrationId)
      }
      applyEdgePadding(normalizedEdge)
    },
    [applyEdgePadding]
  )

  const clearStickyPadding = useCallback(
    (registrationId, edge) => {
      const normalizedEdge = edge === 'bottom' ? 'bottom' : 'top'
      stickyRegistryRef.current[normalizedEdge].delete(registrationId)
      applyEdgePadding(normalizedEdge)
    },
    [applyEdgePadding]
  )

  const getScrollportElement = useCallback(() => internalRef.current, [])

  const scrollportContextValue = useMemo(
    () => ({
      setStickyPadding,
      clearStickyPadding,
      getScrollportElement,
    }),
    [setStickyPadding, clearStickyPadding, getScrollportElement]
  )

  const setRefs = useCallback(
    (node) => {
      internalRef.current = node
      if (node) {
        if (stickyRegistryRef.current.top.size > 0) {
          applyEdgePadding('top')
        }
        if (stickyRegistryRef.current.bottom.size > 0) {
          applyEdgePadding('bottom')
        }
      }
      if (typeof forwardedRef === 'function') {
        forwardedRef(node)
      } else if (forwardedRef) {
        forwardedRef.current = node
      }
    },
    [applyEdgePadding, forwardedRef]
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
      <ScrollportContext.Provider value={scrollportContextValue}>
        {children}
      </ScrollportContext.Provider>
    </Component>
  )
})

ScrollableRegion.displayName = 'ScrollableRegion'

export default ScrollableRegion
