/**
 * Copy text to the user's clipboard using the modern Clipboard API when
 * available, falling back to a temporary off-screen textarea and
 * document.execCommand('copy') otherwise. Never throws; resolves to true on
 * success and false on failure.
 */
export async function copyTextToClipboard(text) {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false
  }

  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)

  try {
    area.select()
    return typeof document.execCommand === 'function' && Boolean(document.execCommand('copy'))
  } catch {
    return false
  } finally {
    document.body.removeChild(area)
  }
}
