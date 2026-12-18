import { StrictMode } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Modal from './Modal'

// jsdom has no native dialog methods/events. Emulate them so StrictMode's
// double-invoked effects can be exercised with the platform's deferred
// `close` event, which is what used to dismiss a freshly opened modal.
function installBrowserDialog() {
  const proto = window.HTMLDialogElement?.prototype
  if (!proto) return () => {}
  const originalShowModal = proto.showModal
  const originalClose = proto.close
  proto.showModal = function showModal() {
    this.setAttribute('open', '')
  }
  proto.close = function close() {
    if (!this.open) return
    this.open = false
    setTimeout(() => this.dispatchEvent(new Event('close')), 0)
  }
  return () => {
    if (originalShowModal === undefined) delete proto.showModal
    else proto.showModal = originalShowModal
    if (originalClose === undefined) delete proto.close
    else proto.close = originalClose
  }
}

describe('Modal — native dialog contract', () => {
  it('renders title and children when open', () => {
    render(
      <Modal isOpen onClose={() => {}} title="Confirm Action">
        <p>BODY_CONTENT</p>
      </Modal>
    )
    expect(screen.getByText('Confirm Action')).toBeInTheDocument()
    expect(screen.getByText('BODY_CONTENT')).toBeInTheDocument()
  })

  it('renders a native <dialog> named by its heading, without bolted-on ARIA', () => {
    render(
      <Modal isOpen onClose={() => {}} title="Confirm Action">
        <p>x</p>
      </Modal>
    )
    const dialog = screen.getByRole('dialog', { name: 'Confirm Action' })
    expect(dialog.tagName).toBe('DIALOG')
    // The browser provides modal semantics; re-declaring them is what the
    // dialog guidance asks us not to do.
    expect(dialog).not.toHaveAttribute('role', 'dialog')
    expect(dialog).not.toHaveAttribute('aria-modal')
    expect(dialog.getAttribute('aria-labelledby')).toBe(
      screen.getByRole('heading', { name: 'Confirm Action' }).id
    )
  })

  it('does not render anything while closed', () => {
    render(
      <Modal isOpen={false} onClose={() => {}} title="Hidden">
        <p>x</p>
      </Modal>
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('closes the element through close() before unmounting, so focus can return', () => {
    const { unmount } = render(
      <Modal isOpen onClose={() => {}} title="Return focus">
        <p>x</p>
      </Modal>
    )
    const dialog = screen.getByRole('dialog')
    // jsdom has no HTMLDialogElement.close(); stubbing it on the element is how
    // the close path is observed here.
    const close = vi.fn()
    dialog.close = close

    unmount()

    expect(close).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape', async () => {
    const onClose = vi.fn()
    render(
      <Modal isOpen onClose={onClose} title="Escapable">
        <p>x</p>
      </Modal>
    )
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('calls onClose when the close button is clicked', async () => {
    const onClose = vi.fn()
    render(
      <Modal isOpen onClose={onClose} title="Closable">
        <p>x</p>
      </Modal>
    )
    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('maps dismissal options onto closedby instead of a backdrop click handler', () => {
    const { unmount } = render(
      <Modal isOpen onClose={() => {}} title="Light">
        <p>x</p>
      </Modal>
    )
    expect(screen.getByRole('dialog')).toHaveAttribute('closedby', 'any')
    unmount()

    const strict = render(
      <Modal isOpen onClose={() => {}} title="Sticky" closeOnOverlayClick={false}>
        <p>x</p>
      </Modal>
    )
    // No backdrop and no Esc: "no dismiss at all" unless the caller opts in.
    expect(screen.getByRole('dialog')).toHaveAttribute('closedby', 'none')
    expect(screen.getByRole('dialog')).not.toHaveAttribute('aria-modal')
    strict.unmount()

    render(
      <Modal isOpen onClose={() => {}} title="Esc only" closeOnOverlayClick={false} closeOnEscape>
        <p>x</p>
      </Modal>
    )
    // Explicit Esc-only opt-in: close requests yes, backdrop no.
    expect(screen.getByRole('dialog')).toHaveAttribute('closedby', 'closerequest')
  })

  it('does not dismiss on Escape when closeOnOverlayClick is false', async () => {
    const onClose = vi.fn()
    render(
      <Modal isOpen onClose={onClose} title="Sticky" closeOnOverlayClick={false}>
        <p>x</p>
      </Modal>
    )
    await userEvent.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('refuses the browser close request when dismissal is disabled', () => {
    render(
      <Modal isOpen onClose={() => {}} title="Sticky" closeOnOverlayClick={false}>
        <p>x</p>
      </Modal>
    )
    // Browsers without `closedby` would still close on Esc/back gesture; the
    // cancel event is refused so the dialog survives there too.
    const cancel = new Event('cancel', { cancelable: true })
    screen.getByRole('dialog').dispatchEvent(cancel)
    expect(cancel.defaultPrevented).toBe(true)
  })

  it('dismisses on Escape only when the caller opts into Esc-only dismissal', async () => {
    const onClose = vi.fn()
    render(
      <Modal isOpen onClose={onClose} title="Esc only" closeOnOverlayClick={false} closeOnEscape>
        <p>x</p>
      </Modal>
    )
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not lock body scrolling — the top layer owns scroll containment', () => {
    render(
      <Modal isOpen onClose={() => {}} title="No lock">
        <p>x</p>
      </Modal>
    )
    expect(document.body.style.overflow).toBe('')
  })

  it('treats a press and release on the backdrop as light dismiss when closedby is unavailable', async () => {
    const onClose = vi.fn()
    render(
      <Modal isOpen onClose={onClose} title="Backdrop">
        <button type="button">Inner</button>
      </Modal>
    )
    const dialog = screen.getByRole('dialog')

    // A click on inner content must not dismiss.
    await userEvent.click(screen.getByRole('button', { name: 'Inner' }))
    expect(onClose).not.toHaveBeenCalled()

    // A click that lands on the dialog element itself is the backdrop.
    await userEvent.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not light-dismiss when closeOnOverlayClick is false', async () => {
    const onClose = vi.fn()
    render(
      <Modal isOpen onClose={onClose} title="Sticky" closeOnOverlayClick={false}>
        <p>x</p>
      </Modal>
    )
    await userEvent.click(screen.getByRole('dialog'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('makes the modal body keyboard-focusable only when its content overflows', () => {
    render(
      <Modal isOpen onClose={() => {}} title="Long Policy">
        <p>Scrollable terms</p>
      </Modal>
    )

    const body = screen.getByText('Scrollable terms').closest('[data-scrollable-region]')
    expect(body).toBeInTheDocument()
    // Non-overflowing body does not add an unnecessary Tab stop or region landmark.
    expect(body).not.toHaveAttribute('tabindex')
    expect(body).not.toHaveAttribute('role')

    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 900 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })

    expect(body).toHaveAttribute('tabindex', '0')
    expect(body).toHaveAttribute('role', 'region')
    expect(body).toHaveAttribute(
      'aria-labelledby',
      screen.getByRole('heading', { name: 'Long Policy' }).id
    )
  })

  it('renders a persistent role="alert" banner inside the dialog body and scrolls it into view when error is set', () => {
    const scrollIntoView = vi.fn()
    const originalScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoView

    try {
      const { rerender } = render(
        <Modal isOpen onClose={() => {}} title="Submit Form" error="">
          <p>Form fields</p>
        </Modal>
      )

      expect(screen.queryByRole('alert')).not.toBeInTheDocument()

      rerender(
        <Modal isOpen onClose={() => {}} title="Submit Form" error="Unable to save changes.">
          <p>Form fields</p>
        </Modal>
      )

      const dialog = screen.getByRole('dialog', { name: 'Submit Form' })
      const alert = dialog.querySelector('[role="alert"]')
      expect(alert).toBeInTheDocument()
      expect(alert).toHaveTextContent('Unable to save changes.')
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' })
    } finally {
      if (originalScrollIntoView === undefined) {
        delete Element.prototype.scrollIntoView
      } else {
        Element.prototype.scrollIntoView = originalScrollIntoView
      }
    }
  })
})

describe('Modal - reduced motion error scrolling', () => {
  it('uses instant scrolling when the user prefers reduced motion', () => {
    const scrollIntoView = vi.fn()
    const originalScrollIntoView = Element.prototype.scrollIntoView
    const originalMatchMedia = window.matchMedia
    Element.prototype.scrollIntoView = scrollIntoView
    window.matchMedia = vi.fn().mockReturnValue({ matches: true })

    try {
      render(
        <Modal isOpen onClose={() => {}} title="Submit Form" error="Unable to save changes.">
          <p>Form fields</p>
        </Modal>
      )
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'auto' })
    } finally {
      if (originalScrollIntoView === undefined) {
        delete Element.prototype.scrollIntoView
      } else {
        Element.prototype.scrollIntoView = originalScrollIntoView
      }
      if (originalMatchMedia === undefined) {
        delete window.matchMedia
      } else {
        window.matchMedia = originalMatchMedia
      }
    }
  })
})

describe('Modal — deferred close event under StrictMode', () => {
  let restoreDialog

  beforeEach(() => {
    restoreDialog = installBrowserDialog()
  })

  afterEach(() => {
    restoreDialog()
  })

  it('is still visible after 500 ms when effects are double-invoked', async () => {
    const onClose = vi.fn()
    render(
      <StrictMode>
        <Modal isOpen onClose={onClose} title="Job Details">
          <p>BODY_CONTENT</p>
        </Modal>
      </StrictMode>
    )
    const dialog = screen.getByRole('dialog', { name: 'Job Details' })

    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(dialog).toBeInTheDocument()
    expect(dialog).toBeVisible()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('still light-dismisses on a backdrop press', async () => {
    const onClose = vi.fn()
    render(
      <StrictMode>
        <Modal isOpen onClose={onClose} title="Backdrop">
          <button type="button">Inner</button>
        </Modal>
      </StrictMode>
    )
    const dialog = screen.getByRole('dialog', { name: 'Backdrop' })

    // Let the StrictMode teardown's stale event arrive and be ignored first.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(onClose).not.toHaveBeenCalled()

    // With `closedby="any"` unsupported here, the hook's pointer fallback
    // reproduces a backdrop press by calling close() on the element; the
    // resulting deferred close event must still reach the owner.
    await userEvent.click(dialog)
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('does not refuse the browser close request when Escape is allowed', async () => {
    render(
      <StrictMode>
        <Modal isOpen onClose={() => {}} title="Escapable">
          <p>x</p>
        </Modal>
      </StrictMode>
    )
    const dialog = screen.getByRole('dialog', { name: 'Escapable' })
    const cancel = new Event('cancel', { cancelable: true })
    dialog.dispatchEvent(cancel)
    expect(cancel.defaultPrevented).toBe(false)
  })
})
