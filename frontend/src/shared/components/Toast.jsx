import { useEffect, useRef, useState } from 'react'
import { CheckCircle, XCircle, AlertTriangle, Info, X } from 'lucide-react'

const icons = {
  success: CheckCircle,
  error: XCircle,
  warning: AlertTriangle,
  info: Info
}

const colors = {
  success: 'bg-success/10 border-success/30 text-success-ink',
  error: 'bg-error/10 border-error/30 text-error-ink',
  warning: 'bg-warning/10 border-warning/30 text-warning-ink',
  info: 'bg-primary-500/10 border-primary-500/30 text-primary-700 dark:text-primary-300'
}

export function Toast({ message, type = 'info', duration = 3000, action = null, paused = false, onClose }) {
  const Icon = icons[type] || Info
  const [focusPaused, setFocusPaused] = useState(false)
  const isPaused = paused || focusPaused

  // A dismissal timer must never take a toast away from someone who is
  // interacting with it (for example, tabbing to its Close button) or while
  // ToastContainer is deferring display behind an open modal dialog.
  useEffect(() => {
    if (!duration || isPaused) return undefined
    const timer = setTimeout(onClose, duration)
    return () => clearTimeout(timer)
  }, [duration, isPaused, onClose])

  return (
    <div
      className="toast-item overflow-hidden rounded-card bg-surface-raised shadow-soft-lg"
      onFocusCapture={() => setFocusPaused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusPaused(false)
      }}
    >
      <div className={`flex items-center gap-3 rounded-card border px-4 py-3 ${colors[type]}`}>
        <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
        <p className="flex-1 text-sm font-medium">{message}</p>
        {action?.label && typeof action?.onClick === 'function' && (
          <button
            type="button"
            onClick={() => {
              action.onClick()
              onClose()
            }}
            className="shrink-0 whitespace-nowrap rounded-card px-2 py-1 text-sm font-bold underline-offset-2 hover:underline focus:outline-none"
          >
            {action.label}
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close notification"
          className="shrink-0 rounded-card p-1 transition-opacity hover:opacity-70"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

/**
 * Toast region.
 *
 * The stack is a single `popover="manual"` element: manual (not auto) so that
 * interacting with the page does not dismiss a message, and a popover so it
 * renders in the top layer where no ancestor `overflow` or `transform` can
 * clip it. The live region wraps the popover rather than living inside it so
 * that it exists, visible to assistive tech, before the first toast arrives.
 */
export function ToastContainer({ toasts = [], removeToast }) {
  const regionRef = useRef(null)
  const announcedRef = useRef(new Set())
  const hasToasts = toasts.length > 0
  const [deferred, setDeferred] = useState(false)

  useEffect(() => {
    const region = regionRef.current
    if (!region || typeof region.showPopover !== 'function') {
      setDeferred(false)
      return undefined
    }

    if (!hasToasts) {
      setDeferred(false)
      if (region.matches(':popover-open')) region.hidePopover()
      return undefined
    }

    // Never surface a toast over a modal dialog. A dialog owns the top layer and
    // the user's attention; the message stays queued (with its timer paused) and
    // appears once every open dialog closes. This covers both toasts raised while
    // a dialog is already open and dialogs opened while a toast is on screen.
    const listenedDialogs = new Set()
    let activeRegionOpen = false

    const hideRegion = () => {
      try {
        if (region.matches(':popover-open')) region.hidePopover?.()
      } catch {
        // Popover may already be closed.
      }
      activeRegionOpen = false
    }

    const show = () => {
      if (activeRegionOpen) return
      try {
        if (!region.matches(':popover-open')) region.showPopover()
      } catch {
        // showPopover() throws when already open; nothing to do.
      }
      activeRegionOpen = true
      setDeferred(false)
    }

    const listenForClose = (dialog) => {
      if (!dialog || listenedDialogs.has(dialog)) return
      listenedDialogs.add(dialog)
      dialog.addEventListener('close', handleDialogClose, { once: true })
    }

    const remainingOpenDialogs = (excluding = null) =>
      Array.from(document.querySelectorAll('dialog[open]')).filter(
        (dialog) => dialog !== excluding
      )

    const handleDialogClose = (event) => {
      const closedDialog = event.currentTarget
      listenedDialogs.delete(closedDialog)
      const remaining = remainingOpenDialogs(closedDialog)
      if (remaining.length > 0) {
        setDeferred(true)
        remaining.forEach(listenForClose)
        return
      }
      show()
    }

    const syncWithDialogs = () => {
      const openDialogs = remainingOpenDialogs()
      if (openDialogs.length === 0) {
        show()
        return
      }
      setDeferred(true)
      if (activeRegionOpen) hideRegion()
      openDialogs.forEach(listenForClose)
    }

    const openDialog = document.querySelector('dialog[open]')
    if (openDialog) {
      setDeferred(true)
      listenForClose(openDialog)
    } else {
      show()
    }

    // Dialogs can open after the toast is already queued/visible (e.g. a global
    // failure toast followed by an error dialog). Observe open-state changes so
    // the region is deferred/hidden and the timer pauses until it closes.
    const observer =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => syncWithDialogs())
        : null
    observer?.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['open'],
    })

    return () => {
      observer?.disconnect()
      for (const dialog of listenedDialogs) {
        dialog.removeEventListener('close', handleDialogClose)
      }
      listenedDialogs.clear()
    }
  }, [hasToasts])

  // ariaNotify() where it exists; the wrapping live region is the fallback.
  useEffect(() => {
    const region = regionRef.current
    if (!region || typeof region.ariaNotify !== 'function') return
    for (const toast of toasts) {
      if (announcedRef.current.has(toast.id)) continue
      announcedRef.current.add(toast.id)
      region.ariaNotify(toast.message)
    }
    if (announcedRef.current.size > 50) {
      announcedRef.current = new Set(toasts.map((toast) => toast.id))
    }
  }, [toasts])

  return (
    <div role="region" aria-label="Notifications" aria-live="polite" aria-atomic="false" className="contents">
      <div ref={regionRef} popover="manual" className="toast-region">
        {toasts.map((toast) => (
          <Toast
            key={toast.id}
            message={toast.message}
            type={toast.type}
            duration={toast.duration}
            action={toast.action}
            paused={deferred}
            onClose={() => removeToast(toast.id)}
          />
        ))}
      </div>
    </div>
  )
}
