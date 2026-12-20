import { memo, useEffect, useMemo, useState } from 'react'
import {
  Bookmark, Calendar, Check, CheckCircle, Clock, Copy, ExternalLink, Pencil, Sparkles, Send, XCircle, PartyPopper, ArrowRight, FileText, ChevronDown, ChevronUp,
} from 'lucide-react'
import { Link } from 'react-router-dom'
import StatusBadge from '../../../shared/components/StatusBadge'
import EmptyState from '../../../shared/components/EmptyState'
import FormField from '../../../shared/components/FormField'
import Heading from '../../../shared/components/Heading'
import { parseInterviewDate } from '../../../shared/utils/calendarExport'
import CalendarExportActions from './CalendarExportActions'
import LiveRegion from '../../../shared/components/LiveRegion'
import { useCopyStatus } from '../../../shared/hooks/useCopyStatus'

/**
 * Formats an ISO date or datetime string as a short calendar date (e.g. "Dec 18")
 * without UTC-to-local timezone day shifts on date-only values.
 */
function formatCalendarDate(value, { includeYear = false } = {}) {
  const parsed = parseInterviewDate(value)
  if (!parsed) return null
  return parsed.date.toLocaleDateString('en-US', includeYear
    ? { month: 'short', day: 'numeric', year: 'numeric' }
    : { month: 'short', day: 'numeric' })
}

/**
 * Formats an interview_date string as date-only ("Dec 18") when no time is set,
 * or date + local time + timezone abbreviation ("Dec 20, 2:30 PM PST") when timed.
 */
export function formatInterviewDateTime(
  value,
  { includeYear = false, includeTimeZone = true } = {}
) {
  const parsed = parseInterviewDate(value)
  if (!parsed) return null
  const datePart = parsed.date.toLocaleDateString(
    'en-US',
    includeYear
      ? { month: 'short', day: 'numeric', year: 'numeric' }
      : { month: 'short', day: 'numeric' }
  )
  if (parsed.isDateOnly) return datePart
  const timePart = parsed.date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    ...(includeTimeZone ? { timeZoneName: 'short' } : {}),
  })
  return `${datePart}, ${timePart}`
}

export const STAGE_OPTIONS = [
  { value: 'applied', label: 'Applied' },
  { value: 'interviewing', label: 'Interviewing' },
  { value: 'offered', label: 'Offered' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'withdrawn', label: 'Closed (Withdrawn)' },
]

// Lane definitions. Order is the rendered column order and the order the
// status→lane mapping is applied in. STAGE_OPTIONS is exported for the shared
// application form; the lane/label tables remain private to this board.
//
// Colour is carried by the dot and the count badge only; every lane header
// keeps the same hairline, so five lanes do not read as five products.
const LANES = [
  {
    id: 'in_progress',
    label: 'In Progress',
    dotClass: 'bg-primary-400',
    tone: 'neutral',
    emptyIcon: Bookmark,
    emptyText: 'No saved or in-progress roles',
  },
  {
    id: 'applied',
    label: 'Applied',
    dotClass: 'bg-ink-subtle',
    tone: 'neutral',
    emptyIcon: Send,
    emptyText: 'No applications yet',
  },
  {
    id: 'interviewing',
    label: 'Interviewing',
    dotClass: 'bg-primary-500',
    tone: 'info',
    emptyIcon: Calendar,
    emptyText: 'No active interviews',
  },
  {
    id: 'offered',
    label: 'Offered',
    dotClass: 'bg-success',
    tone: 'success',
    emptyIcon: PartyPopper,
    emptyText: 'No offers yet — keep going!',
  },
  {
    id: 'rejected',
    label: 'Rejected',
    dotClass: 'bg-error',
    tone: 'danger',
    emptyIcon: XCircle,
    emptyText: 'No rejections — great!',
  },
  {
    id: 'closed',
    label: 'Closed',
    dotClass: 'bg-ink-subtle',
    tone: 'neutral',
    emptyIcon: CheckCircle,
    emptyText: 'Nothing accepted or withdrawn yet',
  },
]

