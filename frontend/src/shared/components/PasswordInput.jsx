import { useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'

/**
 * Shared password input with an accessible >= 40x40px visibility toggle
 * (WCAG 2.2 2.5.8 / Technique C42) and matching right padding so typed
 * characters never collide with the toggle button.
 */
export default function PasswordInput({
  id,
  className = '',
  leadingIcon = null,
  showLabel = 'Show password',
  hideLabel = 'Hide password',
  ...inputProps
}) {
  const [visible, setVisible] = useState(false)

  return (
    <div className="relative">
      {leadingIcon}
      <input
        id={id}
        type={visible ? 'text' : 'password'}
        className={`app-input pr-12 ${className}`.trim()}
        {...inputProps}
      />
      <button
        type="button"
        onClick={() => setVisible((prev) => !prev)}
        aria-label={visible ? hideLabel : showLabel}
        aria-pressed={visible}
        className="absolute right-0.5 top-1/2 -translate-y-1/2 inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg bg-surface-sunken text-ink-muted transition-colors hover:bg-hairline hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-1 focus-visible:ring-offset-surface-raised dark:bg-surface-overlay dark:hover:bg-hairline-strong"
      >
        {visible ? (
          <EyeOff className="h-5 w-5" aria-hidden="true" />
        ) : (
          <Eye className="h-5 w-5" aria-hidden="true" />
        )}
      </button>
    </div>
  )
}
