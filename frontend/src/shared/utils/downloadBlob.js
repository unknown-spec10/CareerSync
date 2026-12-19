/**
 * Trigger a browser file download for a Blob using a temporary anchor element.
 * Appends the anchor to document.body, removes it in a finally block even if
 * clicking throws, and defers object URL revocation so asynchronous browser
 * downloads are not cancelled.
 */
export function downloadBlob(blob, filename) {
  if (typeof document === 'undefined' || !document.body) {
    return
  }

  const objectUrl = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = objectUrl
  link.download = filename
  document.body.appendChild(link)

  try {
    link.click()
  } finally {
    link.remove()
    // Defer revocation: revoking synchronously can cancel the download in
    // browsers that start it asynchronously.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 0)
  }
}
