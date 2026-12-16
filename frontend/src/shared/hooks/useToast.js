import { useCallback, useMemo, useState } from 'react'

let toastId = 0
const MAX_VISIBLE = 4

const normalise = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()

/**
 * Toast queue.
 *
 * Two production rules live here rather than in every caller:
 *  - **De-duplication.** A notice with the same type and text as one already on
 *    screen is refreshed (new id, restarted timer) instead of stacked. A single
 *    incident therefore shows one toast even if two code paths report it.
 *  - **Bounded queue.** At most MAX_VISIBLE notices are kept, oldest dropped, so
 *    a burst of failures cannot cover the page.
 */
export function useToast() {
  const [toasts, setToasts] = useState([])

  const addToast = useCallback(
    (message, type = 'info', duration = 3000, action = null) => {
      const text = String(message ?? '').trim()
      if (!text) return null

      const id = ++toastId
      setToasts((prev) => {
        const duplicate = prev.find(
          (toast) =>
            toast.type === type && normalise(toast.message) === normalise(text),
        )

        const next = duplicate
          ? prev.map((toast) =>
              toast.id === duplicate.id
                ? { ...toast, id, message: text, duration, action }
                : toast,
            )
          : [...prev, { id, message: text, type, duration, action }]

        return next.length > MAX_VISIBLE ? next.slice(-MAX_VISIBLE) : next
      })
      return id
    },
    [],
  )

  const removeToast = useCallback((id) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id))
  }, [])

  const success = useCallback(
    (message, duration, action) =>
      addToast(message, 'success', duration, action),
    [addToast],
  )
  const error = useCallback(
    (message, duration, action) => addToast(message, 'error', duration, action),
    [addToast],
  )
  const warning = useCallback(
    (message, duration, action) =>
      addToast(message, 'warning', duration, action),
    [addToast],
  )
  const info = useCallback(
    (message, duration, action) => addToast(message, 'info', duration, action),
    [addToast],
  )

  return useMemo(
    () => ({
      toasts,
      addToast,
      removeToast,
      success,
      error,
      warning,
      info,
    }),
    [toasts, addToast, removeToast, success, error, warning, info],
  )
}

export default useToast
