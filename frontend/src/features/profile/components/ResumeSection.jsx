import { Link } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowLeft,
  Download,
  Eye,
  FileText,
  Upload,
} from 'lucide-react'
import FileUploadButton from '../../../shared/components/FileUploadButton'
import Spinner from '../../../shared/components/Spinner'
import StatusBanner from '../../../shared/components/StatusBanner'
import ScorecardSection from './ScorecardSection'

/**
 * Resume section: upload state, the parse status banner, the parsed summary,
 * the file row (preview + download) and the ATS scorecard.
 *
 * It renders four honest states, all carried over from the original page:
 * parsed data, "still loading", "a file exists but nothing was parsed", and
 * "no file at all" — the last two say different things on purpose.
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
  scorecard,
  selectedJobId,
  onSelectJob,
  recommendations,
  onScorecardRetry,
  preview,
  showBackToDashboard = false,
  scorecardHeadingRef,
}) {
  const isServerProcessing = parseStatus === 'processing'
  const isServerFailed = parseStatus === 'failed'
  const uploadBusy = uploading || parsing || isServerProcessing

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
      <div className="flex items-center gap-3 mb-6">
        <div className="w-8 h-8 rounded-pill bg-primary-500/10 flex items-center justify-center">
          <Upload className="w-5 h-5 text-primary-600 dark:text-primary-400" />
        </div>
        <h3 className="app-section-title">Resume</h3>
      </div>

      {resumeBanner && (
        <StatusBanner tone={resumeBanner.tone} className="mb-6">
          <div className="flex items-start gap-2.5">
            {resumeBanner.tone === 'error' ? (
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0"
                aria-hidden="true"
              />
            ) : resumeBanner.spinning ? (
              <Spinner className="mt-0.5 h-4 w-4 shrink-0" />
            ) : null}
            <span>{resumeBanner.message}</span>
          </div>
        </StatusBanner>
      )}

      {hasParsedResume ? (
        <div className="space-y-6">
          {/* Resume Score Card Sub-section */}
          <ScorecardSection
            scorecard={scorecard.data}
            loading={scorecard.loading}
            error={scorecard.error}
            selectedJobId={selectedJobId}
            onSelectJob={onSelectJob}
            recommendations={recommendations}
            onRetry={onScorecardRetry}
            headingRef={scorecardHeadingRef}
          />

          {resumeData?.summary && (
            <div>
              <h4 className="font-bold text-ink mb-3">Summary</h4>
              <p className="text-body text-ink-muted">{resumeData.summary}</p>
            </div>
          )}

          {/* Resume File Info & Preview Toggle (or inline upload prompt when no file exists) */}
          <div className="mt-6 pt-6 border-t border-hairline">
            {hasResumeFile ? (
              <>
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-card border border-hairline p-4">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-10 h-10 rounded-card bg-primary-500/10 flex items-center justify-center flex-shrink-0">
                      <FileText
                        className="w-5 h-5 text-primary-600 dark:text-primary-400"
                        aria-hidden="true"
                      />
                    </div>
                    <div className="min-w-0">
                      <h4 className="text-caption font-semibold text-ink truncate max-w-[200px] sm:max-w-md">
                        {resumeData.resume_filename}
                      </h4>
                      <p className="text-caption text-ink-muted font-medium">
                        Uploaded Resume Document
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 self-end sm:self-auto">
                    <button
                      type="button"
                      onClick={preview.toggle}
                      disabled={preview.loading}
                      aria-busy={preview.loading}
                      className="app-btn-secondary app-btn-sm flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                      {preview.data.showPreview
                        ? 'Hide Preview'
                        : preview.loading
                          ? 'Preparing…'
                          : 'View Preview'}
                    </button>
                    {resumeData?.resume_filename && preview.data.downloadUrl ? (
                      <a
                        href={preview.data.downloadUrl}
                        download={resumeData.resume_filename}
                        rel="noreferrer"
                        onClick={preview.download}
                        className="app-btn-secondary app-btn-sm flex items-center gap-1.5"
                      >
                        <Download className="w-3.5 h-3.5" aria-hidden="true" />
                        Download
                      </a>
                    ) : (
                      <button
                        type="button"
                        disabled
                        className="app-btn-secondary app-btn-sm flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <Download className="w-3.5 h-3.5" aria-hidden="true" />
                        Download
                      </button>
                    )}
                    <FileUploadButton
                      accept=".pdf,.docx,.txt"
                      onChange={onUpload}
                      disabled={uploading || parsing}
                      aria-label="Replace Resume"
                      className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5 cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                      Replace Resume
                    </FileUploadButton>
                  </div>
                </div>

                {preview.error && (
                  <p
                    role="alert"
                    className="mt-3 flex items-start gap-2 text-caption text-error-ink"
                  >
                    <AlertTriangle
                      className="mt-0.5 h-4 w-4 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{preview.error}</span>
                  </p>
                )}

                {preview.data.showPreview && preview.data.previewUrl && (
                  <div className="app-reveal mt-4 rounded-card border border-hairline overflow-hidden bg-surface-sunken shadow-soft-xs">
                    <iframe
                      src={preview.data.previewUrl}
                      className="w-full h-[600px] border-none bg-surface-sunken"
                      title="Resume Preview"
                    />
                  </div>
                )}
              </>
            ) : (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-card border border-hairline p-4">
                <div className="flex items-start sm:items-center gap-3.5">
                  <div className="w-10 h-10 rounded-card bg-primary-500/10 flex items-center justify-center flex-shrink-0">
                    <FileText
                      className="w-5 h-5 text-primary-600 dark:text-primary-400"
                      aria-hidden="true"
                    />
                  </div>
                  <div>
                    <h4 className="text-caption font-semibold text-ink">
                      No resume file attached
                    </h4>
                    <p className="text-caption text-ink-muted mt-0.5">
                      Upload a PDF, DOCX, or TXT file to enable resume preview,
                      download, and full formatting checks.
                    </p>
                  </div>
                </div>
                <FileUploadButton
                  accept=".pdf,.docx,.txt"
                  onChange={onUpload}
                  disabled={uploading || parsing}
                  aria-label="Upload Resume"
                  className="app-btn-primary inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Upload className="w-4 h-4" aria-hidden="true" />
                  Upload Resume
                </FileUploadButton>
              </div>
            )}
          </div>
        </div>
      ) : loadingResumeData ? (
        <div className="py-12 text-center" role="status">
          <div className="mx-auto mb-4 h-12 w-12 animate-pulse rounded-pill bg-surface-sunken" />
          <p className="text-caption text-ink-muted">Loading your resume…</p>
        </div>
      ) : (
        <div className="text-center py-12">
          <Upload
            className="w-16 h-16 mx-auto text-ink-subtle mb-4"
            aria-hidden="true"
          />
          <p className="text-title text-ink mb-4">
            {hasResumeFile
              ? 'Your file is uploaded, but nothing has been parsed yet'
              : 'No resume uploaded yet'}
          </p>
          <p className="text-body text-ink-muted mb-6">
            {hasResumeFile
              ? 'Parsing can take a moment. Upload again if it never finishes, or refresh this page.'
              : 'Upload your resume (PDF, DOCX or TXT) to extract your skills, education and ATS scorecard.'}
          </p>
          <FileUploadButton
            accept=".pdf,.docx,.txt"
            onChange={onUpload}
            disabled={uploadBusy}
            aria-label="Upload Resume"
            className="app-btn-primary inline-flex items-center gap-2 cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500"
          >
            {uploadBusy ? (
              <Spinner className="w-4 h-4" />
            ) : (
              <Upload className="w-4 h-4" aria-hidden="true" />
            )}
            Upload Resume
          </FileUploadButton>
        </div>
      )}
    </section>
  )
}
