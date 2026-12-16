import { forwardRef, useState } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import FormField from './FormField'

/**
 * Shared password field with an accessible >= 40x40px visibility toggle
 * (WCAG 2.2 2.5.8 / Technique C42) and the same label, hint and inline-error
 * wiring as every other form field.
 */
const PasswordInput = forwardRef(function PasswordInput(
  {
    id,
    label,
    hint,
    error,
    leadingIcon = null,
    showLabel = 'Show password',
    hideLabel = 'Hide password',
    className = '',
    ...inputProps
  },
  ref,
) {
  const [visible, setVisible] = useState(false)

  return (
    <FormField
      ref={ref}
      id={id}
      label={label}
      hint={hint}
      error={error}
      type={visible ? 'text' : 'password'}
      startIcon={leadingIcon}
      className={`app-input pr-12 ${className}`.trim()}
      endAdornment={
        <button
          type="button"
          onClick={() => setVisible((prev) => !prev)}
          aria-label={visible ? hideLabel : showLabel}
          aria-pressed={visible}
          className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-hairline hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-1 focus-visible:ring-offset-surface-raised"
        >
          {visible ? (
            <EyeOff className="h-5 w-5" aria-hidden="true" />
          ) : (
            <Eye className="h-5 w-5" aria-hidden="true" />
          )}
        </button>
      }
      {...inputProps}
    />
  )
})

PasswordInput.displayName = 'PasswordInput'

export default PasswordInput
