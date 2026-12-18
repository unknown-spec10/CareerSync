import { createContext, useContext, useId, useRef } from 'react'

const RadioCardGroupContext = createContext(null)

/**
 * Accessible native radio card group primitive.
 *
 * Built on `<fieldset>`, visually hidden `<legend>`, `<label>`, and `sr-only`
 * `<input type="radio">` controls for native roving `Tab` semantics, arrow-key
 * navigation, and disabled option skipping (WCAG 2.2 G108, G202, G115).
 */
export default function RadioCardGroup({
  label,
  name,
  value,
  onChange,
  disabled = false,
  className = '',
  fieldsetClassName = '',
  legendClassName = 'sr-only',
  onKeyDown,
  children,
  ...rest
}) {
  const generatedName = useId()
  const groupName = name || generatedName
  const fieldsetRef = useRef(null)

  const handleKeyDown = (event) => {
    onKeyDown?.(event)
    if (event.defaultPrevented) return

    const target = event.target
    if (
      !target ||
      target.tagName !== 'INPUT' ||
      target.type !== 'radio' ||
      target.name !== groupName
    ) {
      return
    }

    const forwardKeys = ['ArrowDown', 'ArrowRight']
    const backwardKeys = ['ArrowUp', 'ArrowLeft']
    if (!forwardKeys.includes(event.key) && !backwardKeys.includes(event.key)) {
      return
    }

    const radios = Array.from(
      fieldsetRef.current?.querySelectorAll('input[type="radio"]:not(:disabled)') || []
    ).filter((radio) => radio.name === groupName)

    if (radios.length === 0) return

    const currentIndex = radios.indexOf(target)
    if (currentIndex === -1) return

    const delta = forwardKeys.includes(event.key) ? 1 : -1
    const nextIndex = (currentIndex + delta + radios.length) % radios.length
    const nextRadio = radios[nextIndex]
    if (!nextRadio) return

    event.preventDefault()
    nextRadio.focus()
    if (nextRadio !== target) {
      nextRadio.click()
    }
  }

  const ctx = {
    name: groupName,
    value,
    onChange,
    disabled,
  }

  return (
    <RadioCardGroupContext.Provider value={ctx}>
      <fieldset
        ref={fieldsetRef}
        onKeyDown={handleKeyDown}
        className={`min-w-0 border-0 p-0 m-0 ${fieldsetClassName}`.trim()}
        {...rest}
      >
        <legend className={legendClassName}>{label}</legend>
        <div className={className}>{children}</div>
      </fieldset>
    </RadioCardGroupContext.Provider>
  )
}

export function RadioCard({
  value,
  checked,
  disabled = false,
  className = '',
  children,
  ...rest
}) {
  const ctx = useContext(RadioCardGroupContext)
  const isChecked = checked !== undefined ? checked : ctx?.value === value
  const isDisabled = Boolean(disabled || ctx?.disabled)

  return (
    <label
      className={`block ${
        isDisabled ? 'cursor-not-allowed' : 'cursor-pointer'
      } has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary-500 has-[:focus-visible]:ring-offset-1 ${className}`.trim()}
      {...rest}
    >
      <input
        type="radio"
        name={ctx?.name}
        value={String(value)}
        checked={Boolean(isChecked)}
        disabled={isDisabled}
        onChange={() => {
          if (!isDisabled) {
            ctx?.onChange?.(value)
          }
        }}
        className="sr-only"
      />
      {children}
    </label>
  )
}
