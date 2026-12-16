import { createRef } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import ScrollableRegion from './ScrollableRegion'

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

describe('ScrollableRegion', () => {
  it('omits tabIndex and role="region" when a generic container does not overflow, and adds them when it overflows', () => {
    render(
      <ScrollableRegion data-testid="panel" label="Transcript">
        <p>Short text</p>
      </ScrollableRegion>,
    )
    const panel = screen.getByTestId('panel')
    expect(panel).not.toHaveAttribute('tabindex')
    expect(panel).not.toHaveAttribute('role')
    expect(panel).not.toHaveAttribute('aria-label')
    expect(panel).toHaveAttribute('data-scrollable-region')

    setBoxMetrics(panel, { clientHeight: 200, scrollHeight: 600 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })

    expect(panel).toHaveAttribute('tabindex', '0')
    expect(panel).toHaveAttribute('role', 'region')
    expect(panel).toHaveAttribute('aria-label', 'Transcript')
  })

  it('applies tabIndex={0} and role="region" immediately when alwaysFocusable is true', () => {
    render(
      <ScrollableRegion as="pre" label="Code diff" alwaysFocusable>
        {'+ added line'}
      </ScrollableRegion>,
    )
    const region = screen.getByRole('region', { name: 'Code diff' })
    expect(region.tagName).toBe('PRE')
    expect(region).toHaveAttribute('tabindex', '0')
  })

  it('supports aria-labelledby when labelledBy is provided', () => {
    render(
      <div>
        <h2 id="panel-heading">Dialog Title</h2>
        <ScrollableRegion labelledBy="panel-heading" alwaysFocusable>
          <p>Scrollable content</p>
        </ScrollableRegion>
      </div>,
    )
    const region = screen.getByRole('region', { name: 'Dialog Title' })
    expect(region).toHaveAttribute('aria-labelledby', 'panel-heading')
    expect(region).toHaveAttribute('tabindex', '0')
  })

  it('preserves native <main> semantics and falls back to tabIndex={-1} for id="main-content" when not overflowing', () => {
    render(
      <ScrollableRegion as="main" id="main-content">
        <p>Page body</p>
      </ScrollableRegion>,
    )
    const main = screen.getByRole('main')
    expect(main.tagName).toBe('MAIN')
    expect(main).not.toHaveAttribute('role')
    expect(main).toHaveAttribute('tabindex', '-1')

    setBoxMetrics(main, { clientHeight: 600, scrollHeight: 1400 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })

    expect(main).toHaveAttribute('tabindex', '0')
    expect(main).not.toHaveAttribute('role')
  })

  it('forwards object and callback refs while preserving overflow detection and onScroll', () => {
    const objectRef = createRef()
    const onScroll = vi.fn()

    const { unmount } = render(
      <ScrollableRegion
        ref={objectRef}
        label="Feed"
        onScroll={onScroll}
        data-testid="feed"
      >
        <p>Turn 1</p>
      </ScrollableRegion>,
    )
    const feed = screen.getByTestId('feed')
    expect(objectRef.current).toBe(feed)

    fireEvent.scroll(feed)
    expect(onScroll).toHaveBeenCalledTimes(1)

    setBoxMetrics(feed, { clientHeight: 150, scrollHeight: 500 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(feed).toHaveAttribute('tabindex', '0')
    unmount()

    let callbackNode = null
    render(
      <ScrollableRegion
        ref={(node) => {
          callbackNode = node
        }}
        label="Callback Feed"
        alwaysFocusable
      >
        <p>Turn 2</p>
      </ScrollableRegion>,
    )
    expect(callbackNode).toBe(
      screen.getByRole('region', { name: 'Callback Feed' }),
    )
  })
})
