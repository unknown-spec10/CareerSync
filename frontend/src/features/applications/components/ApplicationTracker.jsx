import { useEffect, useState } from 'react'
import {
  Calendar, CheckCircle, Clock, Sparkles, Send, XCircle, PartyPopper, ArrowRight, FileText, ChevronDown, ChevronUp,
  Bookmark, ExternalLink,
} from 'lucide-react'
import { Link } from 'react-router-dom'
import StatusBadge from '../../../shared/components/StatusBadge'
import EmptyState from '../../../shared/components/EmptyState'

// Lane definitions. Order is the rendered column order and the order the
// status→lane mapping is applied in. Kept local: no module imports the lane or
// label tables, so they are an implementation detail of this board.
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
    <div className="flex h-10 w-10 flex-shrink-0 items-center justify-center overflow-hidden rounded-card border border-hairline bg-surface-sunken text-caption font-bold text-ink-muted">
      {initials || '?'}
    </div>
  )
}

function SkeletonCard() {
  return (
    <div className="surface-card p-4 animate-pulse">
      <div className="flex items-start gap-3 mb-3">
        <div className="w-10 h-10 rounded-card bg-surface-sunken flex-shrink-0" />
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
  { value: 'interviewing', label: 'Interviewing' },
  { value: 'offered', label: 'Offer received' },
  { value: 'rejected', label: 'Not selected' },
  { value: 'withdrawn', label: 'Withdrawn' },
]

function ApplicationCard({
  app,
  laneId,
  index,
  onPrepareAI,
  onOfferDecision,
  onWithdraw,
  onExternalStatusChange,
  onSaveNotes,
  statusPending,
}) {
  const [showCoverLetter, setShowCoverLetter] = useState(false)
  const [notesDraft, setNotesDraft] = useState(app.notes || '')
  const isExternal = app.source_type === 'external'
  useEffect(() => {
    setNotesDraft(app.notes || '')
  }, [app.notes])
  // The API returns `applied_at`; the old field names stay as fallbacks so an
  // older payload still renders a real date instead of nothing.
  const appliedAt = app.applied_at || app.applied_date || app.created_at
  const formattedDate = appliedAt
    ? new Date(appliedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : null

  const roleTitle = app.job_title || app.title || 'Untitled role'
  const coverLetterText = typeof app.cover_letter === 'string' ? app.cover_letter.trim() : ''
  const hasCoverLetter = Boolean(coverLetterText)
  const hasJobId = Boolean(app.job_id)
  const statusLabel = STATUS_LABELS[String(app.status || '').toLowerCase()] || app.status || 'Applied'
  const isInProgress = laneId === 'in_progress'
  const isInterviewing = laneId === 'interviewing'
  const isOffered = laneId === 'offered'
  const isRejected = laneId === 'rejected'
  const isClosed = laneId === 'closed'
  const canWithdraw = !isExternal && !isRejected && !isClosed
  const hasPrimaryAction = !isExternal && (isInterviewing || isOffered)
  const hasSecondaryRow = canWithdraw || hasJobId || isExternal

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
              <h4 className="font-semibold text-caption text-ink leading-tight line-clamp-2" title={app.job_title || app.title}>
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
              </h4>
              <p className="text-caption text-ink-muted truncate" title={app.company || app.company_name}>
                {app.company || app.company_name || 'Company not listed'}
              </p>
              {(isExternal || app.job_is_active === false) && (
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {isExternal && (
                    <span className="rounded-pill border border-primary-500/25 bg-primary-500/10 px-2 py-0.5 text-[10px] font-semibold text-primary-700 dark:text-primary-300">
                      External
                    </span>
                  )}
                  {app.job_is_active === false && (
                    <span className="rounded-pill border border-warning/25 bg-warning/10 px-2 py-0.5 text-[10px] font-semibold text-warning-ink">
                      Listing closed
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Status / date info */}
        {isInterviewing && (
          <div className="flex items-center gap-1.5 text-caption text-primary-700 dark:text-primary-300 mb-3">
            <Calendar className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{statusLabel}</span>
          </div>
        )}
        {isClosed && (
          <div className="flex items-center gap-1.5 text-caption text-ink-muted mb-3">
            {String(app.status).toLowerCase() === 'accepted' ? (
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
        {isInProgress && (
          <div className="flex items-center gap-1.5 text-caption text-primary-700 dark:text-primary-300 mb-3">
            <Bookmark className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{statusLabel}{formattedDate ? ` · ${formattedDate}` : ''}</span>
          </div>
        )}
        {laneId === 'applied' && formattedDate && (
          <div className="flex items-center gap-1.5 text-caption text-ink-muted mb-3">
            <Clock className="w-3.5 h-3.5" />
            <span>Applied {formattedDate}</span>
          </div>
        )}

        {hasCoverLetter && (
          <div className="mb-3">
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
              <p className="mt-2 rounded-card border border-hairline bg-surface-sunken p-2.5 text-caption text-ink-muted whitespace-pre-wrap break-words">
                {coverLetterText}
              </p>
            )}
          </div>
        )}

        {/* Actions */}
        {(hasPrimaryAction || hasSecondaryRow) && (
          <div className="pt-3 border-t border-hairline">
            {isExternal && (
              <div className="mb-3 space-y-2">
                {app.apply_url && app.job_is_active !== false && (
                  <a
                    href={app.apply_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-caption font-semibold text-primary-700 hover:underline dark:text-primary-300"
                  >
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    Apply on Company Site
                  </a>
                )}
                <label className="block">
                  <span className="app-label mb-1 block">Status</span>
                  <select
                    aria-label="Application status"
                    value={EXTERNAL_STATUS_OPTIONS.some((opt) => opt.value === app.status) ? app.status : 'in_progress'}
                    disabled={statusPending}
                    onChange={(event) => onExternalStatusChange?.(app, event.target.value)}
                    className="app-input-sm w-full"
                  >
                    {EXTERNAL_STATUS_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="app-label mb-1 block">Notes</span>
                  <textarea
                    aria-label="Application notes"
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
                    Save notes
                  </button>
                </label>
              </div>
            )}
            {isInterviewing && (
              <button type="button"
                onClick={() => onPrepareAI(app)}
                className="app-btn-primary app-btn-sm w-full flex items-center justify-center gap-2 active:scale-[0.98]"
              >
                <Sparkles className="w-3.5 h-3.5" />
                Prepare with AI Coach
              </button>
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
            {hasSecondaryRow && (
              <div className={`${hasPrimaryAction ? 'mt-3 ' : ''}flex items-center justify-between gap-2`}>
                {canWithdraw && (
                  <button
                    type="button"
                    onClick={() => onWithdraw?.(app)}
                    disabled={statusPending}
                    aria-busy={statusPending}
                    className="text-caption font-medium text-ink-subtle hover:text-ink-muted transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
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
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Presentational five-lane application board.
 *
 * Owns the lane config, the status→lane mapping and the card/empty/skeleton
 * presentation. It performs no fetching and no writes: the page passes the
 * already-loaded applications plus the callbacks it should invoke.
 */
export default function ApplicationTracker({
  applications = [],
  loading = false,
  pendingStatusIds,
  onOfferDecision,
  onWithdraw,
  onPrepareAI,
  onExternalStatusChange,
  onSaveNotes,
}) {
  const grouped = groupApplicationsByLane(applications)
  const pending = pendingStatusIds || new Set()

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
              <h3 className="font-semibold text-caption text-ink flex items-center gap-2">
                <span className={`w-2 h-2 rounded-pill ${lane.dotClass}`} />
                {lane.label}
              </h3>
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
                    key={app.id || idx}
                    app={app}
                    laneId={lane.id}
                    index={idx}
                    onPrepareAI={onPrepareAI}
                    onOfferDecision={onOfferDecision}
                    onWithdraw={onWithdraw}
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
}
