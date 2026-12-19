import { useEffect, useId, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Loader2,
  Send,
  Sparkles,
  Upload,
} from 'lucide-react'
import api from '../../../shared/api/api'
import { loadStudentProfile } from '../../../shared/api/queries'
import { CACHE_KEYS, fetchCachedQuery, invalidate } from '../../../shared/hooks/useCachedQuery'
import CoverLetterComposer from '../../../shared/components/CoverLetterComposer'
import LiveRegion from '../../../shared/components/LiveRegion'
import Modal from '../../../shared/components/Modal'
import StatusBadge from '../../../shared/components/StatusBadge'
import { useBusyAction } from '../../../shared/hooks/useBusyAction'
import { getApiError } from '../../../shared/utils/apiError'

const MAX_DISPLAY_SKILLS = 6

function extractSkillNames(skills) {
  if (!Array.isArray(skills)) return []
  const names = []
  const seen = new Set()
  for (const entry of skills) {
    const raw =
      typeof entry === 'string'
        ? entry
        : entry?.name || entry?.canonical_name || entry?.skill || ''
    const cleaned = String(raw).trim()
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    names.push(cleaned)
    if (names.length >= MAX_DISPLAY_SKILLS) break
  }
  return names
}

function formatWorkType(workType) {
  if (!workType) return ''
  return String(workType)
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
}

