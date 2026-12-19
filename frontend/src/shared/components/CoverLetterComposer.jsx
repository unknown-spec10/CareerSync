import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertCircle, Check, Copy, Info, Loader2, Sparkles } from 'lucide-react'
import api from '../api/api'
import { CACHE_KEYS, invalidate } from '../hooks/useCachedQuery'
import { getApiError } from '../utils/apiError'
import { copyTextToClipboard } from '../utils/clipboard'

export const MAX_COVER_LETTER_LENGTH = 5000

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
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef(null)

  const safeValue = typeof value === 'string' ? value : ''
  const hasDraft = Boolean(safeValue.trim())
  const jobDescription =
    controlledJobDescription !== undefined ? controlledJobDescription : localJobDescription

  useEffect(() => {
    setError('')
    setCopied(false)
  }, [jobId])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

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
        setError('Could not generate a cover letter draft. Please try again or edit manually.')
        return
      }
      onChange?.(generated.slice(0, maxLength))
      invalidate(CACHE_KEYS.credits)
    } catch (err) {
      setError(
        getApiError(
          err,
          'Could not generate a cover letter right now. Your existing text was kept intact.'
        )
      )
    } finally {
      setGenerating(false)
      onGeneratingChange?.(false)
    }
  }

  const handleCopy = async () => {
    if (!hasDraft) return
    const copiedOk = await copyTextToClipboard(safeValue)
    if (!copiedOk) {
      setError('Could not copy to clipboard. You can still select and copy the text manually.')
      return
    }
    setCopied(true)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopied(false), 1500)
  }

  const controlsDisabled = disabled || generating
  const actionLabel = generating
    ? 'Drafting…'
    : `${hasDraft ? 'Regenerate' : 'Draft with AI'} (${creditCost} credits)`

  return (
    <div className="space-y-2.5">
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
            onChange={(e) => handleJobDescriptionChange(e.target.value)}
            disabled={controlsDisabled}
            placeholder="Paste key responsibilities or requirements to tailor your AI draft..."
            className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-caption text-ink placeholder:text-ink-subtle focus:outline-none focus:ring-2 focus:ring-primary-500/40 disabled:cursor-not-allowed disabled:opacity-60"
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
                  disabled={controlsDisabled}
                  onClick={() => setTone(opt.id)}
                  className={`rounded-card px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 ${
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
                  disabled={controlsDisabled}
                  onClick={() => setLength(opt.id)}
                  className={`rounded-card px-2.5 py-1 text-xs transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 ${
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
            onClick={handleGenerate}
            disabled={controlsDisabled || !canGenerate}
            aria-busy={generating}
            className={`inline-flex items-center gap-1.5 rounded-card px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed ${
              !canGenerate
                ? 'border border-hairline bg-surface-raised text-ink-muted opacity-60'
                : 'bg-primary-600 text-white hover:bg-primary-700 disabled:opacity-60'
            }`}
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
            onClick={handleCopy}
            disabled={!hasDraft || generating}
            className="inline-flex items-center gap-1.5 rounded-card border border-hairline bg-surface-raised px-3 py-1.5 text-xs font-medium text-ink transition-colors hov-surface cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
          >
            {copied ? (
              <Check className="h-3.5 w-3.5 shrink-0 text-success-ink" aria-hidden="true" />
            ) : (
              <Copy className="h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden="true" />
            )}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      </div>

      {/* Inline profile-readiness guidance when AI drafting is gated */}
      {!canGenerate && generateDisabledReason && (
        <div
          data-testid="cover-letter-ai-gate-notice"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-card border border-warning/30 bg-warning/10 px-3 py-2 text-caption text-warning-ink"
        >
          <div className="flex items-center gap-2">
            <Info className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{generateDisabledReason}</span>
          </div>
          <Link
            to="/student/profile"
            className="shrink-0 whitespace-nowrap font-semibold text-primary-700 hover:underline dark:text-primary-300"
          >
            Go to Profile
          </Link>
        </div>
      )}

      {/* Inline error notice (preserves existing draft text) */}
      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-card border border-error/25 bg-error/10 px-3 py-2 text-caption text-error-ink"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {/* Multi-line editable cover letter textarea */}
      <textarea
        id={textareaId}
        rows={rows}
        maxLength={maxLength}
        value={safeValue}
        onChange={(e) => onChange?.(e.target.value)}
        disabled={controlsDisabled}
        placeholder={placeholder}
        className="app-textarea w-full resize-none leading-relaxed"
      />

      {helperText && <p className="text-caption text-ink-muted">{helperText}</p>}
    </div>
  )
}
