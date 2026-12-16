import { StrictMode } from 'react'
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import useDialog from './useDialog'

// jsdom exposes the reflected `open` attribute but not HTMLDialogElement's
// showModal()/close() or the close event. Emulate only those pieces so the
// StrictMode teardown race can be reproduced deterministically: `close()`
// queues its event as a task, not inline, exactly like the platform does.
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

function Harness({ onClose, lightDismiss = true, escapeDismiss = true }) {
  const dialogRef = useDialog({
    open: true,
    onClose,
    lightDismiss,
    escapeDismiss,
  })
  return (
    <dialog ref={dialogRef} closedby="any">
      <button type="button">Inner</button>
    </dialog>
  )
}

describe('useDialog — delayed close event under StrictMode', () => {
  let restoreDialog

  beforeEach(() => {
    restoreDialog = installBrowserDialog()
  })

  afterEach(() => {
    restoreDialog()
  })

  it('keeps the dialog open after the teardown close event is delivered', async () => {
    const onClose = vi.fn()
    render(
      <StrictMode>
        <Harness onClose={onClose} />
      </StrictMode>,
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveAttribute('open')

    // Browser QA observed the stale close event 74–364 ms after opening;
    // hold well past that window before drawing any conclusion.
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(dialog).toBeInTheDocument()
    expect(dialog).toHaveAttribute('open')
    expect(dialog).toBeVisible()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('still reports a genuine close to the owner after a dismissal', async () => {
    const onClose = vi.fn()
    render(
      <StrictMode>
        <Harness onClose={onClose} />
      </StrictMode>,
    )
    const dialog = screen.getByRole('dialog')

    // Let the StrictMode teardown's stale event arrive and be ignored first.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(onClose).not.toHaveBeenCalled()

    // Esc/backdrop dismissal clears `open` before the browser queues the
    // close event. That event must still reach the owner.
    await act(async () => {
      dialog.close()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