export default function ApplyReviewModal({
  isOpen,
  job,
  initialProfile = null,
  resumes = [],
  selectedUploadId = '',
  onUploadIdChange,
  onResumeGenerated,
  isSubmitting = false,
  submitError = '',
  onClose,
  onSubmit,
}) {
  const profileSkillsHeadingId = useId()
  const [coverLetter, setCoverLetter] = useState('')
  const [profile, setProfile] = useState(initialProfile)
  const [profileLoading, setProfileLoading] = useState(false)
  const [profileError, setProfileError] = useState('')
  const [reloadCount, setReloadCount] = useState(0)
  const [generatingPdf, setGeneratingPdf] = useState(false)
  const [generateError, setGenerateError] = useState('')
  const [generatedResume, setGeneratedResume] = useState(null)
  const [generatingCover, setGeneratingCover] = useState(false)
  const [closeBlockedMessage, setCloseBlockedMessage] = useState('')

  const jobId = job?.id ?? null

  useEffect(() => {
    if (!isOpen) return
    setCoverLetter('')
    setGenerateError('')
    setGeneratedResume(null)
    setCloseBlockedMessage('')
  }, [isOpen, jobId])

  useEffect(() => {
    if (!isSubmitting && !generatingCover) {
      setCloseBlockedMessage('')
    }
  }, [isSubmitting, generatingCover])

  useEffect(() => {
    if (!isOpen) return
    if (initialProfile && reloadCount === 0) {
      setProfile(initialProfile)
      setProfileError('')
      setProfileLoading(false)
      return
    }

    let cancelled = false
    setProfileLoading(true)
    setProfileError('')

    fetchCachedQuery(CACHE_KEYS.studentProfile, loadStudentProfile, {
      force: reloadCount > 0,
    })
      .then((data) => {
        if (cancelled) return
        setProfile(data ?? null)
        setProfileLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        if (err?.response?.status === 404) {
          setProfile({ applicant_id: null, resume_filename: null, skills: [] })
          setProfileLoading(false)
          return
        }
        setProfileError(getApiError(err, 'Could not load your resume profile.'))
        setProfileLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [isOpen, initialProfile, reloadCount])

  const modalBusy = isSubmitting || generatingCover
  const cancelAction = useBusyAction(modalBusy)
  const submitAction = useBusyAction(isSubmitting, { disabled: generatingCover })
  const pdfAction = useBusyAction(generatingPdf, { disabled: isSubmitting })

  if (!isOpen || !job) return null

  const locationText = job.location_city
    ? `${job.location_city}${job.location_state ? `, ${job.location_state}` : ''}`
    : job.work_type === 'remote'
      ? 'Remote'
      : ''
  const roleSubtitle = [job.company, locationText, formatWorkType(job.work_type)]
    .filter(Boolean)
    .join(' · ')

  const selectedResume =
    resumes.find((resume) => String(resume.id) === String(selectedUploadId)) ||
    resumes[0] ||
    generatedResume ||
    null
  const selectedResumeLabel =
    typeof selectedResume?.label === 'string' ? selectedResume.label.trim() : ''
  const resumeFilename =
    (typeof selectedResume?.file_name === 'string' ? selectedResume.file_name.trim() : '') ||
    (typeof profile?.resume_filename === 'string' ? profile.resume_filename.trim() : '')
  const resumeHeading = selectedResumeLabel || resumeFilename
  const showFilenameSubline = Boolean(
    selectedResumeLabel && resumeFilename && selectedResumeLabel !== resumeFilename
  )
  const isPrimaryResume = Boolean(selectedResume?.is_primary)
  const missingApplicantProfile = profile?.applicant_id === null
  const profileReady =
    Boolean(profile) && !profileLoading && !profileError && !missingApplicantProfile
  const personalInfo = profile?.personal_info || {}
  const contactSummary = [
    personalInfo.name || profile?.display_name || '',
    personalInfo.email || '',
  ]
    .filter(Boolean)
    .join(' · ')
  const parsedSkills = extractSkillNames(profile?.skills)
  const hasStructuredProfile =
    profileReady &&
    (parsedSkills.length > 0 ||
      (Array.isArray(profile?.experience) && profile.experience.length > 0) ||
      (Array.isArray(profile?.education) && profile.education.length > 0) ||
      Boolean(contactSummary))

  const handleGenerateFromProfile = async () => {
    if (generatingPdf || isSubmitting) return
    setGeneratingPdf(true)
    setGenerateError('')
    try {
      const label = job?.title ? `${job.title} Resume`.slice(0, 120) : 'CareerSync Profile Resume'
      const response = await api.post('/api/student/resumes/generate', {
        template: 'classic',
        label,
        set_as_primary: true,
      })
      const created = response?.data
      if (created) {
        setGeneratedResume(created)
        setProfile((prev) =>
          prev
            ? {
                ...prev,
                resume_filename: created.file_name,
                primary_resume_id: created.id,
              }
            : prev
        )
        onUploadIdChange?.(String(created.id))
        onResumeGenerated?.(created)
        invalidate(CACHE_KEYS.studentResumes)
      }
    } catch (err) {
      setGenerateError(getApiError(err, 'Could not generate a PDF resume from your profile.'))
    } finally {
      setGeneratingPdf(false)
    }
  }

  const handleSubmit = () => {
    if (isSubmitting || generatingCover || !profileReady) return
    const trimmed = coverLetter.trim()
    onSubmit(trimmed || null)
  }

  const handleRequestClose = () => {
    if (isSubmitting) {
      setCloseBlockedMessage('Submission in progress. Closing is paused until it finishes.')
      return
    }
    if (generatingCover) {
      setCloseBlockedMessage('Cover letter draft in progress. Closing is paused until it finishes.')
      return
    }
    onClose()
  }

  const modalLiveMessage =
    closeBlockedMessage ||
    (isSubmitting
      ? 'Submitting your application…'
      : generatingPdf
        ? 'Generating PDF resume from your profile…'
        : '')

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleRequestClose}
      title="Review your application"
      error={submitError}
      size="md"
      className="!max-w-[660px]"
      showCloseButton
      closeOnOverlayClick={!modalBusy}
      closeOnEscape={!modalBusy}
      footer={
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            {...cancelAction.getButtonProps({ onClick: handleRequestClose, onBlocked: handleRequestClose })}
            className="app-btn-secondary aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!profileReady}
            {...submitAction.getButtonProps({ onClick: handleSubmit })}
            className="app-btn-primary inline-flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          >
            <span>{isSubmitting ? 'Submitting…' : 'Submit Application'}</span>
            {isSubmitting ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
            ) : (
              <Send className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
          </button>
        </div>
      }
    >
      <LiveRegion message={modalLiveMessage} announceOnMount={isSubmitting} />
      <div className="space-y-5">
        {/* Role Summary Strip */}
        <div className="rounded-card border border-hairline bg-surface-sunken px-4 py-3">
          <p className="text-base font-semibold text-ink">{job.title}</p>
          {roleSubtitle && (
            <p className="mt-0.5 text-caption text-ink-muted">{roleSubtitle}</p>
          )}
        </div>

        {/* Active Resume Section */}
        <div>
          <p className="app-label mb-2">Active Resume</p>
          {resumes.length > 1 && (
            <div className="mb-3">
              <label htmlFor="apply-resume-select" className="app-label mb-1.5 block">
                Resume to attach
              </label>
              <select
                id="apply-resume-select"
                value={selectedUploadId}
                onChange={(event) => onUploadIdChange?.(event.target.value)}
                disabled={isSubmitting}
                className="app-input w-full text-caption"
              >
                {resumes.map((resume) => (
                  <option key={resume.id} value={String(resume.id)}>
                    {resume.label || resume.file_name}
                    {resume.is_primary ? ' (Primary)' : ''} — {resume.file_name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {profileLoading ? (
            <div className="animate-pulse rounded-card border border-hairline bg-surface-raised p-4">
              <div className="flex items-start gap-3">
                <div className="h-10 w-10 shrink-0 rounded-card bg-surface-sunken" />
                <div className="flex-1 space-y-2">
                  <div className="h-4 w-48 rounded-card bg-surface-sunken" />
                  <div className="h-3 w-36 rounded-card bg-surface-sunken" />
                </div>
              </div>
            </div>
          ) : profileError ? (
            <div
              role="alert"
              className="flex items-start justify-between gap-3 rounded-card border border-error/25 bg-error/10 p-4 text-caption text-error-ink"
            >
              <div className="flex items-start gap-2.5">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{profileError}</span>
              </div>
              <button
                type="button"
                onClick={() => setReloadCount((c) => c + 1)}
                className="app-btn-secondary app-btn-sm shrink-0"
              >
                Retry
              </button>
            </div>
          ) : resumeHeading ? (
            <div
              data-testid="attached-resume-card"
              className="flex items-start justify-between gap-4 rounded-card border border-hairline bg-surface-raised p-4"
            >
              <div className="flex min-w-0 items-start gap-3.5">
                <div className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-card bg-success/10 text-success-ink">
                  <FileText className="h-5 w-5" aria-hidden="true" />
                  <CheckCircle2
                    className="absolute -bottom-1 -right-1 h-4 w-4 rounded-full bg-surface-raised text-success-ink"
                    aria-hidden="true"
                  />
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <p
                      className="truncate text-sm font-semibold text-ink"
                      title={resumeHeading}
                    >
                      {resumeHeading}
                    </p>
                    {isPrimaryResume && (
                      <StatusBadge size="md" tone="info" label="Primary" />
                    )}
                  </div>
                  {showFilenameSubline && (
                    <p
                      className="mt-0.5 truncate text-caption text-ink-muted"
                      title={resumeFilename}
                    >
                      {resumeFilename}
                    </p>
                  )}
                  {contactSummary && (
                    <p className="mt-0.5 text-caption text-ink-muted">{contactSummary}</p>
                  )}
                </div>
              </div>
              <Link
                to="/student/profile"
                onClick={onClose}
                className="shrink-0 whitespace-nowrap text-xs font-semibold text-primary-600 transition-colors hover:text-primary-700 hover:underline dark:text-primary-400"
              >
                Update Resume
              </Link>
            </div>
          ) : (
            <div className="space-y-2.5 rounded-card border border-warning/25 bg-warning/10 p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="flex min-w-0 items-start gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-card bg-warning/15 text-warning-ink">
                    <Upload className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-ink">No resume uploaded yet</p>
                    <p className="mt-0.5 text-caption text-ink-muted">
                      {missingApplicantProfile
                        ? 'Upload your resume in your profile before submitting an application.'
                        : hasStructuredProfile
                          ? 'Generate an ATS-ready PDF directly from your profile or upload an external file.'
                          : 'Upload a resume on your profile so employers can review your latest qualifications.'}
                    </p>
                    {contactSummary && (
                      <p className="mt-1 text-caption text-ink-muted">{contactSummary}</p>
                    )}
                    {parsedSkills.length > 0 && (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {parsedSkills.map((skill) => (
                          <span
                            key={skill}
                            className="rounded-pill border border-hairline bg-surface-raised px-2.5 py-0.5 text-xs font-medium text-ink"
                          >
                            {skill}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
                <Link
                  to="/student/profile"
                  onClick={onClose}
                  className="shrink-0 whitespace-nowrap text-xs font-semibold text-primary-600 transition-colors hover:text-primary-700 hover:underline dark:text-primary-400"
                >
                  Upload Resume
                </Link>
              </div>
              {hasStructuredProfile && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    {...pdfAction.getButtonProps({ onClick: handleGenerateFromProfile })}
                    className="app-btn-primary app-btn-sm inline-flex items-center gap-1.5 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                  >
                    {generatingPdf ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{generatingPdf ? 'Generating PDF…' : 'Generate PDF from Profile'}</span>
                  </button>
                </div>
              )}
              {generateError && (
                <p role="alert" className="text-caption text-error-ink">
                  {generateError}
                </p>
              )}
            </div>
          )}
        </div>

        {/* Master Profile Skills Section */}
        {!profileLoading && !profileError && parsedSkills.length > 0 && (
          <section
            aria-labelledby={profileSkillsHeadingId}
            className="rounded-card border border-hairline bg-surface-sunken px-4 py-3"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p id={profileSkillsHeadingId} className="app-label">
                Profile skills
              </p>
              <span className="text-xs text-ink-muted">
                From your CareerSync profile
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {parsedSkills.map((skill) => (
                <span
                  key={skill}
                  className="rounded-pill border border-hairline bg-surface-raised px-2.5 py-0.5 text-xs font-medium text-ink"
                >
                  {skill}
                </span>
              ))}
            </div>
          </section>
        )}

        {/* Cover Letter Section */}
        <CoverLetterComposer
          jobId={job.id}
          value={coverLetter}
          onChange={setCoverLetter}
          disabled={isSubmitting || generatingCover}
          onGeneratingChange={setGeneratingCover}
          canGenerate={profileReady}
          generateDisabledReason={
            missingApplicantProfile
              ? 'Upload your resume in your profile first to draft a cover letter with AI.'
              : ''
          }
          rows={6}
          helperText="You can withdraw this application later in My Applications and re-apply while the role is open."
        />
      </div>
    </Modal>
  )
}
