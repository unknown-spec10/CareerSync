import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import Tooltip from './Tooltip'

describe('Tooltip', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('renders tooltip content in document.body via a portal on hover and keeps pointer events enabled', () => {
    const { container } = render(
      <div className="overflow-y-auto">
        <Tooltip content="Dashboard">
          <button type="button">Dashboard</button>
        </Tooltip>
      </div>
    )

    const trigger = screen.getByRole('button', { name: 'Dashboard' })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    fireEvent.mouseEnter(trigger)

    const tooltip = screen.getByRole('tooltip')
    expect(tooltip).toHaveTextContent('Dashboard')
    expect(tooltip.parentElement).toBe(document.body)
    expect(container.contains(tooltip)).toBe(false)
    expect(tooltip.className).not.toMatch(/pointer-events-none/)
  })

  it('keeps the tooltip visible when moving the pointer from the trigger onto the tooltip surface', () => {
    vi.useFakeTimers()

    render(
      <Tooltip content="Recommended Jobs" closeDelay={150}>
        <button type="button">Recommended Jobs</button>
      </Tooltip>
    )

    const trigger = screen.getByRole('button', { name: 'Recommended Jobs' })
    fireEvent.mouseEnter(trigger)
    const tooltip = screen.getByRole('tooltip')

    fireEvent.mouseLeave(trigger)
    act(() => {
      vi.advanceTimersByTime(100)
    })
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    // Pointer enters tooltip before close delay elapses -> stays open persistently
    fireEvent.mouseEnter(tooltip)
    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    // Moving pointer off the tooltip closes it after the close delay
    fireEvent.mouseLeave(tooltip)
    act(() => {
      vi.advanceTimersByTime(150)
    })
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('opens on keyboard focus, closes on blur, and ignores pointer-initiated focus', () => {
    render(
      <Tooltip content="Help & Support">
        <button type="button">Help &amp; Support</button>
      </Tooltip>
    )

    const trigger = screen.getByRole('button', { name: 'Help & Support' })

    // Pointer click sequence should not open via focus handler
    fireEvent.pointerDown(trigger)
    fireEvent.focus(trigger)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    fireEvent.pointerUp(trigger)
    fireEvent.blur(trigger)

    // Keyboard focus opens the tooltip
    fireEvent.focus(trigger)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Help & Support')

    fireEvent.blur(trigger)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('dismisses on Escape without moving keyboard focus or stopping event propagation', () => {
    const parentEscapeSpy = vi.fn()
    document.addEventListener('keydown', parentEscapeSpy)

    render(
      <Tooltip content="Logout">
        <button type="button">Logout</button>
      </Tooltip>
    )

    const trigger = screen.getByRole('button', { name: 'Logout' })
    act(() => {
      trigger.focus()
    })
    expect(document.activeElement).toBe(trigger)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Logout')

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(trigger)
    expect(parentEscapeSpy).toHaveBeenCalledTimes(1)
    expect(parentEscapeSpy.mock.calls[0][0].defaultPrevented).toBe(false)

    document.removeEventListener('keydown', parentEscapeSpy)
  })

  it('only attaches aria-describedby when describeTrigger is true and keeps accessible name clean', () => {
    const { rerender } = render(
      <Tooltip content="Dashboard">
        <button type="button">Dashboard</button>
      </Tooltip>
    )

    const trigger = screen.getByRole('button', { name: 'Dashboard' })
    fireEvent.focus(trigger)
    expect(trigger).not.toHaveAttribute('aria-describedby')
    expect(trigger).toHaveAccessibleName('Dashboard')
    fireEvent.blur(trigger)

    rerender(
      <Tooltip content="42 available · 60/week" describeTrigger>
        <button type="button">AI Credits 42</button>
      </Tooltip>
    )

    const walletTrigger = screen.getByRole('button', { name: 'AI Credits 42' })
    expect(walletTrigger).not.toHaveAttribute('aria-describedby')

    fireEvent.focus(walletTrigger)
    const tooltip = screen.getByRole('tooltip')
    expect(walletTrigger).toHaveAttribute('aria-describedby', tooltip.id)
    expect(walletTrigger).toHaveAccessibleName('AI Credits 42')
    expect(walletTrigger).toHaveAccessibleDescription('42 available · 60/week')
  })

  it('passes non-element children through unchanged while disabled or without content', () => {
    const { rerender } = render(
      <Tooltip content="Help" disabled>
        Plain text child
      </Tooltip>
    )
    expect(screen.getByText('Plain text child')).toBeInTheDocument()

    rerender(
      <Tooltip content="">
        <button type="button">Trigger</button>
      </Tooltip>
    )
    expect(screen.getByRole('button', { name: 'Trigger' })).toBeInTheDocument()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('opens the re-enabled tooltip when its trigger already holds focus', () => {
    const { rerender } = render(
      <Tooltip content="Hint" disabled>
        <button type="button">Trigger</button>
      </Tooltip>
    )
    const trigger = screen.getByRole('button', { name: 'Trigger' })
    act(() => trigger.focus())
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    rerender(
      <Tooltip content="Hint" disabled={false}>
        <button type="button">Trigger</button>
      </Tooltip>
    )
    expect(screen.getByRole('tooltip')).toHaveTextContent('Hint')
  })

  it('does not render a tooltip when disabled and closes immediately if disabled while open', () => {
    const { rerender } = render(
      <Tooltip content="Expand Sidebar" disabled>
        <button type="button">Collapse sidebar</button>
      </Tooltip>
    )

    const trigger = screen.getByRole('button', { name: 'Collapse sidebar' })
    fireEvent.mouseEnter(trigger)
    fireEvent.focus(trigger)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    rerender(
      <Tooltip content="Expand Sidebar" disabled={false}>
        <button type="button">Expand sidebar</button>
      </Tooltip>
    )
    fireEvent.focus(screen.getByRole('button', { name: 'Expand sidebar' }))
    expect(screen.getByRole('tooltip')).toHaveTextContent('Expand Sidebar')

    rerender(
      <Tooltip content="Expand Sidebar" disabled>
        <button type="button">Collapse sidebar</button>
      </Tooltip>
    )
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })

  it('clamps fixed coordinates to the viewport and repositions or hides on container scroll', () => {
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(320)
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(400)

    let triggerTop = 100
    render(
      <div data-testid="scroll-nav" className="overflow-y-auto">
        <Tooltip content="Interview Prep">
          <button type="button">Interview Prep</button>
        </Tooltip>
      </div>
    )

    const nav = screen.getByTestId('scroll-nav')
    const trigger = screen.getByRole('button', { name: 'Interview Prep' })

    nav.getBoundingClientRect = () => ({
      top: 50,
      bottom: 300,
      left: 0,
      right: 80,
      width: 80,
      height: 250,
    })
    trigger.getBoundingClientRect = () => ({
      top: triggerTop,
      bottom: triggerTop + 40,
      left: 16,
      right: 64,
      width: 48,
      height: 40,
    })

    fireEvent.focus(trigger)
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip.style.left).toBe('72px')
    expect(tooltip.style.top).toBe('120px')

    // Scrolling within bounds repositions the tooltip
    triggerTop = 160
    fireEvent.scroll(nav)
    expect(screen.getByRole('tooltip').style.top).toBe('180px')

    // Scrolling the trigger out of the nav bounds hides the tooltip cleanly
    triggerTop = 10
    fireEvent.scroll(nav)
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })
})
