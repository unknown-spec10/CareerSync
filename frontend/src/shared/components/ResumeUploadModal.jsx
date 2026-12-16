import { useState, useEffect, useRef, useCallback } from 'react'
import { CheckCircle, Upload } from 'lucide-react'
import Modal from './Modal'
import FormField from './FormField'
import StatusBanner from './StatusBanner'
import Spinner from './Spinner'
import { useResumeUpload } from '../../features/profile/hooks/useResumeUpload'
import { focusFirstInvalidField } from '../utils/formA11y'

export default function ResumeUploadModal({
  isOpen,
  onClose,
  refreshResume,
  refreshRecommendations,
  currentParseUpdatedAt = null,
  fileInputId = 'resume-file',
  includeJeeRank = false,
  noValidate = false,
}) {
  const [selectedResume, setSelectedResume] = useState(null)
  const [error, setError] = useState(null)
  const resumeFileRef = useRef(null)

  const resumeUpload = useResumeUpload({
    refreshResume,
    refreshRecommendations,
    currentParseUpdatedAt,
  })
  const { statusMessage, statusType } = resumeUpload.data
  const uploadBusy = resumeUpload.uploading || resumeUpload.parsing

  const resumeUploadRef = useRef(resumeUpload)
  resumeUploadRef.current = resumeUpload

  const resetState = useCallback(() => {
    setSelectedResume(null)
    setError(null)
    resumeUploadRef.current.reset()
  }, [])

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
    const fields = {}
    const location = form.querySelector('input[name="location"]')?.value
    if (location) fields.location = location
    if (includeJeeRank) {
      const jeeRank = form.querySelector('input[name="jee_rank"]')?.value
      if (jeeRank) fields.jee_rank = jeeRank
    }

    // The hook closes the modal through `onParsed` only after the parse has
    // settled; closing on the parse POST would claim success for a queued job.
    await resumeUpload.upload(selectedResume, {
      fields,
      onParsed: handleClose,
    })
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      size="md"
      title="Upload Resume"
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
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `${fileInputId}-error` : undefined}
            className={`w-full bg-surface-sunken border border-dashed rounded-panel p-6 text-center focus:ring-2 cursor-pointer text-caption font-medium text-ink-muted transition-colors ${
              error
                ? 'border-error focus:ring-error/20 focus:border-error'
                : 'border-hairline focus:ring-primary-500/20 focus:border-primary-500'
            }`}
            onChange={(e) => {
              const file = e.target.files?.[0] ?? null
              setSelectedResume(file)
              if (file && error) setError(null)
            }}
          />
        </div>
        {selectedResume && (
          <div className="text-caption text-success-ink font-semibold flex items-center gap-1.5 bg-success/10 p-2.5 border border-success/20 rounded-card">
            <CheckCircle className="w-4 h-4 text-success-ink" aria-hidden="true" />
            <span>Selected: {selectedResume.name}</span>
          </div>
        )}
        {includeJeeRank ? (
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
        ) : (
          <FormField
            label="Preferred Location"
            name="location"
            placeholder="Preferred Location"
            className="app-input"
          />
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
          <span>{uploadBusy ? 'Processing…' : 'Upload & Process'}</span>
        </button>
      </form>
    </Modal>
  )
}
