/**
 * Shared accessible progress/meter bar exposing `role="progressbar"` (default)
 * or `role="meter"`, `aria-valuenow`, `aria-valuemin`, `aria-valuemax`,
 * optional `aria-valuetext`, and an accessible name via `aria-label` (ARIA14)
 * or `aria-labelledby` (ARIA16).
 *
 * Pass `decorative` when the bar sits inside an interactive control (such as a
 * button) whose label already announces the value, hiding the visual bar
 * from assistive technology with `aria-hidden="true"`.
 */
export default function ProgressBar({
  value = 0,
  min = 0,
  max = 100,
  role = 'progressbar',
  label,
  labelledBy,
  valueText,
  decorative = false,
  className = 'h-2 w-full overflow-hidden rounded-pill bg-surface-sunken',
  barClassName = 'h-full rounded-pill bg-primary-600 dark:bg-primary-500',
  barStyle,
}) {
  const numeric = value !== null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : min
  const clamped = Math.min(Math.max(numeric, min), max)
  const pct = max > min ? ((clamped - min) / (max - min)) * 100 : 0
  const fillStyle = barStyle ? { ...barStyle, width: `${pct}%` } : { width: `${pct}%` }

  if (decorative) {
    return (
      <div aria-hidden="true" className={className}>
        <div className={barClassName} style={fillStyle} />
      </div>
    )
  }

  const ariaRole = role === 'meter' ? 'meter' : 'progressbar'

  return (
    <div
      role={ariaRole}
      aria-valuenow={clamped}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuetext={valueText || undefined}
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      className={className}
    >
      <div className={barClassName} style={fillStyle} />
    </div>
  )
}
