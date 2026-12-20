import { useEffect, useId, useState } from 'react'
import { AlertCircle, Check, Copy, Loader2, Sparkles } from 'lucide-react'
import api from '../api/api'
import { useBusyAction } from '../hooks/useBusyAction'
import { CACHE_KEYS, invalidate } from '../hooks/useCachedQuery'
import { useCopyStatus } from '../hooks/useCopyStatus'
import { getApiError, parseCreditError } from '../utils/apiError'
import CreditLimitNotice from './CreditLimitNotice'
import LiveRegion from './LiveRegion'

const MAX_COVER_LETTER_LENGTH = 5000

function newIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `cover-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

const TONE_OPTIONS = [
  { id: 'professional', label: 'Professional' },
  { id: 'enthusiastic', label: 'Enthusiastic' },
  { id: 'concise', label: 'Concise' },
]

const LENGTH_OPTIONS = [
  { id: 'short', label: 'Short' },
  { id: 'medium', label: 'Medium' },
  { id: 'detailed', label: 'Detailed' },
]

export default function CoverLetterComposer({
  value = '',
  onChange,
  maxLength = MAX_COVER_LETTER_LENGTH,
  label = 'Cover Letter (Optional)',
  placeholder = "Share a brief note about why you're excited for this role and how your background fits...",
  rows = 6,
  disabled = false,
  jobId = null,
  jobTitle = '',
  companyName = '',
  jobDescription: controlledJobDescription,
  onJobDescriptionChange,
  showJobDescriptionInput = false,
  creditCost = 2,
  canGenerate = true,
  generateDisabledReason = '',
  helperText = '',
  onGeneratingChange,
}) {
  const textareaId = useId()
  const jobDescId = useId()
  const [tone, setTone] = useState('professional')
  const [length, setLength] = useState('medium')
  const [localJobDescription, setLocalJobDescription] = useState('')
  const [generating, setGenerating] = useState(false)
  const [error, setError] = useState('')
  const [creditError, setCreditError] = useState(null)
  const [draftStatusMessage, setDraftStatusMessage] = useState('')
  const {
    copied,
    failed: copyFailed,
    liveMessage: copyLiveMessage,
    copy: copyCoverLetter,
    reset: resetCopyStatus,
  } = useCopyStatus({
    copiedMessage: 'Cover letter copied to clipboard.',
    failedMessage: 'Could not copy cover letter to clipboard.',
  })

  const safeValue = typeof value === 'string' ? value : ''
  const hasDraft = Boolean(safeValue.trim())
  const jobDescription =
    controlledJobDescription !== undefined ? controlledJobDescription : localJobDescription

  useEffect(() => {
    setError('')
    setCreditError(null)
    setDraftStatusMessage('')
    resetCopyStatus()
  }, [jobId, resetCopyStatus])

  const handleJobDescriptionChange = (nextVal) => {
    if (onJobDescriptionChange) {
      onJobDescriptionChange(nextVal)
    } else {
      setLocalJobDescription(nextVal)
    }
  }

  const handleGenerate = async () => {
    if (generating || disabled) return
    if (!canGenerate) {
      setError(generateDisabledReason || 'Upload and parse your resume first to draft with AI.')
      return
    }
    const trimmedTitle = String(jobTitle || '').trim()
    const trimmedCompany = String(companyName || '').trim()
    if (jobId == null && (!trimmedTitle || !trimmedCompany)) {
      setError('Enter both a job title and a company name first to draft a tailored cover letter.')
      return
    }

    setGenerating(true)
    onGeneratingChange?.(true)
    setError('')
    setCreditError(null)
    resetCopyStatus()
    setDraftStatusMessage('Drafting cover letter with AI…')
    try {
      const idempotencyKey = newIdempotencyKey()
      const payload =
        jobId != null
          ? { job_id: jobId, tone, length, idempotency_key: idempotencyKey }
          : {
              job_title: trimmedTitle,
              company_name: trimmedCompany,
              job_description: String(jobDescription || '').trim() || null,
              tone,
              length,
              idempotency_key: idempotencyKey,
            }
      const res = await api.post('/api/student/cover-letter/generate', payload)
      const generated = typeof res?.data?.cover_letter === 'string' ? res.data.cover_letter : ''
      if (!generated.trim()) {
        setDraftStatusMessage('')
        setError('Could not generate a cover letter draft. Please try again or edit manually.')
        return
      }
      onChange?.(generated.slice(0, maxLength))
      setDraftStatusMessage('Cover letter draft ready.')
      invalidate(CACHE_KEYS.credits)
    } catch (err) {
      setDraftStatusMessage('')
      const fallback = 'Could not generate a cover letter right now. Your existing text was kept intact.'
      const parsedCreditError = parseCreditError(err, fallback)
      if (parsedCreditError) {
        setCreditError(parsedCreditError)
        setError(parsedCreditError.message || fallback)
      } else {
        setCreditError(null)
        setError(getApiError(err, fallback))
      }
    } finally {
      setGenerating(false)
      onGeneratingChange?.(false)
    }
  }

  const handleCopy = async () => {
    if (!hasDraft) return
    setDraftStatusMessage('')
    await copyCoverLetter(safeValue)
  }

  const controlsDisabled = disabled || generating
  const controlsAction = useBusyAction(generating, { disabled })
  const copyAction = useBusyAction(generating, { disabled: !hasDraft })
  const liveMessage = copyLiveMessage || draftStatusMessage
  const actionLabel = generating
    ? 'Drafting…'
    : `${hasDraft ? 'Regenerate' : 'Draft with AI'} (${creditCost} credits)`

  return (
    <div className="space-y-2.5">
      <LiveRegion message={liveMessage} />
      {/* Header row: Label + live character counter */}
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={textareaId} className="text-sm font-medium text-ink">
          {label}
        </label>
        <span
          className="text-xs font-medium tabular-nums text-ink-muted"
          data-testid="cover-letter-char-count"
        >
          {safeValue.length.toLocaleString()} / {maxLength.toLocaleString()}
        </span>
      </div>

      {/* Optional Job Description input for external roles */}
      {showJobDescriptionInput && (
        <div className="flex flex-col gap-1">
          <label htmlFor={jobDescId} className="text-caption font-medium text-ink-muted">
            Job Description (Optional — used for AI tailoring)
          </label>
          <textarea
            id={jobDescId}
            rows={2}
            maxLength={5000}
            value={jobDescription}
            onChange={(e) => {
              if (!controlsDisabled) handleJobDescriptionChange(e.target.value)
            }}
            readOnly={controlsDisabled}
            aria-readonly={controlsDisabled ? 'true' : undefined}
            placeholder="Paste key responsibilities or requirements to tailor your AI draft..."
            className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-caption text-ink placeholder:text-ink-subtle focus:outline-none focus:ring-2 focus:ring-primary-500/40 read-only:cursor-not-allowed read-only:opacity-60"
          />
        </div>
      )}

      {/* Compact AI Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-card border border-hairline bg-surface-sunken p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {/* Tone segmented control */}
          <div
            role="group"
            aria-label="Tone"
            className="inline-flex items-center rounded-card border border-hairline bg-surface-raised p-0.5"
          >
            {TONE_OPTIONS.map((opt) => {
              const active = tone === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  {...controlsAction.getButtonProps({ onClick: () => setTone(opt.id) })}
                  className={`rounded-card px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-60 ${
                    active
                      ? 'bg-primary-600 text-white'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>

          {/* Length segmented control */}
          <div
            role="group"
            aria-label="Length"
            className="inline-flex items-center rounded-card border border-hairline bg-surface-raised p-0.5"
          >
            {LENGTH_OPTIONS.map((opt) => {
              const active = length === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  {...controlsAction.getButtonProps({ onClick: () => setLength(opt.id) })}
                  className={`rounded-card px-2.5 py-1 text-xs transition-colors cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-60 ${
                    active
                      ? 'bg-surface-sunken font-semibold text-ink'
                      : 'font-medium text-ink-muted hover:text-ink'
                  }`}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            {...controlsAction.getButtonProps({ onClick: handleGenerate })}
            className="inline-flex items-center gap-1.5 rounded-card bg-primary-600 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-primary-700 cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
          >
            {generating ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            ) : (
              <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span>{actionLabel}</span>
          </button>

          <button
            type="button"
            {...copyAction.getButtonProps({ onClick: handleCopy })}
            className="inline-flex items-center gap-1.5 rounded-card border border-hairline bg-surface-raised px-3 py-1.5 text-xs font-medium text-ink transition-colors hov-surface cursor-pointer aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 shrink-0 text-success-ink" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
            )}
            <span>{copyFailed ? 'Copy failed' : copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      </div>

      {/* Inline error notice (preserves existing draft text) */}
      {creditError ? (
        <CreditLimitNotice error={creditError} />
      ) : error ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-card border border-error/25 bg-error/10 px-3 py-2 text-caption text-error-ink"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : null}

      {/* Multi-line editable cover letter textarea */}
      <textarea
        id={textareaId}
        rows={rows}
        maxLength={maxLength}
        value={safeValue}
        onChange={(e) => {
          if (!controlsDisabled) onChange?.(e.target.value)
        }}
        readOnly={controlsDisabled}
        aria-readonly={controlsDisabled ? 'true' : undefined}
        placeholder={placeholder}
        className="app-textarea w-full resize-none leading-relaxed read-only:cursor-not-allowed read-only:opacity-60"
      />

      {helperText && <p className="text-caption text-ink-muted">{helperText}</p>}
    </div>
  )
}
