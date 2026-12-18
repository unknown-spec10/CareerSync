import React, { useEffect, useRef } from 'react'
import { AlertCircle, X } from 'lucide-react'
import { useDialog } from '../hooks/useDialog'
import ScrollableRegion from './ScrollableRegion'

const SIZES = {
  sm: 'max-w-md',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
  full: 'max-w-7xl',
}

/**
 * Modal — the app's single blocking-overlay primitive, built on the native
 * <dialog> element.
 *
 * The browser supplies the accessibility semantics (role=dialog, aria-modal),
 * the top layer, the inert background, focus containment, Esc/back-gesture
 * dismissal and focus return to the invoker, so none of that is re-created
 * here. Scrolling behind the overlay is contained in CSS (index.css), not by
 * locking `body` overflow. Entry/exit animation comes from @starting-style and
 * `transition-behavior: allow-discrete`; there is no animation library here.
 *
 * `footer` is an optional action row pinned below the scrolling body so a
 * dialog's primary actions stay reachable while long content scrolls.
 *
 * Dismissal is opt-out and explicit:
 *   - default: `closedby="any"` — a backdrop press or Esc/back gesture closes.
 *   - `closeOnOverlayClick={false}`: no user-initiated dismissal at all
 *     (`closedby="none"`), Esc included. The caller must supply a button.
 *   - `closeOnEscape` exists for the rare caller that wants Esc-only dismissal
 *     (e.g. Esc = Cancel on a destructive confirm): `closeOnOverlayClick={false}`
 *     plus `closeOnEscape` yields `closedby="closerequest"`. Esc defaults to
 *     following `closeOnOverlayClick`; an explicit `closeOnEscape={false}`
 *     disables every native dismissal, backdrop included, because `closedby`
 *     has no backdrop-only value.
 */
export default function Modal({
  isOpen,
  onClose,
  title,
  children,
  footer,
  error = '',
  size = 'md',
  showCloseButton = true,
  closeOnOverlayClick = true,
  closeOnEscape,
  className = '',
  labelledBy,
}) {
  const titleId = React.useId()
  const errorRef = useRef(null)
  const escapeDismiss = closeOnEscape ?? closeOnOverlayClick
  // One value drives both the native attribute and the JS fallbacks so engines
  // without `closedby` cannot dismiss a dialog this one holds open.
  const closedBy = !escapeDismiss ? 'none' : (closeOnOverlayClick ? 'any' : 'closerequest')
  const dialogRef = useDialog({
    open: Boolean(isOpen),
    onClose,
    lightDismiss: closedBy === 'any',
    escapeDismiss,
  })

  useEffect(() => {
    if (!isOpen || !error) return
    if (typeof errorRef.current?.scrollIntoView === 'function') {
      const reduceMotion =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      errorRef.current.scrollIntoView({
        block: 'nearest',
        behavior: reduceMotion ? 'auto' : 'smooth',
      })
    }
  }, [isOpen, error])

  if (!isOpen) return null

  const headingId = labelledBy || titleId

  return (
    <dialog
      ref={dialogRef}
      className={`app-dialog ${SIZES[size] ?? SIZES.md} ${className}`.trim()}
      aria-labelledby={labelledBy || title ? headingId : undefined}
      aria-label={labelledBy || title ? undefined : 'Dialog'}
      closedby={closedBy}
    >
      {(title || showCloseButton) && (
        <div className="mb-4 flex items-center justify-between gap-3 border-b border-hairline pb-4">
          {title && (
            <h2 id={headingId} className="font-display text-title text-ink">
              {title}
            </h2>
          )}
          {showCloseButton && (
            <button
              type="button"
              onClick={onClose}
              aria-label="Close dialog"
              className="rounded-card p-2 text-ink-muted transition-colors hov-surface hover:text-ink"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      <ScrollableRegion
        labelledBy={labelledBy || title ? headingId : undefined}
        label={labelledBy || title ? undefined : 'Dialog content'}
        className="max-h-[70vh] overflow-y-auto"
      >
        {error && (
          <div
            ref={errorRef}
            role="alert"
            className="mb-4 flex items-start gap-2.5 rounded-card border border-error/25 bg-error/10 p-3 text-caption font-medium text-error-ink"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}
        {children}
      </ScrollableRegion>

      {footer && <div className="mt-4 border-t border-hairline pt-4">{footer}</div>}
    </dialog>
  )
}
