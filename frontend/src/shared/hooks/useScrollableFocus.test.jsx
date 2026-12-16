import { useRef } from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { useScrollableFocus } from './useScrollableFocus'

function setBoxMetrics(
  el,
  { clientHeight = 0, scrollHeight = 0, clientWidth = 0, scrollWidth = 0 },
) {
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    value: clientHeight,
  })
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    value: scrollHeight,
  })
  Object.defineProperty(el, 'clientWidth', {
    configurable: true,
    value: clientWidth,
  })
  Object.defineProperty(el, 'scrollWidth', {
    configurable: true,
    value: scrollWidth,
  })
}

function Harness({ enabled = true, onRef }) {
  const ref = useRef(null)
  const isOverflowing = useScrollableFocus(ref, { enabled })
  return (
    <div
      data-testid="box"
      data-overflowing={String(isOverflowing)}
      ref={(node) => {
        ref.current = node
        onRef?.(node)
      }}
    >
      content
    </div>
  )
}

describe('useScrollableFocus', () => {
  const originalResizeObserver = window.ResizeObserver

  afterEach(() => {
    window.ResizeObserver = originalResizeObserver
    vi.restoreAllMocks()
  })

  it('returns false when content fits and true when vertical or horizontal overflow occurs on window resize', () => {
    render(<Harness />)
    const box = screen.getByTestId('box')
    expect(box).toHaveAttribute('data-overflowing', 'false')

    setBoxMetrics(box, {
      clientHeight: 200,
      scrollHeight: 450,
      clientWidth: 300,
      scrollWidth: 300,
    })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(box).toHaveAttribute('data-overflowing', 'true')

    setBoxMetrics(box, {
      clientHeight: 200,
      scrollHeight: 200,
      clientWidth: 300,
      scrollWidth: 500,
    })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(box).toHaveAttribute('data-overflowing', 'true')

    setBoxMetrics(box, {
      clientHeight: 200,
      scrollHeight: 200,
      clientWidth: 300,
      scrollWidth: 300,
    })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(box).toHaveAttribute('data-overflowing', 'false')
  })

  it('reacts to ResizeObserver callbacks and disconnects on unmount', () => {
    let roCallback
    const disconnect = vi.fn()
    window.ResizeObserver = class {
      constructor(cb) {
        roCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect = disconnect
    }

    const { unmount } = render(<Harness />)
    const box = screen.getByTestId('box')
    expect(box).toHaveAttribute('data-overflowing', 'false')

    setBoxMetrics(box, { clientHeight: 100, scrollHeight: 300 })
    act(() => {
      roCallback?.([])
    })
    expect(box).toHaveAttribute('data-overflowing', 'true')

    unmount()
    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('reacts to MutationObserver child changes', async () => {
    render(<Harness />)
    const box = screen.getByTestId('box')
    expect(box).toHaveAttribute('data-overflowing', 'false')

    setBoxMetrics(box, { clientHeight: 120, scrollHeight: 360 })
    await act(async () => {
      const child = document.createElement('p')
      child.textContent = 'More content'
      box.appendChild(child)
      await Promise.resolve()
    })
    expect(box).toHaveAttribute('data-overflowing', 'true')
  })

  it('falls back gracefully when ResizeObserver is unavailable', () => {
    delete window.ResizeObserver
    render(<Harness />)
    const box = screen.getByTestId('box')

    setBoxMetrics(box, { clientHeight: 100, scrollHeight: 250 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(box).toHaveAttribute('data-overflowing', 'true')
  })

  it('does not report overflow when disabled', () => {
    render(<Harness enabled={false} />)
    const box = screen.getByTestId('box')

    setBoxMetrics(box, { clientHeight: 100, scrollHeight: 400 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(box).toHaveAttribute('data-overflowing', 'false')
  })
})