// Every status the backend can store, mapped to a lane. Unknown values fall
// back to the first lane rather than being silently merged into a wrong one.
const STATUS_LABELS = {
  saved: 'Saved',
  in_progress: 'In Progress',
  clicked: 'In Progress',
  applied: 'Applied',
  interviewing: 'Interviewing',
  interview: 'Interviewing',
  reviewing: 'Under review',
  under_review: 'Under review',
  shortlisted: 'Shortlisted',
  offered: 'Offer received',
  rejected: 'Not selected',
  accepted: 'Accepted',
  declined: 'Offer declined',
  withdrawn: 'Withdrawn',
}

export function mapStatusToColumn(status) {
  if (!status) return 'applied'
  const s = status.toLowerCase()
  if (['saved', 'in_progress', 'clicked'].includes(s)) return 'in_progress'
  if (s === 'accepted' || s === 'declined' || s === 'withdrawn') return 'closed'
  if (s === 'offered') return 'offered'
  if (s === 'rejected') return 'rejected'
  if (['interview', 'interviewing', 'reviewing', 'under_review', 'shortlisted'].includes(s)) {
    return 'interviewing'
  }
  return 'applied'
}

// Buckets applications into lanes without reordering: each lane keeps the
// order the API returned, which is the order the page renders.
export function groupApplicationsByLane(applications = []) {
  const grouped = {}
  LANES.forEach((lane) => {
    grouped[lane.id] = []
  })
  applications.forEach((app) => {
    grouped[mapStatusToColumn(app.status)].push(app)
  })
  return grouped
}

