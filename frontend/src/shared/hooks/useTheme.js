import { useCallback, useEffect, useState } from 'react'

/**
 * Shared light/dark theme state.
 *
 * The preference has three possible values: 'system' (the default — follow the
 * OS and store nothing), 'light' and 'dark' (explicit overrides, persisted in
 * localStorage). Two separate surfaces are kept in sync:
 *
 *   - `documentElement.classList.toggle('dark')` for the app's Tailwind colors.
 *   - `<meta name="color-scheme">` for everything the browser paints itself
 *     (scrollbars, form controls, pickers, the initial canvas). index.css maps
 *     that meta back onto the `color-scheme` property, because author CSS wins
 *     over the meta's presentational hint.
 *
 * The inline script in index.html performs the same two writes before first
 * paint so a stored override never flashes the wrong scheme.
 */
export const THEME_STORAGE_KEY = 'theme'
const DARK_QUERY = '(prefers-color-scheme: dark)'

const systemPrefersDark = () => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function')
    return false
  return window.matchMedia(DARK_QUERY).matches
}

const readStoredPreference = () => {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY)
    return stored === 'light' || stored === 'dark' ? stored : 'system'
  } catch {
    // Storage can be blocked (private mode, third-party cookies); follow the OS.
    return 'system'
  }
}

export const useTheme = () => {
  const [preference, setPreference] = useState(readStoredPreference)
  const [systemDark, setSystemDark] = useState(systemPrefersDark)

  // The rendered scheme: an explicit override wins, otherwise the OS decides.
  const theme =
    preference === 'system' ? (systemDark ? 'dark' : 'light') : preference

  // Keep following the OS while no override is stored. The listener is
  // required because the system scheme can change at any time.
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    )
      return undefined
    const media = window.matchMedia(DARK_QUERY)
    if (!media) return undefined
    const onChange = (event) => setSystemDark(event.matches)
    media.addEventListener?.('change', onChange)
    return () => media.removeEventListener?.('change', onChange)
  }, [])

  // Reflect the resolved scheme onto the document and persist the override.
  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle('dark', theme === 'dark')

    const meta = document.querySelector('meta[name="color-scheme"]')
    if (meta) {
      meta.setAttribute(
        'content',
        preference === 'system' ? 'light dark' : preference,
      )
    }

    try {
      if (preference === 'system') {
        window.localStorage.removeItem(THEME_STORAGE_KEY)
      } else {
        window.localStorage.setItem(THEME_STORAGE_KEY, preference)
      }
    } catch {
      // The theme still applies for this page view even if it cannot persist.
    }
  }, [preference, theme])

  // Another tab may have toggled the theme; adopt its stored value.
  useEffect(() => {
    const onStorage = (event) => {
      if (event.key !== THEME_STORAGE_KEY) return
      setPreference(
        event.newValue === 'light' || event.newValue === 'dark'
          ? event.newValue
          : 'system',
      )
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  /**
   * Flip to the opposite of what is *rendered* right now. If that target
   * happens to equal the OS preference, the user is undoing their override, so
   * the stored value is cleared instead of pinning the scheme against future
   * OS changes.
   */
  const toggleTheme = useCallback(() => {
    const current =
      preference === 'system'
        ? systemPrefersDark()
          ? 'dark'
          : 'light'
        : preference
    const next = current === 'dark' ? 'light' : 'dark'
    setPreference(
      next === (systemPrefersDark() ? 'dark' : 'light') ? 'system' : next,
    )
  }, [preference])

  const setTheme = useCallback((value) => {
    setPreference(value === 'light' || value === 'dark' ? value : 'system')
  }, [])

  return { theme, preference, setTheme, setPreference, toggleTheme }
}

export default useTheme
