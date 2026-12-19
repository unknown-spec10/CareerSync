/**
 * Extract a user-facing error message from an axios-style error.
 *
 * Semantics: the backend `detail`, normalised to a string, else the fallback.
 * `detail` is a string for HTTPException but an ARRAY of `{type, loc, msg}` for
 * FastAPI/Pydantic request-validation failures (422). Returning that array
 * straight to a component renders an object as a React child and crashes the
 * page, so every shape is flattened here — one place, every call site safe.
 */
const fromDetailItem = (item) => {
  if (typeof item === 'string') return item.trim() || null
  if (!item || typeof item !== 'object') return null

  if (typeof item.msg === 'string' && item.msg.trim()) {
    // `loc` starts with "body"/"query"/"path"; the remaining parts are the
    // field path, which is what makes the message actionable.
    const loc = Array.isArray(item.loc)
      ? item.loc.filter((part) => typeof part === 'string' && !['body', 'query', 'path', 'header'].includes(part))
      : []
    const field = loc.join('.')
    return field ? `${field}: ${item.msg.trim()}` : item.msg.trim()
  }

  if (typeof item.message === 'string' && item.message.trim()) return item.message.trim()
  return null
}

export const getApiError = (err, fallback = 'Something went wrong') => {
  if (!err) return fallback

  const data = err.response?.data

  if (typeof data === 'string' && data.trim()) return data.trim()
  if (!data || typeof data !== 'object') return fallback

  const detail = data.detail

  if (typeof detail === 'string') return detail.trim() || fallback

  if (Array.isArray(detail)) {
    const messages = detail.map(fromDetailItem).filter(Boolean)
    if (messages.length > 0) return messages.join(' ')
    return fallback
  }

  const nested = fromDetailItem(detail)
  if (nested) return nested

  for (const key of ['message', 'error', 'detail']) {
    const value = data[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }

  return fallback
}

const isBlob = (value) => typeof Blob !== 'undefined' && value instanceof Blob

/**
 * Async counterpart to `getApiError` for requests configured with
 * `responseType: 'blob'`. Reads JSON or plain-text error bodies out of a Blob
 * and delegates normalisation to `getApiError`.
 */
export const getApiErrorAsync = async (err, fallback = 'Something went wrong') => {
  if (!err) return fallback

  const data = err.response?.data
  if (!isBlob(data)) return getApiError(err, fallback)

  let rawText = ''
  try {
    if (typeof data.text === 'function') {
      rawText = await data.text()
    } else if (typeof Response !== 'undefined') {
      rawText = await new Response(data).text()
    }
  } catch {
    return fallback
  }

  const trimmed = rawText.trim()
  if (!trimmed) return fallback

  let parsed = trimmed
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    // Plain-text error payload: let getApiError return the trimmed string.
  }

  return getApiError(
    { ...err, response: { ...err.response, data: parsed } },
    fallback
  )
}

export default getApiError
