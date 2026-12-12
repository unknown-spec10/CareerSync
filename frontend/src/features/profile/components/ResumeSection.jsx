import { useRef } from 'react'
import { motion } from 'framer-motion'
import { AlertTriangle, Download, Eye, FileText, Upload } from 'lucide-react'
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
  loadingResumeData,
  uploading,
  parsing,
  statusMessage,
  statusType,
  onUpload,
  scorecard,
  selectedJobId,
  onSelectJob,
  recommendations,
  onScorecardRetry,
  preview,
}) {
  // The file input is hidden for the visual button, so the label is the
  // keyboard-facing control: it takes focus and forwards Enter/Space to the
  // input instead of leaving upload unreachable without a pointer.
  const uploadInputRef = useRef(null)
  const activateFileInput = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      uploadInputRef.current?.click()
    }
  }

  return (
    <section id="resume" className="surface-card p-8">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-8 h-8 bg-orange-100 dark:bg-orange-500/15 rounded-pill flex items-center justify-center">
          <Upload className="w-5 h-5 text-orange-600 dark:text-orange-400" />
        </div>
        <h3 className="app-section-title">Resume</h3>
      </div>

      {statusMessage && (
        <div
          className={`mb-6 rounded-card border px-4 py-3 text-caption font-medium ${
            statusType === 'success'
              ? 'border-green-200 bg-green-50 text-green-800 dark:border-green-500/30 dark:bg-green-500/10 dark:text-green-300'
              : statusType === 'error'
                ? 'border-red-200 bg-red-50 text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300'
                : 'border-blue-200 bg-blue-50 text-blue-800 dark:border-blue-500/30 dark:bg-blue-500/10 dark:text-blue-300'
          }`}
        >
          {statusMessage}
        </div>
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
          />

          {resumeData.summary && (
            <div>
              <h4 className="font-bold text-ink mb-3">Summary</h4>
              <p className="text-body text-ink-muted">{resumeData.summary}</p>
            </div>
          )}

          {/* Resume File Info & Preview Toggle */}
          <div className="mt-6 pt-6 border-t border-hairline">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-card border border-hairline bg-surface-sunken p-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-red-100 dark:bg-red-500/15 rounded-card flex items-center justify-center flex-shrink-0">
                  <FileText className="w-5 h-5 text-red-600 dark:text-red-400" />
                </div>
                <div className="min-w-0">
                  <h4 className="text-caption font-semibold text-ink truncate max-w-[200px] sm:max-w-md">
                    {resumeData?.resume_filename || 'Your uploaded resume'}
                  </h4>
                  <p className="text-caption text-ink-muted font-medium">Uploaded Resume Document</p>
                </div>
              </div>
              <div className="flex items-center gap-2 self-end sm:self-auto">
                <button
                  type="button"
                  onClick={preview.toggle}
                  disabled={preview.loading}
                  aria-busy={preview.loading}
                  className="app-btn-secondary app-btn-sm flex items-center gap-1.5 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                  {preview.data.showPreview ? 'Hide Preview' : preview.loading ? 'Preparing…' : 'View Preview'}
                </button>
                {preview.data.previewUrl ? (
                  <a
                    href={preview.data.downloadUrl || preview.data.previewUrl}
                    download={resumeData?.resume_filename || undefined}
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
              </div>
            </div>

            {preview.error && (
              <p
                role="alert"
                className="mt-3 flex items-start gap-2 text-caption text-red-700 dark:text-red-300"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{preview.error}</span>
              </p>
            )}

            {preview.data.showPreview && preview.data.previewUrl && (
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                className="mt-4 rounded-card border border-hairline overflow-hidden bg-surface-sunken shadow-soft-xs"
              >
                <iframe
                  src={preview.data.previewUrl}
                  className="w-full h-[600px] border-none bg-surface-sunken"
                  title="Resume Preview"
                />
              </motion.div>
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
          <Upload className="w-16 h-16 mx-auto text-ink-subtle mb-4" aria-hidden="true" />
          <p className="text-title text-ink mb-4">
            {resumeData?.resume_filename ? 'Your file is uploaded, but nothing has been parsed yet' : 'No resume uploaded yet'}
          </p>
          <p className="text-body text-ink-muted mb-6">
            {resumeData?.resume_filename
              ? 'Parsing can take a moment. Upload again if it never finishes, or refresh this page.'
              : 'Upload your resume (PDF, DOCX or TXT) to extract your skills, education and ATS scorecard.'}
          </p>
          <label
            role="button"
            tabIndex={0}
            aria-label="Upload Resume"
            onKeyDown={activateFileInput}
            className="app-btn-primary inline-flex items-center gap-2 cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500"
          >
            <Upload className="w-4 h-4" aria-hidden="true" />
            Upload Resume
            <input
              ref={uploadInputRef}
              type="file"
              accept=".pdf,.docx,.txt"
              onChange={onUpload}
              disabled={uploading || parsing}
              hidden
            />
          </label>
        </div>
      )}
    </section>
  )
}
