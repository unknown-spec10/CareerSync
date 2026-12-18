import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { usePopover } from './usePopover'

function installBrowserPopover() {
  const proto = HTMLElement.prototype
  const openPopovers = new WeakSet()

  const hadPopover = 'popover' in proto
  const origPopoverDesc = Object.getOwnPropertyDescriptor(proto, 'popover')
  const origShow = proto.showPopover
  const origHide = proto.hidePopover
  const origToggle = proto.togglePopover

  const dispatchToggle = (el, oldState, newState) => {
    const event = new Event('toggle')
    event.oldState = oldState
    event.newState = newState
    el.dispatchEvent(event)
  }

  Object.defineProperty(proto, 'popover', {
    configurable: true,
    get() {
      return this.getAttribute('popover')
    },
    set(value) {
      if (value == null) this.removeAttribute('popover')
      else this.setAttribute('popover', value)
    },
  })

  proto.showPopover = function showPopover() {
    if (openPopovers.has(this)) return
    openPopovers.add(this)
    dispatchToggle(this, 'closed', 'open')
  }

  proto.hidePopover = function hidePopover() {
    if (!openPopovers.has(this)) return
    openPopovers.delete(this)
    dispatchToggle(this, 'open', 'closed')
  }

  proto.togglePopover = function togglePopover() {
    if (openPopovers.has(this)) {
      this.hidePopover()
      return false
    }
    this.showPopover()
    return true
  }

  const onDocumentClick = (event) => {
    const trigger = event.target?.closest?.('[popovertarget]')
    if (!trigger) return
    const targetId = trigger.getAttribute('popovertarget')
    const target = targetId ? document.getElementById(targetId) : null
    target?.togglePopover?.()
  }

  const onDocumentPointerDown = (event) => {
    for (const el of document.querySelectorAll('[popover="auto"]')) {
      if (!openPopovers.has(el)) continue
      const trigger = el.id
        ? document.querySelector(`[popovertarget="${CSS.escape(el.id)}"]`)
        : null
      if (el.contains(event.target) || trigger?.contains(event.target)) continue
      el.hidePopover()
    }
  }

  document.addEventListener('click', onDocumentClick)
  document.addEventListener('pointerdown', onDocumentPointerDown)

  return () => {
    document.removeEventListener('click', onDocumentClick)
    document.removeEventListener('pointerdown', onDocumentPointerDown)
    if (hadPopover && origPopoverDesc) {
      Object.defineProperty(proto, 'popover', origPopoverDesc)
    } else {
      delete proto.popover
    }
    if (origShow === undefined) delete proto.showPopover
    else proto.showPopover = origShow
    if (origHide === undefined) delete proto.hidePopover
    else proto.hidePopover = origHide
    if (origToggle === undefined) delete proto.togglePopover
    else proto.togglePopover = origToggle
  }
}

function PopoverHarness({ id, label = 'Test panel', labelledBy, onOpen }) {
  const { isOpen, close, triggerProps, panelProps } = usePopover({
    id,
    label,
    labelledBy,
    onOpen,
  })

  return (
    <div>
      <button type="button" {...triggerProps}>
        Toggle panel
      </button>
      <div {...panelProps} data-testid="popover-panel">
        {labelledBy && <h2 id={labelledBy}>Heading label</h2>}
        <button type="button" onClick={() => close({ restoreFocus: true })}>
          Close and restore
        </button>
        <button type="button" onClick={() => close({ restoreFocus: false })}>
          Navigate away
        </button>
        <span>{isOpen ? 'OPEN' : 'CLOSED'}</span>
      </div>
      <button type="button">Outside button</button>
    </div>
  )
}

