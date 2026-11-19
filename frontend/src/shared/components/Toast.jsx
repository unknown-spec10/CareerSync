import { useEffect, useRef, useState } from 'react'
import { CheckCircle, XCircle, AlertTriangle, Info, X } from 'lucide-react'

const icons = {
  success: CheckCircle,
  error: XCircle,
  warning: AlertTriangle,
  info: Info
}

const colors = {
  success: 'bg-green-500/10 border-green-500/30 text-green-700 dark:text-green-400',
  error: 'bg-red-500/10 border-red-500/30 text-red-700 dark:text-red-400',
  warning: 'bg-yellow-500/10 border-yellow-500/30 text-yellow-700 dark:text-yellow-400',
  info: 'bg-blue-500/10 border-blue-500/30 text-blue-700 dark:text-blue-400'
}

export function Toast({ message, type = 'info', duration = 3000, onClose }) {
  const Icon = icons[type] || Info
  const [paused, setPaused] = useState(false)

  // A dismissal timer must never take a toast away from someone who is
  // interacting with it (for example, tabbing to its Close button).
  useEffect(() => {
    if (!duration || paused) return undefined
    const timer = setTimeout(onClose, duration)
    return () => clearTimeout(timer)
  }, [duration, paused, onClose])

  return (
    <div
      className={`toast-item flex items-center gap-3 rounded-card border px-4 py-3 ${colors[type]} shadow-soft-lg`}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setPaused(false)
      }}
    >
      <Icon className="h-5 w-5 flex-shrink-0" aria-hidden="true" />
      <p className="flex-1 text-sm font-medium">{message}</p>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close notification"
        className="flex-shrink-0 rounded-card p-1 transition-opacity hover:opacity-70"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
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

  useEffect(() => {
    const region = regionRef.current
    if (!region || typeof region.showPopover !== 'function') return undefined

    if (!hasToasts) {
      if (region.matches(':popover-open')) region.hidePopover()
      return undefined
    }

    // Never surface a toast over a modal dialog. A dialog owns the top layer and
    // the user's attention; the message stays queued and appears once it closes.
    const openDialog = document.querySelector('dialog[open]')
    const show = () => {
      try {
        if (!region.matches(':popover-open')) region.showPopover()
      } catch {
        // showPopover() throws when already open; nothing to do.
      }
    }

    if (openDialog) {
      openDialog.addEventListener('close', show, { once: true })
      return () => openDialog.removeEventListener('close', show)
    }

    show()
    return undefined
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
            onClose={() => removeToast(toast.id)}
          />
        ))}
      </div>
    </div>
  )
}
