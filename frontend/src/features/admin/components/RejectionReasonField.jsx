import { useId, useRef } from 'react'

export const REJECTION_REASON_MAX_LENGTH = 500

export const REJECTION_REASON_PRESETS = [
  'Incomplete description',
  'Unverified employer',
  'Policy violation',
]

/**
 * Shared rejection reason input with optional quick-select preset chips and a
 * 500-character-capped textarea matching `JobRejectBody` on the backend.
 */
export default function RejectionReasonField({
  value,
  onChange,
  disabled = false,
  id,
  rows = 2,
}) {
  const generatedId = useId()
  const inputId = id || generatedId
  const textareaRef = useRef(null)
  const text = typeof value === 'string' ? value : ''

  const handleChipClick = (preset) => {
    if (disabled) return
    onChange(preset)
    textareaRef.current?.focus()
  }

  return (
    <div>
      <label
        htmlFor={inputId}
        className="mb-2 block text-caption font-medium text-ink"
      >
        Rejection reason (optional for audit log)
      </label>

      <div className="mb-2.5 flex flex-wrap gap-1.5">
        {REJECTION_REASON_PRESETS.map((preset) => {
          const active = text.trim() === preset
          return (
            <button
              key={preset}
              type="button"
              disabled={disabled}
              onClick={() => handleChipClick(preset)}
              className={`rounded-pill border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                active
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-hairline bg-surface-sunken text-ink-muted hover:border-hairline-strong hover:text-ink'
              }`}
            >
              {preset}
            </button>
          )
        })}
      </div>

      <div className="relative">
        <textarea
          ref={textareaRef}
          id={inputId}
          rows={rows}
          maxLength={REJECTION_REASON_MAX_LENGTH}
          disabled={disabled}
          value={text}
          onChange={(event) =>
            onChange(event.target.value.slice(0, REJECTION_REASON_MAX_LENGTH))
          }
          placeholder="Explain why this listing cannot be published..."
          className="app-textarea w-full resize-none pb-6 text-caption disabled:cursor-not-allowed disabled:opacity-60"
        />
        <span
          aria-live="polite"
          className="pointer-events-none absolute bottom-2 right-3 text-[11px] font-medium text-ink-subtle"
        >
          {text.length} / {REJECTION_REASON_MAX_LENGTH}
        </span>
      </div>
    </div>
  )
}
