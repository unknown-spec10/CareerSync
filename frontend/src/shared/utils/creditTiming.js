/**
 * Formatting helpers for credit daily-cap reset times and weekly refill dates.
 *
 * Backend timestamps come from naive UTC datetimes (or ISO strings with `Z`).
 * Normalising naive ISO timestamps with a trailing `Z` ensures browsers parse
 * them as UTC and render accurate local times for the student.
 */

export const normalizeUtcIso = (isoString) => {
  if (typeof isoString !== 'string') return null
  const trimmed = isoString.trim()
  if (!trimmed) return null
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) return trimmed
  return `${trimmed}Z`
}

export const parseUtcDate = (isoString) => {
  const normalized = normalizeUtcIso(isoString)
  if (!normalized) return null
  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export const getNextUtcMidnightIso = (now = new Date()) => {
  const nextMidnight = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0)
  )
  return nextMidnight.toISOString()
}

export const formatRelativeUntil = (targetDate, now = new Date()) => {
  if (!(targetDate instanceof Date) || Number.isNaN(targetDate.getTime())) return null
  const diffMs = targetDate.getTime() - now.getTime()
  if (diffMs <= 0) return 'soon'

  const totalMinutes = Math.floor(diffMs / 60_000)
  if (totalMinutes < 1) return 'in <1m'

  const days = Math.floor(totalMinutes / (24 * 60))
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60)
  const minutes = totalMinutes % 60

  if (days > 0) {
    return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`
  }
  if (hours > 0) {
    return minutes > 0 ? `in ${hours}h ${minutes}m` : `in ${hours}h`
  }
  return `in ${minutes}m`
}

export const formatLocalResetTime = (isoString, now = new Date()) => {
  const date = parseUtcDate(isoString)
  if (!date) return null

  const timeLabel = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date)

  const relativeLabel = formatRelativeUntil(date, now)
  const fullLabel = relativeLabel && relativeLabel !== 'soon'
    ? `${timeLabel} (${relativeLabel})`
    : timeLabel

  return { timeLabel, relativeLabel, fullLabel }
}

export const formatLocalRefillDate = (isoString) => {
  const date = parseUtcDate(isoString)
  if (!date) return null

  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
}
