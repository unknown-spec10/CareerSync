/**
 * Shared accessible progress meter exposing `role="progressbar"`,
 * `aria-valuenow`, `aria-valuemin`, `aria-valuemax`, and an accessible name
 * via `aria-label` (ARIA14) or `aria-labelledby` (ARIA16).
 */
export default function ProgressBar({
  value = 0,
  min = 0,
  max = 100,
  label,
  labelledBy,
  className = 'h-2 w-full overflow-hidden rounded-pill bg-surface-sunken',
  barClassName = 'h-full rounded-pill bg-primary-600 dark:bg-primary-500',
}) {
  const numeric = Number.isFinite(Number(value)) ? Number(value) : min
  const clamped = Math.min(Math.max(numeric, min), max)
  const pct = max > min ? ((clamped - min) / (max - min)) * 100 : 0

  return (
    <div
      role="progressbar"
      aria-valuenow={clamped}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      className={className}
    >
      <div className={barClassName} style={{ width: `${pct}%` }} />
    </div>
  )
}
