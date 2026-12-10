/**
 * Read a Server-Sent Events body as complete lines.
 *
 * A network chunk is not a line: it can end in the middle of a frame, or in the
 * middle of a multi-byte UTF-8 character. Decoding each chunk on its own and
 * splitting it immediately corrupts both — the skill-gap stream sends one token
 * per frame, so a lost fragment makes the final JSON unreadable. This helper
 * owns the decoder and the trailing partial line, so every caller only sees
 * whole, correctly decoded lines.
 *
 * Yields lines without their terminator (`\r\n` is normalised). A caller's
 * `signal` stops the loop and releases the reader; `onReader` exposes the raw
 * reader to a caller that owns its own abort path. The decoder is flushed at
 * end of stream, so a final line without a newline is still yielded.
 */
export async function* readSseLines(response, { signal, onReader } = {}) {
  if (!response?.body) return

  const reader = response.body.getReader()
  onReader?.(reader)
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false

  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read()
      if (done) {
        finished = true
        buffer += decoder.decode()
        break
      }
      buffer += decoder.decode(value, { stream: true })

      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        yield line.endsWith('\r') ? line.slice(0, -1) : line
        newline = buffer.indexOf('\n')
      }
    }

    if (!signal?.aborted && buffer) {
      yield buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer
    }
  } finally {
    if (!finished) {
      try {
        await reader.cancel()
      } catch {
        // silent-ok: cleanup: the reader is already released when the fetch aborted
      }
    }
  }
}

export default readSseLines
