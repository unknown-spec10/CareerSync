import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { Toast, ToastContainer } from './Toast'

describe('Toast', () => {
  let showPopover
  let originalMatches
  let originalShowPopover

  beforeEach(() => {
    vi.useFakeTimers()
    showPopover = vi.fn()
    originalMatches = Element.prototype.matches
    originalShowPopover = Object.getOwnPropertyDescriptor(Element.prototype, 'showPopover')

    // jsdom has no Popover API, so provide the two pieces ToastContainer needs:
    // showPopover() and a `:popover-open` check that reports a closed popover.
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (selector) {
      if (selector === ':popover-open') return false
      return originalMatches.call(this, selector)
    })
    Object.defineProperty(Element.prototype, 'showPopover', {
      configurable: true,
      writable: true,
      value: showPopover,
    })
  })

  afterEach(() => {
    document.querySelectorAll('dialog[open]').forEach((dialog) => dialog.remove())
    if (originalShowPopover) {
      Object.defineProperty(Element.prototype, 'showPopover', originalShowPopover)
    } else {
      delete Element.prototype.showPopover
    }
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('defers its popover while a dialog is open and shows it once when the dialog closes', () => {
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)

    render(
      <ToastContainer
        toasts={[{ id: 1, message: 'Path restored', type: 'success' }]}
        removeToast={vi.fn()}
      />
    )

    // The dialog owns the top layer: the queued toast must stay out of it.
    expect(showPopover).not.toHaveBeenCalled()

    act(() => {
      dialog.dispatchEvent(new Event('close'))
    })

    expect(showPopover).toHaveBeenCalledTimes(1)
  })

  it('pauses the auto-dismiss timer while a dialog is open and runs the full 3000 ms after it closes', () => {
    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.appendChild(dialog)

    const removeToast = vi.fn()
    render(
      <ToastContainer
        toasts={[{ id: 42, message: 'Background sync complete', type: 'info', duration: 3000 }]}
        removeToast={removeToast}
      />
    )

    // Dialog stays open well past the 3000 ms toast duration: toast must not expire.
    act(() => { vi.advanceTimersByTime(10000) })
    expect(removeToast).not.toHaveBeenCalled()
    expect(showPopover).not.toHaveBeenCalled()

    // Closing the dialog opens the popover and starts the full 3000 ms timer.
    act(() => {
      dialog.removeAttribute('open')
      dialog.dispatchEvent(new Event('close'))
    })
    expect(showPopover).toHaveBeenCalledTimes(1)

    act(() => { vi.advanceTimersByTime(2999) })
    expect(removeToast).not.toHaveBeenCalled()

    act(() => { vi.advanceTimersByTime(1) })
    expect(removeToast).toHaveBeenCalledTimes(1)
    expect(removeToast).toHaveBeenCalledWith(42)
  })

  it('clears the removal timer while focus is inside the toast', () => {
    const onClose = vi.fn()
    render(<Toast message="Saved" duration={3000} onClose={onClose} />)
    const closeButton = screen.getByRole('button', { name: 'Close notification' })

    act(() => { vi.advanceTimersByTime(1000) })
    fireEvent.focusIn(closeButton)

    // The mount timer was cleared: time past its deadline cannot dismiss a
    // toast somebody is about to interact with.
    act(() => { vi.advanceTimersByTime(5000) })
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.focusOut(closeButton, { relatedTarget: document.body })

    // Leaving the toast starts a fresh full-duration timer.
    act(() => { vi.advanceTimersByTime(2999) })
    expect(onClose).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('defers and pauses an active toast when a dialog opens later, then shows it after close', async () => {
    const removeToast = vi.fn()
    render(
      <ToastContainer
        toasts={[{ id: 7, message: 'Saved', type: 'success', duration: 3000 }]}
        removeToast={removeToast}
      />
    )

    expect(showPopover).toHaveBeenCalledTimes(1)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(removeToast).not.toHaveBeenCalled()

    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    await act(async () => {
      document.body.appendChild(dialog)
      await Promise.resolve()
    })

    // While the dialog is open the toast is deferred; its timer does not expire.
    act(() => { vi.advanceTimersByTime(10000) })
    expect(removeToast).not.toHaveBeenCalled()
    expect(showPopover).toHaveBeenCalledTimes(1)

    await act(async () => {
      dialog.removeAttribute('open')
      dialog.dispatchEvent(new Event('close'))
      await Promise.resolve()
    })
    expect(showPopover).toHaveBeenCalledTimes(2)

    act(() => { vi.advanceTimersByTime(2999) })
    expect(removeToast).not.toHaveBeenCalled()
    act(() => { vi.advanceTimersByTime(1) })
    expect(removeToast).toHaveBeenCalledWith(7)
  })

  it('invokes the action callback and closes the toast when clicked', () => {
    const onClose = vi.fn()
    const onUndo = vi.fn()
    render(
      <Toast
        message="Role hidden from recommendations"
        duration={5000}
        action={{ label: 'Undo', onClick: onUndo }}
        onClose={onClose}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(onUndo).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
