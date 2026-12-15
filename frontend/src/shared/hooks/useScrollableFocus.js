import { useEffect, useLayoutEffect, useState } from 'react'

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect

function hasOverflow(el) {
  if (!el) return false
  return el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth
}

/**
 * Measures whether a scrollable container overflows its viewport on either
 * axis (`scrollHeight > clientHeight` or `scrollWidth > clientWidth`).
 *
 * Updates on mount, window resize, container resize (`ResizeObserver`), and
 * subtree/content mutations (`MutationObserver`). Gracefully degrades in
 * environments without `ResizeObserver` or `MutationObserver` (such as jsdom).
 */
export function useScrollableFocus(ref, { enabled = true } = {}) {
  const [isOverflowing, setIsOverflowing] = useState(false)

  useIsomorphicLayoutEffect(() => {
    if (!enabled) {
      setIsOverflowing(false)
      return undefined
    }

    const el = ref && 'current' in ref ? ref.current : ref
    if (!el) return undefined

    const measure = () => {
      const next = hasOverflow(el)
      setIsOverflowing((prev) => (prev === next ? prev : next))
    }

    measure()

    let resizeObserver
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(measure)
      resizeObserver.observe(el)
    }

    let mutationObserver
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(measure)
      mutationObserver.observe(el, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['class', 'style'],
      })
    }

    window.addEventListener('resize', measure)

    return () => {
      window.removeEventListener('resize', measure)
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [ref, enabled])

  return isOverflowing
}

export default useScrollableFocus
