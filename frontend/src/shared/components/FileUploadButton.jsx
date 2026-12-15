import { useRef } from 'react'

/**
 * Native `<button type="button">` file upload trigger paired with a hidden
 * sibling `<input type="file">`. Replaces invalid `<label role="button">`
 * patterns so click, Enter, and Space all activate the file picker natively.
 */
export default function FileUploadButton({
  accept,
  onChange,
  disabled = false,
  multiple = false,
  className = '',
  children,
  onClick,
  ...buttonProps
}) {
  const inputRef = useRef(null)

  const handleClick = (event) => {
    onClick?.(event)
    if (!disabled && !event.defaultPrevented) {
      inputRef.current?.click()
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        disabled={disabled}
        className={className}
        {...buttonProps}
      >
        {children}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={multiple}
        onChange={onChange}
        disabled={disabled}
        className="hidden"
        tabIndex={-1}
        aria-hidden="true"
      />
    </>
  )
}
