import { motion } from 'framer-motion'
import {
  Calendar, CheckCircle, Clock, Sparkles, Send, XCircle, PartyPopper, ArrowRight,
} from 'lucide-react'
import { Link } from 'react-router-dom'

// Lane definitions. Order is the rendered column order and the order the
// status→lane mapping is applied in. Kept local: no module imports the lane or
// label tables, so they are an implementation detail of this board.
const LANES = [
  {
    id: 'applied',
    label: 'Applied',
    dotClass: 'bg-ink-subtle',
    badgeClass: 'bg-surface-sunken text-ink-muted',
    headerBorder: 'border-hairline',
    topBorder: '',
    emptyIcon: Send,
    emptyText: 'No applications yet',
  },
  {
    id: 'interviewing',
    label: 'Interviewing',
    dotClass: 'bg-blue-500',
    badgeClass: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
    headerBorder: 'border-blue-200 dark:border-blue-800',
    topBorder: 'border-t-4 border-t-blue-500',
    emptyIcon: Calendar,
    emptyText: 'No active interviews',
  },
  {
    id: 'offered',
    label: 'Offered',
    dotClass: 'bg-emerald-500',
    badgeClass: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
    headerBorder: 'border-emerald-200 dark:border-emerald-800',
    topBorder: 'border-t-4 border-t-emerald-500',
    emptyIcon: PartyPopper,
    emptyText: 'No offers yet — keep going!',
  },
  {
    id: 'rejected',
    label: 'Rejected',
    dotClass: 'bg-rose-500',
    badgeClass: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300',
    headerBorder: 'border-rose-200 dark:border-rose-800',
    topBorder: 'border-t-4 border-t-rose-500',
    emptyIcon: XCircle,
    emptyText: 'No rejections — great!',
  },
  {
    id: 'closed',
    label: 'Closed',
    dotClass: 'bg-ink-subtle',
    badgeClass: 'bg-surface-sunken text-ink-muted',
    headerBorder: 'border-hairline',
    topBorder: '',
    emptyIcon: CheckCircle,
    emptyText: 'Nothing accepted or withdrawn yet',
  },
]

// Every status the backend can store, mapped to a lane. Unknown values fall
// back to the first lane rather than being silently merged into a wrong one.
const STATUS_LABELS = {
  applied: 'Applied',
  interviewing: 'Interviewing',
  interview: 'Interviewing',
  reviewing: 'Under review',
  under_review: 'Under review',
  shortlisted: 'Shortlisted',
  offered: 'Offer received',
  rejected: 'Not selected',
  accepted: 'Accepted',
  withdrawn: 'Withdrawn',
}

export function mapStatusToColumn(status) {
  if (!status) return 'applied'
  const s = status.toLowerCase()
  if (s === 'accepted' || s === 'withdrawn') return 'closed'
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
  const Icon = lane.emptyIcon
  return (
    <div className="rounded-card border-2 border-dashed border-hairline p-6 flex flex-col items-center justify-center text-center gap-2">
      <Icon className="w-8 h-8 text-ink-subtle" />
      <p className="text-caption text-ink-subtle">{lane.emptyText}</p>
    </div>
  )
}