describe('usePopover — fallback mode (!supportsPopover)', () => {
  it('exposes disclosure ARIA semantics, toggles hidden, restores focus on Escape, and skips focus return on outside click', async () => {
    const user = userEvent.setup()
    const onOpen = vi.fn()
    render(<PopoverHarness id="fallback-panel" label="Saved items" onOpen={onOpen} />)

    const trigger = screen.getByRole('button', { name: 'Toggle panel' })
    const panel = screen.getByTestId('popover-panel')

    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveAttribute('aria-controls', 'fallback-panel')
    expect(trigger).not.toHaveAttribute('popovertarget')
    expect(panel).toHaveAttribute('id', 'fallback-panel')
    expect(panel).toHaveAttribute('role', 'region')
    expect(panel).toHaveAttribute('aria-label', 'Saved items')
    expect(panel).toHaveAttribute('hidden')
    expect(panel).not.toHaveAttribute('popover')

    // Open popover
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(panel).not.toHaveAttribute('hidden')
    expect(onOpen).toHaveBeenCalledTimes(1)

    // Move focus inside panel and dismiss with Escape -> focus returns to trigger
    const innerBtn = screen.getByRole('button', { name: 'Close and restore' })
    innerBtn.focus()
    expect(innerBtn).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(panel).toHaveAttribute('hidden')
    expect(trigger).toHaveFocus()

    // Reopen and click outside -> closes without pulling focus back to trigger
    await user.click(trigger)
    expect(onOpen).toHaveBeenCalledTimes(2)
    const outsideBtn = screen.getByRole('button', { name: 'Outside button' })
    await user.click(outsideBtn)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(panel).toHaveAttribute('hidden')
    expect(outsideBtn).toHaveFocus()
  })

  it('closes on Escape without stealing focus when focus is outside the popover', async () => {
    const user = userEvent.setup()
    render(<PopoverHarness id="fallback-panel" label="Saved items" />)

    const trigger = screen.getByRole('button', { name: 'Toggle panel' })
    const panel = screen.getByTestId('popover-panel')
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')

    const outsideBtn = screen.getByRole('button', { name: 'Outside button' })
    outsideBtn.focus()
    expect(outsideBtn).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(panel).toHaveAttribute('hidden')
    expect(outsideBtn).toHaveFocus()
  })

  it('supports close({ restoreFocus: true }) and close({ restoreFocus: false }) and labelledBy', async () => {
    const user = userEvent.setup()
    render(<PopoverHarness labelledBy="custom-heading" />)

    const trigger = screen.getByRole('button', { name: 'Toggle panel' })
    const panel = screen.getByTestId('popover-panel')
    expect(panel).toHaveAttribute('aria-labelledby', 'custom-heading')
    expect(panel).not.toHaveAttribute('aria-label')

    await user.click(trigger)
    await user.click(screen.getByRole('button', { name: 'Close and restore' }))
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveFocus()

    await user.click(trigger)
    const navBtn = screen.getByRole('button', { name: 'Navigate away' })
    await user.click(navBtn)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).not.toHaveFocus()
  })
})

describe('usePopover — native Popover API mode (supportsPopover)', () => {
  let restorePopover = null

  afterEach(() => {
    restorePopover?.()
    restorePopover = null
  })

  it('wires popover="auto" and popovertarget, restores focus on Escape, and skips focus return on outside click or navigate', async () => {
    restorePopover = installBrowserPopover()
    const user = userEvent.setup()
    const onOpen = vi.fn()
    render(<PopoverHarness id="native-panel" label="Native panel" onOpen={onOpen} />)

    const trigger = screen.getByRole('button', { name: 'Toggle panel' })
    const panel = screen.getByTestId('popover-panel')

    expect(trigger).toHaveAttribute('popovertarget', 'native-panel')
    expect(trigger).toHaveAttribute('aria-controls', 'native-panel')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(panel).toHaveAttribute('popover', 'auto')
    expect(panel).toHaveAttribute('role', 'region')
    expect(panel).toHaveAttribute('aria-label', 'Native panel')
    expect(panel).not.toHaveAttribute('hidden')

    // Open via native popovertarget click
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(onOpen).toHaveBeenCalledTimes(1)

    // Move focus inside panel and press Escape -> hides popover and restores focus to trigger
    const innerBtn = screen.getByRole('button', { name: 'Close and restore', hidden: true })
    innerBtn.focus()
    expect(innerBtn).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveFocus()

    // Reopen and light-dismiss by clicking outside -> does not pull focus back to trigger
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const outsideBtn = screen.getByRole('button', { name: 'Outside button' })
    await user.click(outsideBtn)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(outsideBtn).toHaveFocus()

    // Reopen and close({ restoreFocus: false }) -> does not pull focus back to trigger
    await user.click(trigger)
    const navBtn = screen.getByRole('button', { name: 'Navigate away', hidden: true })
    await user.click(navBtn)
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).not.toHaveFocus()
  })
})
