import { useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Download,
  Eye,
  FileText,
  Info,
  Pencil,
  Plus,
  ShieldCheck,
  Sparkles,
  Star,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import Disclosure, { DisclosurePanel, DisclosureTrigger } from '../../../shared/components/Disclosure'
import FileUploadButton from '../../../shared/components/FileUploadButton'
import Spinner from '../../../shared/components/Spinner'
import StatusBanner from '../../../shared/components/StatusBanner'
import Heading from '../../../shared/components/Heading'
import { resumeDownloadUrl } from '../../../shared/api/endpoints'
import { isStarterTemplateSummary } from '../utils/resumeTemplates'
import ScorecardSection from './ScorecardSection'

const formatUploadDate = (iso) => {
  if (!iso) return ''
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return ''
  return parsed.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

const formatUsageText = (count) => {
  if (!count) return 'Unused'
  return `Used in ${count} ${count === 1 ? 'application' : 'applications'}`
}

/**
 * Resume section: multi-resume document library with master profile protection
 * banner, per-resume preview/download/rename/set-primary/delete actions, and
 * the Master Profile ATS Score Card below.
 */
export default function ResumeSection({
  resumeData,
  hasParsedResume,
  hasResumeFile = Boolean(resumeData?.resume_filename),
  loadingResumeData,
  uploading,
  parsing,
  parseStatus = null,
  statusMessage,
  statusType,
  hasActiveUploadStatus = false,
  onUpload,
  onOpenUploadModal,
  onOpenBuilderModal,
  onStartManualBuild,
  onImportLinkedIn,
  importingLinkedIn = false,
  editing = false,
  summaryDraft = '',
  onSummaryChange,
  onEditSuggestion,
  resumeLibrary = null,
  onRenameResume,
  onSetPrimaryResume,
  onDeleteResume,
  scorecard,
  selectedJobId,
  onSelectJob,
  recommendations,
  onScorecardRetry,
  preview,
  showBackToDashboard = false,
  scorecardHeadingRef,
}) {
  const [renamingId, setRenamingId] = useState(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deleteTarget, setDeleteTarget] = useState(null)
  const summaryTextareaRef = useRef(null)

  const isStarterSummary = editing && isStarterTemplateSummary(summaryDraft)
  const showSummarySection = !loadingResumeData && (editing || Boolean(resumeData?.summary))

  const handleClearSummary = () => {
    onSummaryChange?.('')
    summaryTextareaRef.current?.focus()
  }

  const isServerProcessing = parseStatus === 'processing'
  const isServerFailed = parseStatus === 'failed'
  const uploadBusy = uploading || parsing || isServerProcessing

  const maxResumes = resumeLibrary?.maxResumes ?? 10
  const mutatingId = resumeLibrary?.mutatingId ?? null

  // Build the displayed list: prefer live library rows from GET /api/student/resumes,
  // and gracefully synthesize a single primary entry if only resumeData.resume_filename
  // is available (e.g. before the library read finishes or in isolated tests).
  const libraryItems = useMemo(() => {
    const rows = resumeLibrary?.resumes
    if (Array.isArray(rows) && rows.length > 0) return rows
    if (hasResumeFile && resumeData?.resume_filename) {
      return [
        {
          id: resumeData.primary_resume_id ?? null,
          label: resumeData.resume_filename.replace(/\.[^.]+$/, ''),
          file_name: resumeData.resume_filename,
          is_primary: true,
          created_at: resumeData.parse_updated_at || null,
          application_count: 0,
          _synthetic: true,
        },
      ]
    }
    return []
  }, [resumeLibrary?.resumes, hasResumeFile, resumeData])

  const atCap = libraryItems.length >= maxResumes
  const isPreviewPanelOpen = Boolean(preview?.data?.showPreview && preview.data.previewUrl)

  const resumeBanner = (() => {
    if (statusMessage) {
      return {
        tone: statusType || 'info',
        message: statusMessage,
        spinning: (uploading || parsing) && statusType !== 'error',
      }
    }
    if (parsing || (!hasActiveUploadStatus && isServerProcessing)) {
      const filename = resumeData?.resume_filename
      return {
        tone: 'info',
        message: filename
          ? `Updating your profile from ${filename}. Your saved location and job preferences are preserved.`
          : 'Updating your profile from your uploaded resume. Your saved location and job preferences are preserved.',
        spinning: true,
      }
    }
    if (!hasActiveUploadStatus && isServerFailed) {
      return {
        tone: 'error',
        message:
          'We could not parse your latest resume upload. Your previous profile data remains visible — upload a replacement file to try again.',
        spinning: false,
      }
    }
    return null
  })()

  const startRename = (item) => {
    setRenamingId(item.id)
    setRenameDraft(item.label || '')
  }

  const cancelRename = () => {
    setRenamingId(null)
    setRenameDraft('')
  }

  const commitRename = async (item) => {
    const trimmed = renameDraft.trim()
    if (!trimmed || trimmed === item.label) {
      cancelRename()
      return
    }
    const ok = await onRenameResume?.(item.id, trimmed)
    if (ok !== false) {
      cancelRename()
    }
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    const target = deleteTarget
    setDeleteTarget(null)
    await onDeleteResume?.(target)
  }

  const renderAddButton = (label = 'Add Resume') => {
    if (onOpenUploadModal) {
      return (
        <button
          type="button"
          onClick={onOpenUploadModal}
          disabled={uploadBusy || atCap}
          title={atCap ? `Maximum of ${maxResumes} active resumes reached` : undefined}
          className="app-btn-primary app-btn-sm inline-flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
          <span>{label}</span>
        </button>
      )
    }
    return (
      <FileUploadButton
        accept=".pdf,.docx,.txt"
        onChange={onUpload}
        disabled={uploadBusy || atCap}
        aria-label={label}
        className="app-btn-primary app-btn-sm inline-flex items-center gap-1.5 cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-60"
      >
        <Plus className="w-4 h-4" aria-hidden="true" />
        <span>{label}</span>
      </FileUploadButton>
    )
  }

  return (
    <section id="resume" className="surface-card p-8 scroll-mt-24">
      {showBackToDashboard && (
        <div className="mb-4">
          <Link
            to="/student/dashboard"
            className="inline-flex items-center gap-1.5 text-caption font-semibold text-ink-muted transition-colors hover:text-ink"
          >
            <ArrowLeft className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Back to Dashboard</span>
          </Link>
        </div>
      )}

      {/* Card Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-pill bg-primary-500/10 flex items-center justify-center">
            <FileText className="w-4 h-4 text-primary-600 dark:text-primary-400" aria-hidden="true" />
          </div>
          <Heading level={2} variant="section">Resume</Heading>
        </div>
        {hasParsedResume && (
          <div className="flex flex-wrap items-center gap-2">
            {onOpenBuilderModal && (
              <button
                type="button"
                onClick={onOpenBuilderModal}
                disabled={uploadBusy}
                title={
                  atCap
                    ? `Library at ${maxResumes}-resume limit — you can still preview tailored PDFs`
                    : undefined
                }
                className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Sparkles className="w-4 h-4" aria-hidden="true" />
                <span>Export PDF</span>
              </button>
            )}
            {renderAddButton('Add Resume')}
          </div>
        )}
      </div>

      {/* Master Profile Protection Banner */}
      {hasParsedResume && (
        <div className="mb-6 flex items-start gap-2.5 rounded-card border border-success/25 bg-success/10 px-4 py-3 text-caption text-success-ink">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success-ink" aria-hidden="true" />
          <p>
            <strong className="font-semibold">Master profile protected</strong>
            {' — Uploading a new resume adds to your library without overwriting manual edits unless you opt in.'}
          </p>
        </div>
      )}

      {resumeBanner && (
        <StatusBanner tone={resumeBanner.tone} className="mb-6">
          <div className="flex items-start gap-2.5">
            {resumeBanner.tone === 'error' ? (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            ) : resumeBanner.spinning ? (
              <Spinner className="mt-0.5 h-4 w-4 shrink-0" />
            ) : null}
            <span>{resumeBanner.message}</span>
          </div>
        </StatusBanner>
      )}

      {resumeLibrary?.error && (
        <StatusBanner tone="error" className="mb-6">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{resumeLibrary.error}</span>
          </div>
        </StatusBanner>
      )}

      {hasParsedResume ? (
        <div className="space-y-6">
          {/* Resume Library List */}
          <div>
            <Disclosure open={isPreviewPanelOpen}>
            <div className="flex items-center justify-between gap-2 mb-3">
              <Heading level={3} className="text-caption font-semibold uppercase tracking-wide text-ink-muted">
                Resume Library ({libraryItems.length} of {maxResumes})
              </Heading>
              {atCap && (
                <span className="text-caption text-warning-ink font-medium">
                  Library full — remove a resume to add another
                </span>
              )}
            </div>

            {libraryItems.length > 0 ? (
              <div className="space-y-3">
                {libraryItems.map((item, idx) => {
                  const rowKey = item.id ?? `synthetic-${idx}`
                  const isRowMutating = item.id != null && mutatingId === item.id
                  const isRenaming = item.id != null && renamingId === item.id
                  const isPreviewActive =
                    preview?.data?.showPreview &&
                    (item.id != null
                      ? preview.data.activeUploadId === item.id
                      : preview.data.activeUploadId == null)
                  const uploadedText = formatUploadDate(item.created_at)
                  const metaParts = [
                    item.file_name,
                    uploadedText ? `Uploaded ${uploadedText}` : null,
                    !item._synthetic ? formatUsageText(item.application_count) : null,
                  ].filter(Boolean)

                  return (
                    <div
                      key={rowKey}
                      className={`rounded-card border p-4 transition-colors ${
                        item.is_primary
                          ? 'border-primary-500/35 bg-primary-500/[0.04]'
                          : 'border-hairline bg-surface-raised'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex items-start sm:items-center gap-3 min-w-[260px] flex-1">
                          <div className="w-10 h-10 rounded-card bg-primary-500/10 flex items-center justify-center shrink-0">
                            <FileText
                              className="w-5 h-5 text-primary-600 dark:text-primary-400"
                              aria-hidden="true"
                            />
                          </div>
                          <div className="min-w-0 flex-1">
                            {isRenaming ? (
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault()
                                  commitRename(item)
                                }}
                                className="flex items-center gap-2"
                              >
                                <input
                                  type="text"
                                  value={renameDraft}
                                  onChange={(e) => setRenameDraft(e.target.value)}
                                  maxLength={120}
                                  aria-label="Resume label"
                                  autoFocus
                                  className="app-input py-1 px-2.5 text-caption max-w-xs"
                                />
                                <button
                                  type="submit"
                                  disabled={isRowMutating || !renameDraft.trim()}
                                  aria-label="Save resume label"
                                  className="app-btn-primary app-btn-sm px-2"
                                >
                                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                                </button>
                                <button
                                  type="button"
                                  onClick={cancelRename}
                                  aria-label="Cancel rename"
                                  className="app-btn-secondary app-btn-sm px-2"
                                >
                                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                                </button>
                              </form>
                            ) : (
                              <div className="flex flex-wrap items-center gap-2">
                                <Heading level={4} className="text-body font-semibold text-ink break-words">
                                  {item.label || item.file_name}
                                </Heading>
                                {item.is_primary && (
                                  <span className="inline-flex items-center rounded-pill bg-primary-600 px-2.5 py-0.5 text-[11px] font-semibold text-white">
                                    Primary
                                  </span>
                                )}
                              </div>
                            )}
                            <p className="text-caption text-ink-muted mt-0.5 break-words">
                              {metaParts.join(' · ')}
                            </p>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {!item.is_primary && !item._synthetic && onSetPrimaryResume && (
                            <button
                              type="button"
                              onClick={() => onSetPrimaryResume(item.id)}
                              disabled={isRowMutating}
                              className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                              <Star className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Set as Primary</span>
                            </button>
                          )}

                          <DisclosureTrigger
                            expanded={Boolean(isPreviewActive)}
                            onClick={() => preview.toggle(item.id)}
                            disabled={preview.loading}
                            aria-busy={preview.loading && isPreviewActive}
                            className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>
                              {isPreviewActive
                                ? 'Hide Preview'
                                : preview.loading
                                  ? 'Preparing…'
                                  : 'View Preview'}
                            </span>
                          </DisclosureTrigger>

                          <a
                            href={resumeDownloadUrl(item.id)}
                            download={item.file_name}
                            rel="noreferrer"
                            onClick={(e) =>
                              preview.download(e, {
                                uploadId: item.id,
                                filename: item.file_name,
                              })
                            }
                            className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5"
                          >
                            <Download className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Download</span>
                          </a>

                          {!item._synthetic && onRenameResume && (
                            <button
                              type="button"
                              onClick={() => startRename(item)}
                              disabled={isRowMutating}
                              aria-label={`Rename ${item.label || item.file_name}`}
                              title="Rename"
                              className="app-btn-secondary app-btn-sm px-2 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                              <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )}

                          {!item._synthetic && onDeleteResume && (
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(item)}
                              disabled={isRowMutating}
                              aria-label={`Delete ${item.label || item.file_name}`}
                              title="Delete"
                              className="app-btn-secondary app-btn-sm px-2 text-error-ink hover:bg-error/10 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-card border border-hairline p-4">
                <div className="flex items-start sm:items-center gap-3.5">
                  <div className="w-10 h-10 rounded-card bg-primary-500/10 flex items-center justify-center shrink-0">
                    <FileText
                      className="w-5 h-5 text-primary-600 dark:text-primary-400"
                      aria-hidden="true"
                    />
                  </div>
                  <div>
                    <Heading level={3} className="text-caption font-semibold text-ink">No resume file attached</Heading>
                    <p className="text-caption text-ink-muted mt-0.5">
                      Generate an ATS-ready PDF directly from your CareerSync profile or upload an external PDF, DOCX, or TXT file.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {onOpenBuilderModal && (
                    <button
                      type="button"
                      onClick={onOpenBuilderModal}
                      disabled={uploadBusy}
                      className="app-btn-primary app-btn-sm inline-flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <Sparkles className="w-4 h-4" aria-hidden="true" />
                      <span>Export PDF</span>
                    </button>
                  )}
                  {renderAddButton('Upload Resume')}
                </div>
              </div>
            )}

            {preview?.error && (
              <p
                role="alert"
                className="mt-3 flex items-start gap-2 text-caption text-error-ink"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{preview.error}</span>
              </p>
            )}

            <DisclosurePanel className="app-reveal mt-4 rounded-card border border-hairline overflow-hidden bg-surface-sunken shadow-soft-xs">
              <iframe
                src={preview?.data?.previewUrl}
                className="w-full h-[600px] border-none bg-surface-sunken"
                title="Resume Preview"
              />
            </DisclosurePanel>
            </Disclosure>
          </div>

          {/* Master Profile ATS Score Card Sub-section */}
          {(scorecard?.data || (scorecard?.error && !scorecard?.loading)) && (
            <div className="pt-6 border-t border-hairline space-y-6">
              <ScorecardSection
                scorecard={scorecard.data}
                loading={scorecard.loading}
                error={scorecard.error}
                selectedJobId={selectedJobId}
                onSelectJob={onSelectJob}
                recommendations={recommendations}
                onRetry={onScorecardRetry}
                headingRef={scorecardHeadingRef}
                onEditSuggestion={onEditSuggestion}
                onExportTailoredPdf={onOpenBuilderModal}
              />
            </div>
          )}
        </div>
      ) : loadingResumeData ? (
        <div className="py-12 text-center" role="status">
          <div className="mx-auto mb-4 h-12 w-12 animate-pulse rounded-pill bg-surface-sunken" />
          <p className="text-caption text-ink-muted">Loading your resume…</p>
        </div>
      ) : (
        <div className="text-center py-12">
          <Upload className="w-16 h-16 mx-auto text-ink-subtle mb-4" aria-hidden="true" />
          <p className="text-title text-ink mb-4">
            {hasResumeFile ? 'Your file is uploaded, but nothing has been parsed yet' : 'No resume uploaded yet'}
          </p>
          <p className="text-body text-ink-muted mb-6">
            {hasResumeFile
              ? 'Parsing can take a moment. Upload again if it never finishes, or refresh this page.'
              : 'Upload your resume (PDF, DOCX or TXT), import a LinkedIn PDF, or build one directly in CareerSync.'}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            {renderAddButton('Upload Resume')}
            {onStartManualBuild && !editing && (
              <button
                type="button"
                onClick={onStartManualBuild}
                className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5"
              >
                <Sparkles className="w-4 h-4" aria-hidden="true" />
                <span>Build Resume</span>
              </button>
            )}
            {onImportLinkedIn && (
              <FileUploadButton
                accept=".pdf"
                onChange={onImportLinkedIn}
                disabled={importingLinkedIn || uploadBusy}
                aria-label="Import LinkedIn PDF"
                className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
              >
                <FileText className="w-4 h-4" aria-hidden="true" />
                <span>{importingLinkedIn ? 'Importing…' : 'Import LinkedIn PDF'}</span>
              </FileUploadButton>
            )}
          </div>
        </div>
      )}

      {showSummarySection && (
        <div id="resume-summary" className="mt-6 pt-6 border-t border-hairline scroll-mt-24">
          <Heading level={3} variant="subsection" className="mb-2">Summary</Heading>
          {editing && onSummaryChange ? (
            <div className="space-y-2.5">
              {isStarterSummary && (
                <div
                  role="status"
                  className="flex items-center justify-between gap-3 rounded-card border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-caption text-warning-ink"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Info className="h-4 w-4 shrink-0 text-warning-ink" aria-hidden="true" />
                    <p>Starter template draft — customize before saving to your profile or exporting a PDF.</p>
                  </div>
                  <button
                    type="button"
                    onClick={handleClearSummary}
                    className="shrink-0 rounded px-2 py-1 text-caption font-semibold text-warning-ink hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
                  >
                    Clear
                  </button>
                </div>
              )}
              <textarea
                ref={summaryTextareaRef}
                rows={3}
                value={summaryDraft}
                onChange={(e) => onSummaryChange(e.target.value)}
                placeholder="Write a concise 2-3 sentence professional summary highlighting your target role, skills, and impact..."
                aria-label="Professional summary"
                className="app-textarea w-full text-body"
              />
            </div>
          ) : (
            <p className="text-body text-ink-muted">{resumeData.summary}</p>
          )}
        </div>
      )}

      <ConfirmDialog
        isOpen={Boolean(deleteTarget)}
        title={`Remove "${deleteTarget?.label || deleteTarget?.file_name || 'resume'}"?`}
        message={
          deleteTarget?.application_count > 0
            ? `This resume was used in ${deleteTarget.application_count} ${
                deleteTarget.application_count === 1 ? 'application' : 'applications'
              }. It will be archived from your library while staying attached to your past applications.${
                deleteTarget.is_primary ? ' Another active resume will be promoted to Primary.' : ''
              }`
            : `This will permanently delete "${
                deleteTarget?.file_name || 'this file'
              }" from your library.${
                deleteTarget?.is_primary ? ' Another active resume will be promoted to Primary.' : ''
              }`
        }
        confirmLabel={deleteTarget?.application_count > 0 ? 'Archive Resume' : 'Delete Resume'}
        destructive
        onConfirm={confirmDelete}
        onClose={() => setDeleteTarget(null)}
      />
    </section>
  )
}
