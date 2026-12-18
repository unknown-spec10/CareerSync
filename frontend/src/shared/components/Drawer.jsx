import { useDialog } from '../hooks/useDialog'

/**
 * Drawer — shared slide-over modal primitive built on native `<dialog>` and
 * `useDialog`.
 *
 * The browser supplies modal semantics (`role="dialog"`, `aria-modal`), top
 * layer stacking, inert background, focus containment, Esc/back-gesture
 * dismissal, and focus restoration to the invoker. Visual layout and
 * `@starting-style` slide transitions come from `.app-drawer` (right) and
 * `.app-drawer-left` (left) in `index.css`.
 *
 * `canDismiss` maps uniformly onto `closedby`, `lightDismiss`, and
 * `escapeDismiss` so in-flight mutations can block every dismissal path in
 * both native `closedby` and fallback browsers.
 */
export default function Drawer({
  isOpen,
  onClose,
  title,
  labelledBy,
  canDismiss = true,
  side = 'right',
  className = '',
  children,
}) {
  const drawerRef = useDialog({
    open: Boolean(isOpen),
    onClose: () => {
      if (canDismiss) onClose?.()
    },
    lightDismiss: canDismiss,
    escapeDismiss: canDismiss,
  })

  if (!isOpen) return null

  const baseClass = side === 'left' ? 'app-drawer-left' : 'app-drawer'

  return (
    <dialog
      ref={drawerRef}
      className={`${baseClass} ${className}`.trim()}
      aria-labelledby={labelledBy || undefined}
      aria-label={labelledBy ? undefined : (title || 'Drawer')}
      closedby={canDismiss ? 'any' : 'none'}
    >
      {children}
    </dialog>
  )
}
