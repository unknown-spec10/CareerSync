import { forwardRef, useId } from 'react'
import { AlertCircle } from 'lucide-react'

const DEFAULT_CONTROL_CLASS = {
  input: 'app-input',
  textarea: 'app-textarea',
  select: 'app-input',
}

const FormField = forwardRef(function FormField(
  {
    id,
    label,
    srOnlyLabel = false,
    as = 'input',
    hint,
    error,
    startIcon,
    endAdornment,
    wrapperClassName = '',
    labelClassName = '',
    hintClassName = '',
    className,
    'aria-describedby': ariaDescribedBy,
    children,
    ...rest
  },
  ref,
) {
  const generatedId = useId()
  const fieldId = id || generatedId
  const hintId = hint ? `${fieldId}-hint` : undefined
  const errorId = error ? `${fieldId}-error` : undefined

  const describedBy =
    [ariaDescribedBy, hintId, errorId].filter(Boolean).join(' ') || undefined
  const hasError = Boolean(error)

  const baseControlClass = className || DEFAULT_CONTROL_CLASS[as] || 'app-input'
  const controlClassName = [
    baseControlClass,
    hasError ? 'border-error focus:border-error focus:ring-error/20' : '',
  ]
    .filter(Boolean)
    .join(' ')

  const computedLabelClassName = srOnlyLabel
    ? 'sr-only'
    : labelClassName || 'app-label mb-2 block'

  const ControlTag =
    as === 'textarea' ? 'textarea' : as === 'select' ? 'select' : 'input'

  const controlProps = {
    ref,
    id: fieldId,
    className: controlClassName,
    'aria-invalid': hasError,
    'aria-describedby': describedBy,
    ...rest,
  }

  const controlElement =
    as === 'select' ? (
      <ControlTag {...controlProps}>{children}</ControlTag>
    ) : (
      <ControlTag {...controlProps} />
    )

  return (
    <div className={wrapperClassName || undefined}>
      {label !== undefined && label !== null && (
        <label htmlFor={fieldId} className={computedLabelClassName}>
          {label}
        </label>
      )}
      {startIcon || endAdornment ? (
        <div className="relative">
          {startIcon && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-ink-subtle"
            >
              {startIcon}
            </span>
          )}
          {controlElement}
          {endAdornment && (
            <div className="absolute inset-y-0 right-0 flex items-center pr-3">
              {endAdornment}
            </div>
          )}
        </div>
      ) : (
        controlElement
      )}
      {hint && (
        <p
          id={hintId}
          className={hintClassName || 'mt-1 text-caption text-ink-subtle'}
        >
          {hint}
        </p>
      )}
      {hasError && (
        <p
          id={errorId}
          role="alert"
          className="mt-1.5 flex items-center gap-1.5 text-caption font-medium text-error-ink"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </p>
      )}
    </div>
  )
})

FormField.displayName = 'FormField'

export default FormField