function CompanyLogo({ company }) {
  // Local initials only: no third-party avatar service is called for a company
  // name, and nothing pretends to be a real logo.
  const initials = (company || '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0])
    .join('')
    .toUpperCase()
  return (
    <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-card border border-hairline bg-surface-sunken text-caption font-bold text-ink-muted">
      {initials || '?'}
    </div>
  )
}

function SkeletonCard() {
  return (
    <div className="surface-card p-4 animate-pulse">
      <div className="flex items-start gap-3 mb-3">
        <div className="w-10 h-10 rounded-card bg-surface-sunken shrink-0" />
        <div className="flex-1 space-y-2">
          <div className="h-4 bg-surface-sunken rounded-card w-3/4" />
          <div className="h-3 bg-surface-sunken rounded-card w-1/2" />
        </div>
      </div>
      <div className="h-3 bg-surface-sunken rounded-card w-2/3 mb-3" />
      <div className="h-8 bg-surface-sunken rounded-card" />
    </div>
  )
}

function EmptyLaneCard({ lane }) {
  return (
    <EmptyState
      icon={lane.emptyIcon}
      title={lane.emptyText}
      className="rounded-card border-2 border-dashed border-hairline p-6 flex flex-col items-center justify-center text-center gap-2"
      iconClassName="w-8 h-8 text-ink-subtle"
      titleClassName="text-caption text-ink-subtle"
    />
  )
}

const EXTERNAL_STATUS_OPTIONS = [
  { value: 'saved', label: 'Saved' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'applied', label: 'Applied' },
  { value: 'under_review', label: 'Under Review' },
  { value: 'shortlisted', label: 'Shortlisted' },
  { value: 'interviewing', label: 'Interviewing' },
  { value: 'offered', label: 'Offer received' },
  { value: 'accepted', label: 'Accepted' },
  { value: 'declined', label: 'Offer declined' },
  { value: 'rejected', label: 'Not selected' },
  { value: 'withdrawn', label: 'Withdrawn' },
]

const EMPTY_APPLICATIONS = []
const EMPTY_PENDING_IDS = new Set()

function getRoleTitle(app) {
  return app.job_title || app.title || 'Untitled role'
}

const ApplicationCard = memo(function ApplicationCard({
  app,
  laneId,
  index,
  isDuplicateRoleTitle = false,
  onPrepareAI,
  onOfferDecision,
  onWithdraw,
  onStageChange,
  onOpenDetails,
  onExternalStatusChange,
  onSaveNotes,
  statusPending,
}) {
  const [showCoverLetter, setShowCoverLetter] = useState(false)
  const [notesDraft, setNotesDraft] = useState(app.notes || '')
  useEffect(() => {
    setNotesDraft(app.notes || '')
  }, [app.notes])
  const coverLetterCopy = useCopyStatus({
    copiedMessage: 'Cover letter copied to clipboard.',
    failedMessage: 'Could not copy cover letter to clipboard.',
  })
  // The API returns `applied_at`; the old field names stay as fallbacks so an
  // older payload still renders a real date instead of nothing.
  const appliedAt = app.applied_at || app.applied_date || app.created_at
  const formattedDate = formatCalendarDate(appliedAt)
  const formattedInterviewDate = formatInterviewDateTime(app.interview_date)

  const roleTitle = getRoleTitle(app)
  const companyName = (app.company || app.company_name || '').trim()
  const controlScope = isDuplicateRoleTitle && companyName ? `${roleTitle} at ${companyName}` : roleTitle
  const resumeLabel = typeof app.resume_label === 'string' ? app.resume_label.trim() : ''
  const resumeFilename = typeof app.resume_filename === 'string' ? app.resume_filename.trim() : ''
  const displayResume = resumeLabel || resumeFilename
  const resumeTooltip =
    resumeFilename && resumeFilename !== displayResume ? resumeFilename : displayResume || undefined
  const coverLetterText = typeof app.cover_letter === 'string' ? app.cover_letter.trim() : ''
  const hasCoverLetter = Boolean(coverLetterText)
  const hasJobId = Boolean(app.job_id)
  const isManualExternal = Boolean(app.is_external)
  const isCanonicalExternal = app.source_type === 'external' && app.job_id != null
  const isExternal = isManualExternal || isCanonicalExternal
  const normalizedStatus = String(app.status || 'applied').toLowerCase()
  const statusLabel = STATUS_LABELS[normalizedStatus] || app.status || 'Applied'
  const isInterviewing = laneId === 'interviewing'
  const isOffered = laneId === 'offered'
  const isRejected = laneId === 'rejected'
  const isClosed = laneId === 'closed'
  const canWithdraw = !isRejected && !isClosed
  const isTerminalForWithdraw = ['accepted', 'declined', 'rejected'].includes(normalizedStatus)

  // Map granular backend statuses (e.g. under_review/shortlisted/interview) onto
  // the compact stage selector values while preserving accepted/declined labels.
  const stageSelectValue = (() => {
    if (normalizedStatus === 'accepted' || normalizedStatus === 'declined') return normalizedStatus
    if (['interview', 'interviewing', 'reviewing', 'under_review', 'shortlisted'].includes(normalizedStatus)) {
      return 'interviewing'
    }
    if (['applied', 'offered', 'rejected', 'withdrawn'].includes(normalizedStatus)) {
      return normalizedStatus
    }
    return 'applied'
  })()

  return (
    <div
      className={`app-reveal relative overflow-hidden surface-card p-4 transition-all duration-200 group cursor-default hover:border-hairline-strong ${
        isRejected ? 'bg-surface-sunken shadow-none' : ''
      }`}
      style={{ '--reveal-delay': `${index * 50}ms` }}
    >
      {/* Column header divider is uniform: the lane dot carries the colour. */}
      <div className="relative z-10">
        {/* Header row */}
        <div className="flex items-start justify-between gap-2 mb-3 min-w-0">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <CompanyLogo company={app.company || app.company_name} />
            <div className="min-w-0 flex-1">
              <Heading level={3} className="font-semibold text-caption text-ink leading-tight line-clamp-2" title={app.job_title || app.title}>
                {hasJobId ? (
                  <Link
                    to={`/job/${app.job_id}`}
                    className="hover:text-primary-700 dark:hover:text-primary-300 hover:underline transition-colors"
                  >
                    {roleTitle}
                  </Link>
                ) : (
                  roleTitle
                )}
              </Heading>
              <p className="text-caption text-ink-muted truncate" title={app.company || app.company_name}>
                {app.company || app.company_name || 'Company not listed'}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
            {isExternal && (
              <StatusBadge size="xs" tone="neutral" label="External" />
            )}
            {app.job_is_active === false && (
              <span className="rounded-pill border border-warning/25 bg-warning/10 px-2 py-0.5 text-[10px] font-semibold text-warning-ink">
                Listing closed
              </span>
            )}
          </div>
        </div>

        {/* Status / date info */}
        {laneId === 'in_progress' && (
          <div className="flex items-center gap-1.5 text-caption text-primary-700 dark:text-primary-300 mb-3">
            <Bookmark className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{statusLabel}{formattedDate ? ` · ${formattedDate}` : ''}</span>
          </div>
        )}
        {isInterviewing && (
          <div
            className={`flex items-center gap-1.5 text-caption text-primary-700 dark:text-primary-300 mb-3 ${
              formattedInterviewDate
                ? 'rounded-card bg-primary-500/10 px-2.5 py-1.5 font-medium'
                : ''
            }`}
          >
            <Calendar className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>
              {statusLabel}
              {formattedInterviewDate ? ` • ${formattedInterviewDate}` : ''}
            </span>
          </div>
        )}
        {isClosed && (
          <div className="flex items-center gap-1.5 text-caption text-ink-muted mb-3">
            {normalizedStatus === 'accepted' ? (
              <CheckCircle className="w-3.5 h-3.5 text-success-ink" aria-hidden="true" />
            ) : (
              <XCircle className="w-3.5 h-3.5 text-ink-subtle" aria-hidden="true" />
            )}
            <span>{statusLabel}</span>
          </div>
        )}
        {isOffered && (
          <div className="flex items-center gap-1.5 text-caption text-success-ink mb-3">
            <PartyPopper className="w-3.5 h-3.5" />
            <span>Offer Received!</span>
          </div>
        )}
        {isRejected && (
          <div className="flex items-center gap-1.5 text-caption text-error-ink mb-3">
            <XCircle className="w-3.5 h-3.5" />
            <span>Not Selected</span>
          </div>
        )}
        {laneId === 'applied' && formattedDate && (
          <div className="flex items-center gap-1.5 text-caption text-ink-muted mb-3">
            <Clock className="w-3.5 h-3.5" />
            <span>Applied {formattedDate}</span>
          </div>
        )}

        {displayResume && (
          <div
            className="flex items-center gap-1.5 text-caption text-ink-muted mb-3 min-w-0"
            title={resumeTooltip}
          >
            <FileText className="w-3.5 h-3.5 text-ink-subtle shrink-0" aria-hidden="true" />
            <span className="truncate">Resume: {displayResume}</span>
          </div>
        )}

        {hasCoverLetter && (
          <div className="mb-3">
            <LiveRegion message={coverLetterCopy.liveMessage} />
            <button
              type="button"
              onClick={() => setShowCoverLetter((prev) => !prev)}
              aria-expanded={showCoverLetter}
              className="inline-flex items-center gap-1.5 text-caption font-medium text-primary-700 dark:text-primary-300 hover:underline transition-colors"
            >
              <FileText className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{showCoverLetter ? 'Hide cover letter' : 'View cover letter'}</span>
              {showCoverLetter ? (
                <ChevronUp className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              )}
            </button>
            {showCoverLetter && (
              <div className="mt-2 rounded-card border border-hairline bg-surface-sunken p-2.5 space-y-2">
                <p className="max-h-48 overflow-y-auto text-caption text-ink-muted whitespace-pre-wrap break-words">
                  {coverLetterText}
                </p>
                <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-hairline">
                  <button
                    type="button"
                    onClick={() => void coverLetterCopy.copy(coverLetterText)}
                    className="inline-flex items-center gap-1 rounded-card border border-hairline bg-surface-raised px-2 py-1 text-xs font-medium text-ink transition-colors hov-surface cursor-pointer"
                  >
                    {coverLetterCopy.copied ? (
                      <Check className="w-3 h-3 text-success-ink" aria-hidden="true" />
                    ) : (
                      <Copy className="w-3 h-3 text-ink-muted" aria-hidden="true" />
                    )}
                    <span>
                      {coverLetterCopy.failed
                        ? 'Copy failed'
                        : coverLetterCopy.copied
                          ? 'Copied'
                          : 'Copy'}
                    </span>
                  </button>
                  {isManualExternal && onOpenDetails && (
                    <button
                      type="button"
                      onClick={() => onOpenDetails(app)}
                      className="inline-flex items-center gap-1 rounded-card border border-hairline bg-surface-raised px-2 py-1 text-xs font-medium text-primary-700 dark:text-primary-300 transition-colors hov-surface cursor-pointer"
                    >
                      <Pencil className="w-3 h-3" aria-hidden="true" />
                      <span>Edit</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Actions */}
        <div className="pt-3 border-t border-hairline flex flex-col gap-2">
          {isInterviewing && (
            <button type="button"
              onClick={() => onPrepareAI(app)}
              className="app-btn-primary app-btn-sm w-full flex items-center justify-center gap-2 active:scale-[0.98]"
            >
              <Sparkles className="w-3.5 h-3.5" />
              Prepare with AI Coach
            </button>
          )}
          {isInterviewing && formattedInterviewDate && (
            <CalendarExportActions application={app} compact className="pt-0.5" />
          )}
          {isOffered && (
            <div className="flex gap-2">
              <button type="button"
                onClick={() => onOfferDecision?.(app, 'accepted')}
                disabled={statusPending}
                aria-busy={statusPending}
                className="flex-1 text-caption font-semibold py-2 rounded-card border border-success/40 text-success-ink hover:bg-success/10 transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
              >
                Accept
              </button>
              <button type="button"
                onClick={() => onOfferDecision?.(app, 'declined')}
                disabled={statusPending}
                aria-busy={statusPending}
                className="flex-1 text-caption font-semibold py-2 rounded-card border border-hairline text-ink-muted hov-surface transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
              >
                Decline
              </button>
            </div>
          )}

          {isCanonicalExternal && (
            <div className="space-y-2">
              {app.apply_url && app.job_is_active !== false && (
                <a
                  href={app.apply_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-caption font-semibold text-primary-700 hover:underline dark:text-primary-300"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                  Apply on Company Site{' '}
                  <span className="sr-only">for {controlScope}</span>
                </a>
              )}
              <FormField
                as="select"
                label={
                  <>
                    Status{' '}
                    <span className="sr-only">for {controlScope}</span>
                  </>
                }
                labelClassName="app-label mb-1 block"
                value={EXTERNAL_STATUS_OPTIONS.some((opt) => opt.value === app.status) ? app.status : 'in_progress'}
                disabled={statusPending}
                onChange={(event) => onExternalStatusChange?.(app, event.target.value)}
                className="app-input-sm w-full"
              >
                {EXTERNAL_STATUS_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </FormField>
              <div>
                <FormField
                  as="textarea"
                  label={
                    <>
                      Notes{' '}
                      <span className="sr-only">for {controlScope}</span>
                    </>
                  }
                  labelClassName="app-label mb-1 block"
                  value={notesDraft}
                  onChange={(event) => setNotesDraft(event.target.value)}
                  rows={2}
                  className="app-input-sm w-full"
                  placeholder="Recruiter, referral, next step..."
                />
                <button
                  type="button"
                  onClick={() => onSaveNotes?.(app, notesDraft)}
                  disabled={statusPending || notesDraft === (app.notes || '')}
                  className="mt-1.5 text-caption font-semibold text-primary-700 hover:underline disabled:opacity-50 dark:text-primary-300"
                >
                  Save notes{' '}
                  <span className="sr-only">for {controlScope}</span>
                </button>
              </div>
            </div>
          )}

          {onStageChange && !isCanonicalExternal && (
            <select
              aria-label={`Stage for ${roleTitle}`}
              value={stageSelectValue}
              disabled={statusPending}
              onChange={(e) => {
                const next = e.target.value
                if (next && next !== stageSelectValue) {
                  onStageChange(app, next)
                }
              }}
              className="w-full rounded-card border border-hairline bg-surface-sunken px-2.5 py-1.5 text-caption text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {stageSelectValue === 'accepted' && <option value="accepted">Closed (Accepted)</option>}
              {stageSelectValue === 'declined' && <option value="declined">Closed (Declined)</option>}
              {STAGE_OPTIONS.map((opt) => (
                <option
                  key={opt.value}
                  value={opt.value}
                  disabled={opt.value === 'withdrawn' && isTerminalForWithdraw}
                >
                  {opt.label}
                </option>
              ))}
            </select>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            {onOpenDetails && !isCanonicalExternal && (
              <button
                type="button"
                onClick={() => onOpenDetails(app)}
                className="rounded-card border border-hairline bg-surface-sunken px-2.5 py-1 text-caption font-medium text-ink transition-colors hov-surface cursor-pointer"
              >
                Details &amp; Notes
              </button>
            )}
            {canWithdraw && !isCanonicalExternal && (
              <button
                type="button"
                onClick={() => onWithdraw?.(app)}
                disabled={statusPending}
                aria-busy={statusPending}
                className="text-caption font-medium text-ink-subtle hover:text-error-ink transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
              >
                Withdraw
              </button>
            )}
            {hasJobId && (
              <Link
                to={`/job/${app.job_id}`}
                className="ml-auto inline-flex items-center gap-1 text-caption text-primary-700 dark:text-primary-300 hover:underline font-medium transition-colors"
              >
                View Details <ArrowRight className="w-3 h-3" aria-hidden="true" />
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>
  )
})

/**
 * Presentational five-lane application board.
 *
 * Owns the lane config, the status→lane mapping and the card/empty/skeleton
 * presentation. It performs no fetching and no writes: the page passes the
 * already-loaded applications plus the callbacks it should invoke.
 */
const ApplicationTracker = memo(function ApplicationTracker({
  applications = EMPTY_APPLICATIONS,
  loading = false,
  pendingStatusIds,
  onOfferDecision,
  onWithdraw,
  onStageChange,
  onOpenDetails,
  onExternalStatusChange,
  onSaveNotes,
  onPrepareAI,
}) {
  const grouped = useMemo(() => groupApplicationsByLane(applications), [applications])
  const pending = pendingStatusIds ?? EMPTY_PENDING_IDS
  const roleTitleCounts = useMemo(
    () =>
      applications.reduce((counts, app) => {
        const title = getRoleTitle(app)
        counts.set(title, (counts.get(title) || 0) + 1)
        return counts
      }, new Map()),
    [applications]
  )

  return (
    <div className="overflow-x-auto pb-2">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-6">
        {LANES.map((lane) => (
          <section
            key={lane.id}
            aria-label={lane.label}
            aria-busy={loading}
            className="flex flex-col gap-3"
          >
            {/* Column Header */}
            <div className="flex items-center justify-between pb-3 border-b border-hairline">
              <Heading level={2} className="font-semibold text-caption text-ink flex items-center gap-2">
                <span className={`w-2 h-2 rounded-pill ${lane.dotClass}`} />
                {lane.label}
              </Heading>
              <StatusBadge
                size="sm"
                tone={lane.tone}
                label={loading ? '—' : grouped[lane.id].length}
              />
            </div>

            {/* Cards */}
            <div className="flex flex-col gap-3">
              {loading ? (
                [0, 1, 2].map((i) => <SkeletonCard key={i} />)
              ) : grouped[lane.id].length === 0 ? (
                <EmptyLaneCard lane={lane} />
              ) : (
                grouped[lane.id].map((app, idx) => (
                  <ApplicationCard
                    key={app.application_id ?? app.id ?? idx}
                    app={app}
                    laneId={lane.id}
                    index={idx}
                    isDuplicateRoleTitle={(roleTitleCounts.get(getRoleTitle(app)) || 0) > 1}
                    onPrepareAI={onPrepareAI}
                    onOfferDecision={onOfferDecision}
                    onWithdraw={onWithdraw}
                    onStageChange={onStageChange}
                    onOpenDetails={onOpenDetails}
                    onExternalStatusChange={onExternalStatusChange}
                    onSaveNotes={onSaveNotes}
                    statusPending={pending.has(app.application_id)}
                  />
                ))
              )}
            </div>
          </section>
        ))}
      </div>
    </div>
  )
})

export default ApplicationTracker
