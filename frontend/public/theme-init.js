/**
 * Pre-paint theme guard.
 *
 * Loaded as a classic (blocking) script from index.html, before the app bundle,
 * so a stored light/dark override is applied to the very first paint. It writes
 * the same two surfaces useTheme() owns at runtime:
 *
 *   1. the `.dark` class that the app's Tailwind palette reads;
 *   2. <meta name="color-scheme">, which themes everything the browser paints
 *      itself (scrollbars, form controls, pickers, the initial canvas).
 *
 * It lives in public/ rather than inline in index.html because the deployed
 * nginx sends `script-src 'self'` — an inline script would be blocked.
 * Keep it dependency-free and tiny: it runs before any other script.
 */
(function () {
  try {
    var stored = window.localStorage.getItem('theme')
    if (stored !== 'light' && stored !== 'dark') return

    var meta = document.querySelector('meta[name="color-scheme"]')
    if (meta) meta.setAttribute('content', stored)
    document.documentElement.classList.toggle('dark', stored === 'dark')
  } catch (error) {
    // Blocked storage (private mode, third-party cookie rules): the page simply
    // follows the OS preference, which is the meta's default value.
  }
})()
