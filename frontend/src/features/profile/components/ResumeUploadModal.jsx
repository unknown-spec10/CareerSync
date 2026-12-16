import { useEffect, useState } from 'react'
import { CheckCircle, ShieldCheck, Upload } from 'lucide-react'
import FormField from '../../../shared/components/FormField'
import Modal from '../../../shared/components/Modal'
import Spinner from '../../../shared/components/Spinner'

const stemFilename = (filename) => {
  if (!filename) return ''
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  return stem.replace(/[_-]+/g, ' ').trim().slice(0, 120)
}

/**
 * Shared modal for uploading a resume into the student's multi-resume library.
 *
 * Used by both StudentProfile (`+ Add Resume`) and StudentDashboard (`Upload Resume`).
 * When the student already has a master profile (`hasProfile`), the "Also update my
 * master profile from this resume" checkbox is shown and unchecked by default so
 * manual edits are never overwritten unless the student explicitly opts in.
 */
export default function ResumeUploadModal({
  isOpen,
  onClose,
  hasProfile = false,
  uploading = false,
  parsing = false,
  statusMessage = '',
  statusType = 'info',
  onSubmit,
  showLocationField = false,
  title = 'Add Resume to Library',
}) {
  const [selectedFile, setSelectedFile] = useState(null)
  const [label, setLabel] = useState('')
  const [labelTouched, setLabelTouched] = useState(false)
  const [location, setLocation] = useState('')
  const [syncProfile, setSyncProfile] = useState(false)
  const [validationError, setValidationError] = useState('')

  const busy = uploading || parsing

  useEffect(() => {
    if (!isOpen) {
      setSelectedFile(null)
      setLabel('')
      setLabelTouched(false)
      setLocation('')
      setSyncProfile(false)
      setValidationError('')
    }
  }, [isOpen])

  const handleFileChange = (event) => {
    const file = event.target.files?.[0] || null
    setSelectedFile(file)
    setValidationError('')
    if (file && !labelTouched) {
      setLabel(stemFilename(file.name))
    }
  }

  const handleSubmit = async (event) => {
    event.preventDefault()
    setValidationError('')

    if (!selectedFile) {
      setValidationError('Please select a resume file')
      return
    }

    await onSubmit?.({
      file: selectedFile,
      label: label.trim(),
      location: location.trim(),
      syncProfile: hasProfile ? syncProfile : true,
    })
  }

  const submitLabel = (() => {
    if (busy) return parsing ? 'Parsing…' : 'Uploading…'
    if (!hasProfile) return 'Upload & Process'
    return syncProfile ? 'Upload & Update Profile' : 'Add to Library'
  })()

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="md" title={title}>
      <form onSubmit={handleSubmit} className="space-y-4">
        {validationError && (
          <div
            role="alert"
            className="bg-error/10 text-error-ink p-3 rounded-card text-caption font-semibold border border-error/20"
          >
            {validationError}
          </div>
        )}

        {statusMessage && (
          <div
            role={statusType === 'error' ? 'alert' : 'status'}
            className={`rounded-card border p-3 text-caption font-semibold ${
              statusType === 'success'
                ? 'border-success/25 bg-success/10 text-success-ink'
                : statusType === 'error'
                  ? 'bg-error/10 text-error-ink border-error/25'
                  : 'border-primary-500/25 bg-primary-500/10 text-primary-700 dark:text-primary-300'
            }`}
          >
            {statusMessage}
          </div>
        )}

        <div>
          <label htmlFor="resume-file" className="app-label mb-2 block">
            Resume File (PDF/DOCX/TXT)
          </label>
          <input
            id="resume-file"
            type="file"
            name="resume"
            required
            accept=".pdf,.docx,.txt"
            disabled={busy}
            className="w-full bg-surface-sunken border border-hairline border-dashed rounded-panel p-6 text-center focus:ring-2 focus:ring-primary-500/20 focus:border-primary-500 cursor-pointer text-caption font-medium text-ink-muted transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
            onChange={handleFileChange}
          />
        </div>

        {selectedFile && (
          <div className="text-caption text-success-ink font-semibold flex items-center gap-1.5 bg-success/10 p-2.5 border border-success/20 rounded-card">
            <CheckCircle className="w-4 h-4 text-success-ink shrink-0" aria-hidden="true" />
            <span className="truncate">Selected: {selectedFile.name}</span>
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
          disabled={busy}
          className="app-input"
        />

        {showLocationField && (
          <FormField
            label="Preferred Location"
            name="location"
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            placeholder="Preferred Location"
            disabled={busy}
            className="app-input"
          />
        )}

        {hasProfile && (
          <div className="rounded-card border border-success/25 bg-success/10 p-3.5">
            <label className="flex items-start gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                name="sync_profile"
                checked={syncProfile}
                onChange={(e) => setSyncProfile(e.target.checked)}
                disabled={busy}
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
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? (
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