function ApplicationCard({ app, laneId, index, onPrepareAI, onStatusChange, statusPending }) {
  // The API returns `applied_at`; the old field names stay as fallbacks so an
  // older payload still renders a real date instead of nothing.
  const appliedAt = app.applied_at || app.applied_date || app.created_at
  const formattedDate = appliedAt
    ? new Date(appliedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    : null

  const statusLabel = STATUS_LABELS[String(app.status || '').toLowerCase()] || app.status || 'Applied'
  const isInterviewing = laneId === 'interviewing'
  const isOffered = laneId === 'offered'
  const isRejected = laneId === 'rejected'
  const isClosed = laneId === 'closed'

  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, delay: index * 0.05 }}
      className={`relative overflow-hidden surface-card p-4 transition-all duration-200 group cursor-default hover:border-hairline-strong ${
        isRejected ? 'opacity-70 dark:opacity-60' : ''
      }`}
    >
      {/* Column-specific top border accent */}
      {isInterviewing && (
        <>
          <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-blue-500 to-blue-400 rounded-t-panel" />
          <div className="absolute inset-0 bg-gradient-to-br from-blue-50/50 to-transparent dark:from-blue-900/10 pointer-events-none rounded-panel" />
        </>
      )}
      {isOffered && (
        <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-emerald-500 to-teal-400 rounded-t-panel" />
      )}
      {isRejected && (
        <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-rose-500 to-rose-400 rounded-t-panel" />
      )}

      <div className="relative z-10">
        {/* Header row */}
        <div className="flex items-start justify-between gap-2 mb-3 min-w-0">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <CompanyLogo company={app.company || app.company_name} />
            <div className="min-w-0 flex-1">
              <h4 className="font-semibold text-caption text-ink leading-tight truncate" title={app.job_title || app.title}>
                {app.job_title || app.title || 'Untitled role'}
              </h4>
              <p className="text-caption text-ink-muted truncate" title={app.company || app.company_name}>
                {app.company || app.company_name || 'Company not listed'}
              </p>
            </div>
          </div>
        </div>

        {/* Status / date info */}
        {isInterviewing && (
          <div className="flex items-center gap-1.5 text-caption text-blue-600 dark:text-blue-400 mb-3">
            <Calendar className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{statusLabel}</span>
          </div>
        )}
        {isClosed && (
          <div className="flex items-center gap-1.5 text-caption text-ink-muted mb-3">
            {String(app.status).toLowerCase() === 'accepted' ? (
              <CheckCircle className="w-3.5 h-3.5 text-emerald-500" aria-hidden="true" />
            ) : (
              <XCircle className="w-3.5 h-3.5 text-ink-subtle" aria-hidden="true" />
            )}
            <span>{statusLabel}</span>
          </div>
        )}
        {isOffered && (
          <div className="flex items-center gap-1.5 text-caption text-emerald-600 dark:text-emerald-400 mb-3">
            <PartyPopper className="w-3.5 h-3.5" />
            <span>Offer Received!</span>
          </div>
        )}
        {isRejected && (
          <div className="flex items-center gap-1.5 text-caption text-rose-500 dark:text-rose-400 mb-3">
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

        {/* Actions */}
        <div className="pt-3 border-t border-hairline">
          {isInterviewing ? (
            <button type="button"
              onClick={() => onPrepareAI(app)}
              className="app-btn-primary app-btn-sm w-full flex items-center justify-center gap-2 active:scale-[0.98]"
            >
              <Sparkles className="w-3.5 h-3.5" />
              Prepare with AI Coach
            </button>
          ) : isOffered ? (
            <div className="flex gap-2">
              <button type="button"
                onClick={() => onStatusChange(app.application_id, 'accepted')}
                disabled={statusPending}
                aria-busy={statusPending}
                className="flex-1 text-caption font-semibold py-2 rounded-card border border-emerald-500 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
              >
                Accept
              </button>
              <button type="button"
                onClick={() => onStatusChange(app.application_id, 'rejected')}
                disabled={statusPending}
                aria-busy={statusPending}
                className="flex-1 text-caption font-semibold py-2 rounded-card border border-hairline text-ink-muted hov-surface transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
              >
                Decline
              </button>
            </div>
          ) : (
            <div className="flex justify-end">
              <Link to={`/job/${app.job_id}`} className="flex items-center gap-1 text-caption text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 font-medium transition-colors">
                View Details <ArrowRight className="w-3 h-3" />
              </Link>
            </div>
          )}
        </div>
      </div>
    </motion.div>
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
  onStatusChange,
  onPrepareAI,
}) {
  const grouped = groupApplicationsByLane(applications)
  const pending = pendingStatusIds || new Set()

  return (
    <div className="overflow-x-auto pb-2">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5">
        {LANES.map((lane) => (
          <section
            key={lane.id}
            aria-label={lane.label}
            aria-busy={loading}
            className="flex flex-col gap-3"
          >
            {/* Column Header */}
            <div className={`flex items-center justify-between pb-3 border-b ${lane.headerBorder}`}>
              <h3 className="font-semibold text-caption text-ink flex items-center gap-2">
                <span className={`w-2 h-2 rounded-pill ${lane.dotClass}`} />
                {lane.label}
              </h3>
              <span className={`text-caption font-bold px-2 py-0.5 rounded-pill ${lane.badgeClass}`}>
                {loading ? '—' : grouped[lane.id].length}
              </span>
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
                    onStatusChange={onStatusChange}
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
