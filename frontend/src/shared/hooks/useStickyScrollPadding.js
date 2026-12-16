import { useEffect, useId, useLayoutEffect } from 'react'
import { useScrollportContext } from '../components/ScrollableRegion'

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect

const DEFAULT_BUFFER_PX = 16

function readCssPixels(el, property) {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return 0
  }
  const raw = window.getComputedStyle(el)[property]
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : 0
}

function measureEffectiveOcclusion(el, edge, scrollportEl) {
  const rectHeight = typeof el.getBoundingClientRect === 'function'
    ? el.getBoundingClientRect().height
    : 0
  const rawHeight = rectHeight || el.offsetHeight || 0
  if (rawHeight <= 0) return 0

  const inset = readCssPixels(el, edge)
  const scrollportPadding = readCssPixels(
    scrollportEl,
    edge === 'bottom' ? 'paddingBottom' : 'paddingTop'
  )
  return Math.max(0, rawHeight + inset + scrollportPadding)
}

/**
 * Observes a sticky element with `ResizeObserver` (and window resize),
 * computes its effective occlusion height plus a buffer (default 16px),
 * and registers it with the nearest ancestor `ScrollableRegion` so CSS
 * `scroll-padding-top` / `scroll-padding-bottom` keeps keyboard-focused
 * controls visible (WCAG 2.2 SC 2.4.11 Focus Not Obscured, Technique C43).
 *
 * Automatically resets the registered edge padding when unmounted or when
 * `enabled` becomes `false`. No-ops safely outside a `ScrollableRegion` or
 * in environments without `ResizeObserver` (such as jsdom).
 */
export function useStickyScrollPadding(
  ref,
  { edge = 'top', enabled = true, buffer = DEFAULT_BUFFER_PX } = {}
) {
  const scrollport = useScrollportContext()
  const registrationId = useId()
  const normalizedEdge = edge === 'bottom' ? 'bottom' : 'top'
  const cssVar = normalizedEdge === 'bottom' ? '--scroll-pad-bottom' : '--scroll-pad-top'

  useIsomorphicLayoutEffect(() => {
    const root = typeof document !== 'undefined' ? document.documentElement : null
    const clear = () => {
      if (scrollport) {
        scrollport.clearStickyPadding(registrationId, normalizedEdge)
      } else {
        root?.style.removeProperty(cssVar)
      }
    }

    const el = ref && 'current' in ref ? ref.current : ref
    if (!enabled || !el) {
      clear()
      return undefined
    }

    const measure = () => {
      const effectiveHeight = measureEffectiveOcclusion(
        el,
        normalizedEdge,
        scrollport?.getScrollportElement?.() ?? null
      )
      const paddingPx = effectiveHeight > 0 ? Math.ceil(effectiveHeight + buffer) : 0
      if (scrollport) {
        scrollport.setStickyPadding(registrationId, normalizedEdge, paddingPx)
      } else if (root) {
        root.style.setProperty(cssVar, `${paddingPx}px`)
      }
    }

    measure()

    let resizeObserver
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(measure)
      resizeObserver.observe(el)
    }

    window.addEventListener('resize', measure)

    return () => {
      window.removeEventListener('resize', measure)
      resizeObserver?.disconnect()
      clear()
    }
  }, [ref, normalizedEdge, enabled, buffer, scrollport, registrationId, cssVar])
}
