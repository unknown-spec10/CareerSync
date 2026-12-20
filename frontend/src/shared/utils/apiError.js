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

const inferCreditReason = (message) => {
  if (/learning paths? per day|daily generation limit/i.test(message)) {
    return 'daily_generation_limit_reached'
  }
  if (/daily (?:usage )?limit reached/i.test(message)) return 'daily_limit_reached'
  if (/weekly (?:interview )?limit reached/i.test(message)) return 'weekly_interview_limit_reached'
  if (/insufficient credits|not enough credits|no credits left|out of credits|need(?:s)? (?:at least )?\d+ credits?/i.test(message)) {
    return 'insufficient_credits'
  }
  return 'credit_charge_failed'
}

/**
 * Extract structured HTTP 402 credit-limit metadata from an axios-style error.
 *
 * Returns `null` for non-402 errors. For structured backend 402 payloads,
 * preserves `reason`, `isPremium`, `canUpgradeToResolve`, `dailyResetAt`,
 * `nextRefillAt`, and daily usage counters. For legacy plain-string 402
 * responses, infers `reason` and `canUpgradeToResolve` safely so daily-cap
 * blocks never advertise an upgrade link.
 */
export const parseCreditError = (err, fallback = 'Credit limit reached.') => {
  if (!err) return null
  const status = err?.response?.status ?? err?.status ?? null
  if (status !== 402) return null

  const data = err?.response?.data
  const detail = data && typeof data === 'object' ? data.detail : null
  const structured =
    detail && typeof detail === 'object' && !Array.isArray(detail)
      ? detail
      : data && typeof data === 'object' && typeof data.reason === 'string'
        ? data
        : null

  const message = getApiError(err, fallback)

  if (structured) {
    const reason =
      typeof structured.reason === 'string' && structured.reason.trim()
        ? structured.reason.trim()
        : inferCreditReason(message)
    const isPremium = Boolean(structured.is_premium)
    const canUpgradeToResolve =
      typeof structured.can_upgrade_to_resolve === 'boolean'
        ? structured.can_upgrade_to_resolve
        : reason !== 'daily_limit_reached' &&
          reason !== 'daily_generation_limit_reached' &&
          reason !== 'credit_charge_failed' &&
          !isPremium

    return {
      status: 402,
      message,
      reason,
      isPremium,
      canUpgradeToResolve,
      dailyResetAt: typeof structured.daily_reset_at === 'string' ? structured.daily_reset_at : null,
      nextRefillAt: typeof structured.next_refill_at === 'string' ? structured.next_refill_at : null,
      creditsUsedToday:
        typeof structured.credits_used_today === 'number' ? structured.credits_used_today : null,
      maxDailyCredits:
        typeof structured.max_daily_credits === 'number' ? structured.max_daily_credits : null,
      remainingToday:
        typeof structured.remaining_today === 'number' ? structured.remaining_today : null,
      credits: typeof structured.credits === 'number' ? structured.credits : null,
      cost: typeof structured.cost === 'number' ? structured.cost : null,
    }
  }

  const reason = inferCreditReason(message)
  const legacyUpgradeResolvable =
    reason === 'insufficient_credits' || reason === 'weekly_interview_limit_reached'
  return {
    status: 402,
    message,
    reason,
    isPremium: false,
    canUpgradeToResolve: legacyUpgradeResolvable,
    dailyResetAt: null,
    nextRefillAt: null,
    creditsUsedToday: null,
    maxDailyCredits: null,
    remainingToday: null,
    credits: null,
    cost: null,
  }
}

export default getApiError
