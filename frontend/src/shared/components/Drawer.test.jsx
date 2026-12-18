import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import Drawer from './Drawer'

function installBrowserDialog({ withClosedBy = false } = {}) {
  const proto = window.HTMLDialogElement?.prototype
  if (!proto) return () => {}
  const originalShowModal = proto.showModal
  const originalClose = proto.close
  const hadClosedBy = 'closedBy' in proto
  const originalClosedByDesc = Object.getOwnPropertyDescriptor(proto, 'closedBy')

  const showModalSpy = vi.fn(function showModal() {
    this.setAttribute('open', '')
  })
  const closeSpy = vi.fn(function close() {
    if (!this.open) return
    this.open = false
    this.dispatchEvent(new Event('close'))
  })

  proto.showModal = showModalSpy
  proto.close = closeSpy
  if (withClosedBy) {
    Object.defineProperty(proto, 'closedBy', {
      configurable: true,
      get() {
        return this.getAttribute('closedby') || 'auto'
      },
      set(value) {
        this.setAttribute('closedby', value)
      },
    })
  }

  return {
    showModalSpy,
    closeSpy,
    restore: () => {
      if (originalShowModal === undefined) delete proto.showModal
      else proto.showModal = originalShowModal
      if (originalClose === undefined) delete proto.close
      else proto.close = originalClose
      if (withClosedBy) {
        if (hadClosedBy && originalClosedByDesc) {
          Object.defineProperty(proto, 'closedBy', originalClosedByDesc)
        } else {
          delete proto.closedBy
        }
      }
    },
  }
}

describe('Drawer — shared native <dialog> primitive', () => {
  let restoreDialog = null

  afterEach(() => {
    restoreDialog?.()
    restoreDialog = null
  })

  it('does not render when closed', () => {
    render(
      <Drawer isOpen={false} onClose={() => {}} title="Hidden drawer">
        <p>Body</p>
      </Drawer>
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('renders a native <dialog class="app-drawer"> with showModal() and closes cleanly on unmount', () => {
    const native = installBrowserDialog({ withClosedBy: true })
    restoreDialog = native.restore

    const { unmount } = render(
      <Drawer isOpen onClose={() => {}} title="Details" className="max-w-[440px]">
        <p>Drawer body</p>
      </Drawer>
    )

    const dialog = screen.getByRole('dialog', { name: 'Details' })
    expect(dialog.tagName).toBe('DIALOG')
    expect(dialog).toHaveClass('app-drawer', 'max-w-[440px]')
    expect(dialog).toHaveAttribute('closedby', 'any')
    expect(dialog).not.toHaveAttribute('role')
    expect(dialog).not.toHaveAttribute('aria-modal')
    expect(native.showModalSpy).toHaveBeenCalledTimes(1)

    unmount()
    expect(native.closeSpy).toHaveBeenCalledTimes(1)
  })

  it('supports side="left" and labelledBy over title', () => {
    render(
      <Drawer isOpen onClose={() => {}} side="left" title="Fallback title" labelledBy="nav-heading">
        <h2 id="nav-heading">Navigation</h2>
      </Drawer>
    )

    const dialog = screen.getByRole('dialog', { name: 'Navigation' })
    expect(dialog).toHaveClass('app-drawer-left')
    expect(dialog).not.toHaveClass('app-drawer')
    expect(dialog).toHaveAttribute('aria-labelledby', 'nav-heading')
    expect(dialog).not.toHaveAttribute('aria-label')
  })

  it('allows Escape and backdrop light-dismiss when canDismiss is true in fallback mode', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <Drawer isOpen onClose={onClose} title="Dismissible">
        <button type="button">Inner action</button>
      </Drawer>
    )

    const dialog = screen.getByRole('dialog', { name: 'Dismissible' })
    await user.click(screen.getByRole('button', { name: 'Inner action' }))
    expect(onClose).not.toHaveBeenCalled()

    await user.click(dialog)
    expect(onClose).toHaveBeenCalledTimes(1)

    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('blocks Escape, cancel event, and backdrop click when canDismiss is false', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    render(
      <Drawer isOpen onClose={onClose} title="Busy drawer" canDismiss={false}>
        <p>Saving...</p>
      </Drawer>
    )

    const dialog = screen.getByRole('dialog', { name: 'Busy drawer' })
    expect(dialog).toHaveAttribute('closedby', 'none')

    const cancelEvent = new Event('cancel', { cancelable: true })
    dialog.dispatchEvent(cancelEvent)
    expect(cancelEvent.defaultPrevented).toBe(true)

    await user.keyboard('{Escape}')
    await user.click(dialog)
    expect(onClose).not.toHaveBeenCalled()
  })
})
