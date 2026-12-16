import { useRef } from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import ScrollableRegion from '../components/ScrollableRegion'
import { useStickyScrollPadding } from './useStickyScrollPadding'

function mockElementRect(el, { height = 0 } = {}) {
  el.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 300,
    bottom: height,
    width: 300,
    height,
    toJSON: () => ({}),
  })
}

function StickyBar({
  edge = 'top',
  enabled = true,
  buffer,
  style,
  testId = 'sticky-bar',
  onRef,
}) {
  const ref = useRef(null)
  useStickyScrollPadding(ref, { edge, enabled, ...(buffer !== undefined ? { buffer } : {}) })
  return (
    <div
      data-testid={testId}
      style={style}
      ref={(node) => {
        ref.current = node
        onRef?.(node)
      }}
    >
      Sticky Bar
    </div>
  )
}

describe('useStickyScrollPadding', () => {
  const originalResizeObserver = window.ResizeObserver

  afterEach(() => {
    window.ResizeObserver = originalResizeObserver
    vi.restoreAllMocks()
  })

  it('registers top and bottom sticky heights plus a 16px buffer on the nearest ScrollableRegion and resets to 0px on unmount', () => {
    const { rerender, unmount } = render(
      <ScrollableRegion data-testid="scrollport" label="Main">
        <StickyBar
          edge="top"
          testId="top-bar"
          onRef={(node) => {
            if (node) mockElementRect(node, { height: 72 })
          }}
        />
        <StickyBar
          edge="bottom"
          testId="bottom-bar"
          onRef={(node) => {
            if (node) mockElementRect(node, { height: 56 })
          }}
        />
      </ScrollableRegion>
    )

    const scrollport = screen.getByTestId('scrollport')
    expect(scrollport.style.getPropertyValue('--scroll-pad-top')).toBe('88px')
    expect(scrollport.style.getPropertyValue('--scroll-pad-bottom')).toBe('72px')

    rerender(
      <ScrollableRegion data-testid="scrollport" label="Main">
        <StickyBar
          edge="top"
          enabled={false}
          testId="top-bar"
          onRef={(node) => {
            if (node) mockElementRect(node, { height: 72 })
          }}
        />
      </ScrollableRegion>
    )

    expect(scrollport.style.getPropertyValue('--scroll-pad-top')).toBe('0px')
    expect(scrollport.style.getPropertyValue('--scroll-pad-bottom')).toBe('0px')

    unmount()
  })

  it('accounts for negative sticky top offsets (such as FilterBar -top-4 / md:-top-8)', () => {
    let barNode = null
    render(
      <ScrollableRegion data-testid="scrollport" label="Jobs">
        <StickyBar
          edge="top"
          style={{ top: '-32px' }}
          onRef={(node) => {
            barNode = node
            if (node) mockElementRect(node, { height: 120 })
          }}
        />
      </ScrollableRegion>
    )

    const scrollport = screen.getByTestId('scrollport')
    // Effective occlusion: 120 + (-32) = 88px, plus 16px buffer = 104px
    expect(scrollport.style.getPropertyValue('--scroll-pad-top')).toBe('104px')

    // Simulate mobile breakpoint (-16px top offset and taller wrapped toolbar)
    barNode.style.top = '-16px'
    mockElementRect(barNode, { height: 180 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })

    // Effective occlusion: 180 + (-16) = 164px, plus 16px buffer = 180px
    expect(scrollport.style.getPropertyValue('--scroll-pad-top')).toBe('180px')

    // When the scrollport itself carries matching padding-top (e.g., #main-content
    // p-margin-mobile = 16px with FilterBar -top-4 = -16px), the sticky bar docks
    // flush at the scrollport's top edge so effective occlusion equals its full height.
    scrollport.style.paddingTop = '16px'
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    // Effective occlusion: 180 + (-16) + 16 = 180px, plus 16px buffer = 196px
    expect(scrollport.style.getPropertyValue('--scroll-pad-top')).toBe('196px')
  })

  it('updates CSS custom properties on ResizeObserver callbacks and disconnects on unmount', () => {
    const observers = []
    window.ResizeObserver = class {
      constructor(cb) {
        this.cb = cb
        this.target = null
        this.disconnect = vi.fn()
        observers.push(this)
      }
      observe(target) {
        this.target = target
      }
      unobserve() {}
    }

    let barNode = null
    const { unmount } = render(
      <ScrollableRegion data-testid="scrollport" label="Main">
        <StickyBar
          edge="bottom"
          onRef={(node) => {
            barNode = node
            if (node) mockElementRect(node, { height: 60 })
          }}
        />
      </ScrollableRegion>
    )

    const scrollport = screen.getByTestId('scrollport')
    expect(scrollport.style.getPropertyValue('--scroll-pad-bottom')).toBe('76px')

    const stickyObserver = observers.find((obs) => obs.target === barNode)
    expect(stickyObserver).toBeDefined()

    mockElementRect(barNode, { height: 104 })
    act(() => {
      stickyObserver.cb([])
    })
    expect(scrollport.style.getPropertyValue('--scroll-pad-bottom')).toBe('120px')

    unmount()
    expect(stickyObserver.disconnect).toHaveBeenCalledTimes(1)
  })

  it('isolates nested ScrollableRegion instances so drawer headers only update the drawer scrollport', () => {
    render(
      <ScrollableRegion data-testid="outer-scrollport" label="Main">
        <ScrollableRegion data-testid="inner-scrollport" label="Drawer">
          <StickyBar
            edge="top"
            onRef={(node) => {
              if (node) mockElementRect(node, { height: 84 })
            }}
          />
        </ScrollableRegion>
      </ScrollableRegion>
    )

    const outer = screen.getByTestId('outer-scrollport')
    const inner = screen.getByTestId('inner-scrollport')
    expect(inner.style.getPropertyValue('--scroll-pad-top')).toBe('100px')
    expect(outer.style.getPropertyValue('--scroll-pad-top')).toBe('')
  })

  it('falls back to document-root scroll padding when no ScrollableRegion ancestor exists', () => {
    delete window.ResizeObserver
    const { unmount } = render(
      <StickyBar
        edge="top"
        onRef={(node) => {
          if (node) mockElementRect(node, { height: 64 })
        }}
      />
    )
    expect(document.documentElement.style.getPropertyValue('--scroll-pad-top')).toBe('80px')
    unmount()
    expect(document.documentElement.style.getPropertyValue('--scroll-pad-top')).toBe('')
  })
})
