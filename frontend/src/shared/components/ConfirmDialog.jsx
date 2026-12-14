import { AlertTriangle, Check } from 'lucide-react'
import Modal from './Modal'

/**
 * ConfirmDialog — application-wide confirmation pattern replacing native
 * window.confirm(). Built on the shared Modal so Escape/backdrop/focus
 * behavior stays consistent with every other dialog in the app.
 *
 * While `loading` is true no dismissal is possible: the dialog cannot be
 * backdrop-clicked or Escaped out of an operation that is already in flight.
 * `closeOnEscape` is forwarded unchanged (modulo `loading`) for callers that
 * explicitly want Esc-only dismissal; by default it follows
 * `closeOnOverlayClick`, so `closeOnOverlayClick={false}` means no dismiss at
 * all.
 */
export default function ConfirmDialog({
  isOpen,
  title,
  message,
  children,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive = false,
  loading = false,
  closeOnOverlayClick = true,
  closeOnEscape,
  onConfirm,
  onClose,
}) {
  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      size="sm"
      closeOnOverlayClick={closeOnOverlayClick && !loading}
      closeOnEscape={closeOnEscape && !loading}
    >
      <div className="flex items-start gap-3">
        {destructive && (
          <div className="w-10 h-10 rounded-card bg-error/10 border border-error/25 flex items-center justify-center shrink-0">
            <AlertTriangle className="w-5 h-5 text-error-ink" />
          </div>
        )}
        <p className="text-sm text-ink-muted leading-relaxed">{message}</p>
      </div>
      {children && <div className="mt-4">{children}</div>}
      <div className="mt-6 flex items-center justify-end gap-3">
        <button
          type="button"
          onClick={onClose}
          disabled={loading}
          autoFocus={destructive}
          className="app-btn-secondary app-btn-sm"
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={loading}
          aria-busy={loading}
          autoFocus={!destructive}
          className={
            destructive
              ? 'inline-flex h-9 items-center justify-center gap-2 rounded-card border border-transparent bg-error px-4 text-xs font-semibold text-white shadow-soft-xs transition-colors hover:bg-error/90 disabled:cursor-not-allowed disabled:opacity-60'
              : 'app-btn-primary app-btn-sm inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:opacity-60'
          }
        >
          {loading ? (
            <span
              className="h-4 w-4 shrink-0 animate-spin rounded-pill border-2 border-white/40 border-t-white"
              aria-hidden="true"
            />
          ) : (
            <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span>{confirmLabel}</span>
        </button>
      </div>
    </Modal>
  )
}
