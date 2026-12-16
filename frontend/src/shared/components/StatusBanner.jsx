const TONE_CLASSES = {
  info: 'border-primary-500/25 bg-primary-500/10 text-primary-700 dark:text-primary-300',
  success: 'border-success/25 bg-success/10 text-success-ink',
  warning: 'border-warning/40 bg-warning/10 text-ink',
  error: 'border-error/25 bg-error/10 text-error-ink',
}

/**
 * Shared accessible inline status banner.
 *
 * Uses `role="status"` (ARIA22) for polite info/success updates and
 * `role="alert"` (ARIA19) for assertive error/warning announcements.
 */
export default function StatusBanner({
  tone = 'info',
  role: roleOverride,
  title,
  message,
  children,
  className = '',
  unstyled = false,
  ...rest
}) {
  const computedRole =
    roleOverride ??
    (tone === 'error' || tone === 'warning' ? 'alert' : 'status')
  const toneClass = TONE_CLASSES[tone] || TONE_CLASSES.info
  const baseClass = unstyled
    ? className
    : `rounded-card border px-4 py-3 text-caption font-medium ${toneClass} ${className}`.trim()

  const body = children ?? message

  return (
    <div role={computedRole} className={baseClass} {...rest}>
      {title && <p className="font-semibold">{title}</p>}
      {body}
    </div>
  )
}
