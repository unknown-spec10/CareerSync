/**
 * Shared accessible circular gauge exposing `role="meter"` (default) or
 * `role="progressbar"`, `aria-valuenow`, `aria-valuemin`, `aria-valuemax`,
 * optional `aria-valuetext`, and an accessible name via `aria-label` (ARIA14)
 * or `aria-labelledby` (ARIA16), while hiding the decorative `<svg>` track
 * from assistive technology.
 */
export default function CircularGauge({
  value = 0,
  min = 0,
  max = 100,
  role = 'meter',
  label,
  labelledBy,
  valueText,
  size = 144,
  radius = 56,
  strokeWidth = 10,
  strokeColor,
  trackClassName = 'stroke-hairline-strong fill-none',
  indicatorClassName = 'fill-none transition-[stroke-dashoffset] duration-700 motion-reduce:transition-none',
  className = 'relative w-36 h-36 flex items-center justify-center',
  children,
}) {
  const numeric = value !== null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : min
  const clamped = Math.min(Math.max(numeric, min), max)
  const ratio = max > min ? (clamped - min) / (max - min) : 0
  const center = size / 2
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference - ratio * circumference
  const ariaRole = role === 'progressbar' ? 'progressbar' : 'meter'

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
      <svg
        className="w-full h-full transform -rotate-90"
        viewBox={`0 0 ${size} ${size}`}
        aria-hidden="true"
      >
        <circle
          cx={center}
          cy={center}
          r={radius}
          className={trackClassName}
          strokeWidth={strokeWidth}
        />
        <circle
          cx={center}
          cy={center}
          r={radius}
          className={indicatorClassName}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          style={strokeColor ? { stroke: strokeColor } : undefined}
        />
      </svg>
      {children && (
        <div className="absolute flex flex-col items-center">
          {children}
        </div>
      )}
    </div>
  )
}
