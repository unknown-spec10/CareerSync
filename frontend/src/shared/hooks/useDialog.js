import { useEffect, useRef } from 'react'

/**
 * Drives a native `<dialog>` element as a modal.
 *
 * `open` must mirror whether the dialog element is currently rendered. The
 * hook opens it with `showModal()` once it exists, which is what supplies the
 * top layer, the inert background, focus containment, `Esc`/back-gesture
 * dismissal and focus return to the invoker. None of that is re-implemented
 * here — the code below only covers what the browser does not do for us:
 *
 *   - `close` is mapped back to React state so the owner can unmount.
 *   - Light dismiss is reproduced where `closedby` is unavailable (Safari).
 *   - Layout-less engines (jsdom, pre-dialog browsers) get a visible element
 *     and an `Esc` key handler.
 *
 * `lightDismiss` and `escapeDismiss` mirror the caller's declared `closedby`
 * semantics; both must be honoured by the JavaScript fallbacks, otherwise a
 * dialog that asked for no dismissal would still close in those engines.
 */
export const useDialog = ({ open = true, onClose, lightDismiss = true, escapeDismiss = true }) => {
  const dialogRef = useRef(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // Open as a true modal once the element is in the DOM.
  useEffect(() => {
    if (!open) return
    const dialog = dialogRef.current
    if (!dialog) return
    if (typeof dialog.showModal === 'function') {
      // Re-opening an already-open dialog throws, and React's development
      // remount can run this effect twice.
      if (!dialog.open) dialog.showModal()
    } else {
      dialog.setAttribute('open', '')
    }
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    const dialog = dialogRef.current
    if (!dialog) return undefined

    const handleClose = () => onCloseRef.current?.()
    dialog.addEventListener('close', handleClose)

    // `closedby="none"` is recent; where it is unsupported the browser would
    // still close on Esc, so the close request is refused explicitly too.
    const handleCancel = (event) => {
      if (!escapeDismiss) event.preventDefault()
    }
    dialog.addEventListener('cancel', handleCancel)

    // Without showModal() the browser provides neither Esc handling nor focus
    // containment, so the keyboard escape hatch has to stay in JavaScript —
    // but only when the caller allows Esc to dismiss at all.
    const needsKeyboardFallback = typeof dialog.showModal !== 'function'
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') onCloseRef.current?.()
    }
    if (needsKeyboardFallback && escapeDismiss) {
      document.addEventListener('keydown', handleKeyDown)
    }

    return () => {
      dialog.removeEventListener('close', handleClose)
      dialog.removeEventListener('cancel', handleCancel)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, escapeDismiss])

  // `closedby="any"` covers light dismiss in Chrome and Firefox. Where the
  // attribute is unknown, reproduce it: a press *and* a release outside the
  // dialog closes it, so a text-selection drag that happens to end on the
  // backdrop does not.
  useEffect(() => {
    if (!open || !lightDismiss) return undefined
    const dialog = dialogRef.current
    if (!dialog) return undefined
    if (typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype) {
      return undefined
    }

    const isOutside = (event) => {
      const rect = dialog.getBoundingClientRect()
      // Layout-less test environments report a zero-sized box; there the
      // dialog element itself is only the target for its own backdrop.
      if (rect.width === 0 && rect.height === 0) return event.target === dialog
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
    }

    let pressedOutside = false
    const onPointerDown = (event) => {
      pressedOutside = isOutside(event)
    }
    const onPointerUp = (event) => {
      if (!pressedOutside || !isOutside(event)) return
      pressedOutside = false
      if (typeof dialog.close === 'function') dialog.close()
      else onCloseRef.current?.()
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onPointerUp, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onPointerUp, true)
    }
  }, [open, lightDismiss])

  return dialogRef
}

export default useDialog
