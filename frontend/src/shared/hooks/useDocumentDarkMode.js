import { useEffect, useState } from 'react'

/**
 * Observe whether the root <html> element currently has the `dark` class.
 *
 * Unlike `useTheme`, this hook is read-only and never writes to the DOM or
 * localStorage, making it safe for third-party canvas components (such as
 * Excalidraw) that need to mirror the active document theme.
 */
export const useDocumentDarkMode = () => {
  const [isDark, setIsDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
  )

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return undefined
    const root = document.documentElement
    const sync = () => setIsDark(root.classList.contains('dark'))
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])

  return isDark
}

export default useDocumentDarkMode
