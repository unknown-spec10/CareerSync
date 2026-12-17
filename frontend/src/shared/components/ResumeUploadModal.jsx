import { useState, useEffect, useRef, useCallback } from 'react'
import { CheckCircle, ShieldCheck, Upload } from 'lucide-react'
import Modal from './Modal'
import FormField from './FormField'
import StatusBanner from './StatusBanner'
import Spinner from './Spinner'
import { useResumeUpload } from '../hooks/useResumeUpload'
import { focusFirstInvalidField } from '../utils/formA11y'

const stemFilename = (filename) => {
  if (!filename) return ''
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  return stem.replace(/[_-]+/g, ' ').trim().slice(0, 120)
}

export default function ResumeUploadModal({
  isOpen,
  onClose,
  hasProfile = false,
  refreshResume,
  refreshRecommendations,
  currentParseUpdatedAt = null,
  fileInputId = 'resume-file',
  includeJeeRank = false,
  showLocationField = true,
  noValidate = false,
  title = 'Upload Resume',
  onSubmit,
  uploading = false,
  parsing = false,
  statusMessage: controlledStatusMessage = '',
  statusType: controlledStatusType = 'info',
}) {
  const [selectedResume, setSelectedResume] = useState(null)
  const [error, setError] = useState(null)
  const [label, setLabel] = useState('')
  const [labelTouched, setLabelTouched] = useState(false)
  const [syncProfile, setSyncProfile] = useState(false)
  const resumeFileRef = useRef(null)

  const isControlled = typeof onSubmit === 'function'

  const resumeUpload = useResumeUpload({
    refreshResume,
    refreshRecommendations,
    currentParseUpdatedAt,
  })
  const activeUploading = isControlled ? uploading : resumeUpload.uploading
  const activeParsing = isControlled ? parsing : resumeUpload.parsing
  const statusMessage = isControlled ? controlledStatusMessage : resumeUpload.data.statusMessage
  const statusType = isControlled ? controlledStatusType : resumeUpload.data.statusType
  const uploadBusy = activeUploading || activeParsing

  const resumeUploadRef = useRef(resumeUpload)
  resumeUploadRef.current = resumeUpload

  const resetState = useCallback(() => {
    setSelectedResume(null)
    setError(null)
    setLabel('')
    setLabelTouched(false)
    setSyncProfile(false)
    if (!isControlled) {
      resumeUploadRef.current.reset()
    }
  }, [isControlled])

  // A fresh open or close is a fresh attempt: the hook's last message and the
  // previously picked File must not be re-offered (or re-uploaded) next time.
  const prevIsOpenRef = useRef(isOpen)
  useEffect(() => {
    if (prevIsOpenRef.current !== isOpen) {
      prevIsOpenRef.current = isOpen
      resetState()
    }
  }, [isOpen, resetState])

  const handleClose = useCallback(() => {
    resetState()
    onClose?.()
  }, [resetState, onClose])

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError(null)

    if (!selectedResume) {
      const errorMessage = 'Please select a resume file'
      setError(errorMessage)
      focusFirstInvalidField({ resume: resumeFileRef }, { resume: errorMessage })
      return
    }

    // Read the optional fields before the first await: React clears
    // `currentTarget` once the submit handler yields.
    const form = e.currentTarget
    const trimmedLabel = label.trim()
    const rawLocation = form.querySelector('input[name="location"]')?.value ?? ''

    if (isControlled) {
      await onSubmit({
        file: selectedResume,
        label: trimmedLabel,
        location: rawLocation.trim(),
        syncProfile: hasProfile ? syncProfile : true,
      })
      return
    }

    const fields = {}
    if (trimmedLabel) fields.label = trimmedLabel
    if (rawLocation) fields.location = rawLocation
    if (includeJeeRank) {
      const jeeRank = form.querySelector('input[name="jee_rank"]')?.value
      if (jeeRank) fields.jee_rank = jeeRank
    }
    if (hasProfile) {
      fields.sync_profile = syncProfile ? 'true' : 'false'
    }

    // The hook closes the modal through `onParsed` only after the parse has
    // settled; closing on the parse POST would claim success for a queued job.
    await resumeUpload.upload(selectedResume, {
      fields,
      onParsed: handleClose,
    })
  }

  const submitLabel = uploadBusy
    ? activeParsing
      ? 'Parsing.'
      : 'Uploading.'
    : !hasProfile
      ? 'Upload & Process'
      : syncProfile
        ? 'Upload & Update Profile'
        : 'Add to Library'

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      size="md"
      title={title}
    >
      <form onSubmit={handleSubmit} noValidate={noValidate} className="space-y-4">
        {error && (
          <div
            id={`${fileInputId}-error`}
            role="alert"
            className="bg-error/10 text-error-ink p-3 rounded-card text-caption font-semibold border border-error/20"
          >
            {error}
          </div>
        )}
        {statusMessage && (
          <StatusBanner tone={statusType} message={statusMessage} className="p-3 font-semibold" />
        )}
        <div>
          <label htmlFor={fileInputId} className="app-label mb-2 block">
            Resume File (PDF/DOCX/TXT)
          </label>
          <input
            ref={resumeFileRef}
            id={fileInputId}
            type="file"
            name="resume"
            required
            accept=".pdf,.docx,.txt"
            disabled={uploadBusy}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `${fileInputId}-error` : undefined}
            className={`w-full bg-surface-sunken border border-dashed rounded-panel p-6 text-center focus:ring-2 cursor-pointer text-caption font-medium text-ink-muted transition-colors disabled:opacity-60 disabled:cursor-not-allowed ${
              error
                ? 'border-error focus:ring-error/20 focus:border-error'
                : 'border-hairline focus:ring-primary-500/20 focus:border-primary-500'
            }`}
            onChange={(e) => {
              const file = e.target.files?.[0] ?? null
              setSelectedResume(file)
              if (file && error) setError(null)
              if (file && !labelTouched) setLabel(stemFilename(file.name))
            }}
          />
        </div>
        {selectedResume && (
          <div className="text-caption text-success-ink font-semibold flex items-center gap-1.5 bg-success/10 p-2.5 border border-success/20 rounded-card">
            <CheckCircle className="w-4 h-4 text-success-ink shrink-0" aria-hidden="true" />
            <span className="truncate">Selected: {selectedResume.name}</span>
          </div>
        )}
        <FormField
          label="Resume Label"
          name="label"
          value={label}
          onChange={(e) => {
            setLabel(e.target.value)
            setLabelTouched(true)
          }}
          maxLength={120}
          placeholder="e.g., Backend Engineer Intern"
          disabled={uploadBusy}
          className="app-input"
        />
        {includeJeeRank && showLocationField ? (
          <div className="grid grid-cols-2 gap-4">
            <FormField
              label="Preferred Location"
              name="location"
              placeholder="Preferred Location"
              className="app-input"
            />
            <FormField
              label="JEE Rank (Optional)"
              name="jee_rank"
              type="number"
              placeholder="JEE Rank (Optional)"
              className="app-input"
            />
          </div>
        ) : includeJeeRank ? (
          <FormField
            label="JEE Rank (Optional)"
            name="jee_rank"
            type="number"
            placeholder="JEE Rank (Optional)"
            className="app-input"
          />
        ) : showLocationField ? (
          <FormField
            label="Preferred Location"
            name="location"
            placeholder="Preferred Location"
            className="app-input"
          />
        ) : null}
        {hasProfile && (
          <div className="rounded-card border border-success/25 bg-success/10 p-3.5">
            <label className="flex items-start gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                name="sync_profile"
                checked={syncProfile}
                onChange={(e) => setSyncProfile(e.target.checked)}
                disabled={uploadBusy}
                className="mt-0.5 h-4 w-4 rounded border-hairline text-primary-600 focus:ring-primary-500"
              />
              <span className="space-y-1">
                <span className="block text-caption font-semibold text-ink">
                  Also update my master profile from this resume
                </span>
                <span className="flex items-center gap-1.5 text-caption text-ink-muted">
                  <ShieldCheck className="w-3.5 h-3.5 text-success-ink shrink-0" aria-hidden="true" />
                  Leave unchecked to add to your library without overwriting manual edits.
                </span>
              </span>
            </label>
          </div>
        )}
        <button
          type="submit"
          className="app-btn-primary w-full"
          disabled={uploadBusy}
          aria-busy={uploadBusy}
        >
          {uploadBusy ? (
            <Spinner className="h-4 w-4" />
          ) : (
            <Upload className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
          <span>{submitLabel}</span>
        </button>
      </form>
    </Modal>
  )
}
