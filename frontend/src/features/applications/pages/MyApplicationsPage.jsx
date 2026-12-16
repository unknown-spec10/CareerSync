import { useState, useMemo, useRef } from 'react'
import {
  Briefcase,
  Calendar,
  CheckCircle,
  XCircle,
  Send,
  PartyPopper,
  ChevronRight,
  BrainCircuit,
  Zap,
  User,
  TrendingUp,
} from 'lucide-react'
import api from '../../../shared/api/api'
import { Link, useNavigate } from 'react-router-dom'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import EmptyState from '../../../shared/components/EmptyState'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import { getApiError } from '../../../shared/utils/apiError'
import {
  useCachedQuery,
  invalidate,
  CACHE_KEYS,
} from '../../../shared/hooks/useCachedQuery'
import { loadApplications } from '../../../shared/api/queries'
import ApplicationTracker, {
  groupApplicationsByLane,
  mapStatusToColumn,
} from '../components/ApplicationTracker'

export default function MyApplicationsPage() {
  const toast = useToast()
  const navigate = useNavigate()
  // The board is one of five consumers of the shared applications read. It
  // keeps its own derived data (lanes, activity, summary) and its own error
  // card, but the fetch and the cache belong to `shared/api/queries.js`, so a
  // status write here invalidates the entry the bell, the job board and the
  // dashboard also render.
  const {
    data: applicationsData,
    error: applicationsError,
    loading,
    refetch: refetchApplications,
  } = useCachedQuery(CACHE_KEYS.applications, loadApplications)

  const applications = useMemo(() => applicationsData ?? [], [applicationsData])
  // Set only when the list read itself failed. Before anything has loaded it is
  // the whole body (zeroed lanes would read as a genuinely empty account); when
  // a background re-read fails, the last successful list is still render-worthy
  // and stays on screen with this failure as a banner above it.
  const loadError = applicationsError
    ? getApiError(
        applicationsError,
        'Failed to load applications. Please try again.',
      )
    : ''
  const hasLoadedApplications = applicationsData !== undefined
  const firstLoadFailed = Boolean(loadError) && !hasLoadedApplications
  // One in-flight status change per application. Accept then Decline used to
  // fire two PATCHes and leave the card in whichever lane answered last; the
  // ref is the synchronous guard, the Set drives the disabled buttons.
  const [pendingStatusIds, setPendingStatusIds] = useState(() => new Set())
  const pendingStatusRef = useRef(new Set())
  const [withdrawTarget, setWithdrawTarget] = useState(null)
  const isWithdrawing = Boolean(
    withdrawTarget && pendingStatusIds.has(withdrawTarget.application_id),
  )
  const [offerDecisionTarget, setOfferDecisionTarget] = useState(null)
  const isSubmittingOfferDecision = Boolean(
    offerDecisionTarget &&
    pendingStatusIds.has(offerDecisionTarget.app.application_id),
  )

  // Same lane buckets the tracker renders, reused for the summary and the
  // upcoming-interviews rail so the counts can never disagree with the board.
  const grouped = useMemo(
    () => groupApplicationsByLane(applications),
    [applications],
  )

  const recentActivity = useMemo(() => {
    return applications
      .toSorted((a, b) => {
        const dateA = new Date(a.applied_at || a.created_at || 0)
        const dateB = new Date(b.applied_at || b.created_at || 0)
        return dateB - dateA
      })
      .slice(0, 5)
      .map((app) => {
        const col = mapStatusToColumn(app.status)
        const status = String(app.status || '').toLowerCase()
        const icons = {
          applied: Send,
          interviewing: Calendar,
          offered: PartyPopper,
          rejected: XCircle,
          closed: status === 'accepted' ? CheckCircle : XCircle,
        }
        const colors = {
          applied: 'bg-primary-500/10 text-primary-700 dark:text-primary-300',
          interviewing:
            'bg-primary-500/10 text-primary-700 dark:text-primary-300',
          offered: 'bg-success/10 text-success-ink',
          rejected: 'bg-error/10 text-error-ink',
          closed:
            status === 'accepted'
              ? 'bg-success/10 text-success-ink'
              : 'bg-surface-sunken text-ink-muted',
        }
        const descriptions = {
          applied: `Applied to ${app.job_title || 'a role'} at ${app.company || 'a company'}`,
          interviewing: `Interview stage with ${app.company || 'a company'}`,
          offered: `Offer received from ${app.company || 'a company'}`,
          rejected: `Application to ${app.company || 'a company'} not selected`,
          closed:
            status === 'accepted'
              ? `Offer accepted at ${app.company || 'a company'}`
              : status === 'declined'
                ? `Offer declined at ${app.company || 'a company'}`
                : `Application to ${app.company || 'a company'} withdrawn`,
        }
        const date = app.applied_at || app.created_at
        const timeStr = date
          ? new Date(date).toLocaleDateString('en-US', {
              month: 'short',
              day: 'numeric',
            })
          : ''
        return {
          ...app,
          col,
          Icon: icons[col],
          colorClass: colors[col],
          description: descriptions[col],
          timeStr,
        }
      })
  }, [applications])

  const upcomingInterviews = useMemo(
    () => grouped.interviewing.slice(0, 3),
    [grouped],
  )

  function handlePrepareAI(app) {
    toast.info(
      `Opening AI Coach to prepare for ${app.job_title || 'your interview'}...`,
    )
    navigate(
      app.job_id
        ? `/dashboard/interview?job=${app.job_id}`
        : '/dashboard/interview',
    )
  }

  const handleConfirmWithdraw = async () => {
    if (!withdrawTarget) return
    try {
      await handleUpdateStatus(withdrawTarget.application_id, 'withdrawn')
    } finally {
      setWithdrawTarget(null)
    }
  }

  const handleConfirmOfferDecision = async () => {
    if (!offerDecisionTarget) return
    try {
      await handleUpdateStatus(
        offerDecisionTarget.app.application_id,
        offerDecisionTarget.status,
      )
    } finally {
      setOfferDecisionTarget(null)
    }
  }

  const handleUpdateStatus = async (appId, newStatus) => {
    if (pendingStatusRef.current.has(appId)) return
    pendingStatusRef.current.add(appId)
    setPendingStatusIds(new Set(pendingStatusRef.current))
    try {
      // The route declares `status: str = Body(...)`, i.e. a bare JSON string.
      // Sending `{ status: ... }` answered 422 and silently broke Accept/Decline.
      await api.patch(`/api/student/applications/${appId}/status`, newStatus)
      toast.success(`Application status updated successfully.`)
      // The board is not the only reader: the layout bell, the job board's
      // Applied badges and the dashboard stats render the same entry. Drop it
      // and re-read once, so every consumer sees the new status.
      invalidate(CACHE_KEYS.applications)
      await refetchApplications()
    } catch (err) {
      console.error(err)
      toast.error(
        getApiError(err, 'Failed to update status. Please try again.'),
      )
    } finally {
      pendingStatusRef.current.delete(appId)
      setPendingStatusIds(new Set(pendingStatusRef.current))
    }
  }

  return (
    <div className="min-h-screen bg-canvas text-ink font-body">
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />

      <div className="max-w-screen-xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Page Header */}
        <div className="mb-8">
          <p className="eyebrow mb-2">Applications</p>
          <h1 className="app-page-title">My Applications</h1>
          <p className="app-page-subtitle">
            Track your job application progress and upcoming interviews.
          </p>
        </div>

        {/* List read failed. A first-load failure is the only body content; a
            failed background re-read keeps the last successful board and only
            adds this banner above it. One inline channel either way — no toast
            duplicates it. */}
        {loadError && (
          <ErrorNotice
            className="mb-6"
            title={
              firstLoadFailed
                ? 'Could not load your applications'
                : 'Could not refresh your applications'
            }
            onRetry={() => refetchApplications()}
          >
            <>
              {loadError}
              {!firstLoadFailed && (
                <span className="mt-0.5 block">
                  Showing what loaded successfully before the refresh.
                </span>
              )}
            </>
          </ErrorNotice>
        )}

        {/* Main 70/30 Layout */}
        {!firstLoadFailed && (
          <div className="flex flex-col gap-6">
            {/* === LEFT: Main Kanban Pane (70%) === */}
            <div className="flex w-full flex-col gap-8">
              {/* Kanban Board */}
              <ApplicationTracker
                applications={applications}
                loading={loading}
                pendingStatusIds={pendingStatusIds}
                onOfferDecision={(app, status) =>
                  setOfferDecisionTarget({ app, status })
                }
                onWithdraw={setWithdrawTarget}
                onPrepareAI={handlePrepareAI}
              />

              {/* Recent Activity */}
              <div>
                <h3 className="app-section-title mb-4">Recent Activity</h3>
                <div className="surface-card overflow-hidden">
                  {loading ? (
                    <div className="divide-y divide-hairline">
                      {[0, 1, 2].map((i) => (
                        <div
                          key={i}
                          className="p-4 flex items-center gap-4 animate-pulse"
                        >
                          <div className="w-8 h-8 rounded-pill bg-surface-sunken" />
                          <div className="flex-1 space-y-2">
                            <div className="h-3 bg-surface-sunken rounded-card w-3/4" />
                            <div className="h-3 bg-surface-sunken rounded-card w-1/3" />
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : recentActivity.length === 0 ? (
                    <EmptyState
                      icon={TrendingUp}
                      title="No activity yet. Start applying!"
                      className="p-8 text-center text-ink-subtle"
                      iconClassName="w-10 h-10 mx-auto mb-3 opacity-40"
                      titleClassName=""
                    />
                  ) : (
                    <ul className="divide-y divide-hairline">
                      {recentActivity.map((item, idx) => {
                        const rowContent = (
                          <>
                            <div className="flex items-center gap-4">
                              <div
                                className={`w-8 h-8 rounded-pill flex items-center justify-center flex-shrink-0 ${item.colorClass}`}
                              >
                                <item.Icon className="w-4 h-4" />
                              </div>
                              <div>
                                <p className="text-caption text-ink">
                                  {item.description}
                                </p>
                                {item.timeStr && (
                                  <p className="text-caption text-ink-subtle">
                                    {item.timeStr}
                                  </p>
                                )}
                              </div>
                            </div>
                            {item.job_id && (
                              <ChevronRight className="w-4 h-4 text-ink-subtle flex-shrink-0" />
                            )}
                          </>
                        )
                        return (
                          <li
                            key={item.id || idx}
                            className="app-reveal p-4 hov-surface transition-colors flex items-center justify-between"
                            style={{ '--reveal-delay': `${idx * 50}ms` }}
                          >
                            {item.job_id ? (
                              <Link
                                to={`/job/${item.job_id}`}
                                className="flex items-center justify-between w-full"
                              >
                                {rowContent}
                              </Link>
                            ) : (
                              rowContent
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              </div>
            </div>

            {/* Below the board: two supporting cards side by side on md+ */}
            <aside className="grid w-full gap-5 md:grid-cols-2">
              {/* Upcoming Interviews */}
              <div
                className="app-reveal surface-card p-5"
                style={{ '--reveal-delay': '100ms' }}
              >
                <h3 className="font-semibold text-ink mb-4 flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-primary-600 dark:text-primary-400" />
                  Upcoming Interviews
                </h3>
                {loading ? (
                  <div className="space-y-4 animate-pulse">
                    {[0, 1].map((i) => (
                      <div key={i} className="flex gap-3">
                        <div className="w-10 h-10 rounded-card bg-surface-sunken flex-shrink-0" />
                        <div className="flex-1 space-y-2">
                          <div className="h-3 bg-surface-sunken rounded-card w-3/4" />
                          <div className="h-3 bg-surface-sunken rounded-card w-1/2" />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : upcomingInterviews.length === 0 ? (
                  <EmptyState
                    icon={Calendar}
                    title="No upcoming interviews"
                    className="text-center py-6"
                    iconClassName="w-10 h-10 mx-auto mb-2 text-ink-subtle"
                    titleClassName="text-caption text-ink-subtle"
                  />
                ) : (
                  <ul className="space-y-4">
                    {upcomingInterviews.map((app, idx) => (
                      <li
                        key={app.id || idx}
                        className="flex gap-3 items-start"
                      >
                        <div className="w-10 h-10 rounded-card bg-primary-500/10 border border-primary-500/25 flex items-center justify-center flex-shrink-0">
                          <Calendar className="w-5 h-5 text-primary-600 dark:text-primary-400" />
                        </div>
                        <div className="min-w-0">
                          <h4 className="text-caption font-semibold text-ink truncate">
                            {app.job_title || app.title}
                          </h4>
                          <p className="text-caption text-ink-muted truncate">
                            {app.company}
                            {app.interview_date &&
                              ` • ${new Date(app.interview_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`}
                          </p>
                          <button
                            type="button"
                            onClick={() => handlePrepareAI(app)}
                            className="mt-1 inline-block text-caption font-medium text-primary-700 hover:underline dark:text-primary-300"
                          >
                            Prepare with AI Coach
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* AI Coach Activity / Recommended Actions */}
              <div
                className="app-reveal surface-card p-5"
                style={{ '--reveal-delay': '200ms' }}
              >
                <h3 className="font-semibold text-ink mb-4 flex items-center gap-2">
                  <Zap className="w-4 h-4 text-primary-600 dark:text-primary-400" />
                  Recommended Actions
                </h3>
                <ul className="space-y-2">
                  {[
                    {
                      Icon: BrainCircuit,
                      label: 'Practice for technical round',
                      to: '/dashboard/interview',
                    },
                    {
                      Icon: User,
                      label: 'Finish your profile',
                      to: '/student/profile',
                    },
                    {
                      Icon: TrendingUp,
                      label: 'Review job recommendations',
                      to: '/jobs',
                    },
                  ].map(({ Icon, label, to }, idx) => (
                    <li
                      key={idx}
                      className="p-0 border border-hairline rounded-card hov-surface cursor-pointer transition-colors group"
                    >
                      <Link
                        to={to}
                        className="flex items-center justify-between p-3 w-full h-full"
                      >
                        <div className="flex items-center gap-3">
                          <Icon className="w-4 h-4 text-primary-600 dark:text-primary-400" />
                          <span className="text-caption text-ink-muted">
                            {label}
                          </span>
                        </div>
                        <ChevronRight className="w-4 h-4 text-ink-subtle group-hover:translate-x-0.5 transition-transform" />
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>

              {/* Quick stats */}
              <div
                className="app-reveal rounded-panel bg-primary-800 p-5 shadow-soft-sm text-white"
                style={{ '--reveal-delay': '300ms' }}
              >
                <h3 className="font-semibold mb-3 flex items-center gap-2">
                  <Briefcase className="w-4 h-4" /> Application Summary
                </h3>
                {loading ? (
                  <div className="space-y-2 animate-pulse">
                    {[0, 1, 2].map((i) => (
                      <div
                        key={i}
                        className="h-4 bg-primary-700/50 rounded-card"
                      />
                    ))}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-3">
                    {[
                      { label: 'Total', val: applications.length },
                      {
                        label: 'Interviewing',
                        val: grouped.interviewing.length,
                      },
                      { label: 'Offered', val: grouped.offered.length },
                      {
                        label: 'Accepted',
                        val: grouped.closed.filter(
                          (app) =>
                            String(app.status).toLowerCase() === 'accepted',
                        ).length,
                      },
                      {
                        label: 'Declined',
                        val: grouped.closed.filter(
                          (app) =>
                            String(app.status).toLowerCase() === 'declined',
                        ).length,
                      },
                      { label: 'Rejected', val: grouped.rejected.length },
                      {
                        label: 'Withdrawn',
                        val: grouped.closed.filter(
                          (app) =>
                            String(app.status).toLowerCase() === 'withdrawn',
                        ).length,
                      },
                    ].map(({ label, val }) => (
                      <div
                        key={label}
                        className="bg-primary-700/50 rounded-card p-3"
                      >
                        <p className="text-title-lg font-bold text-white">
                          {val}
                        </p>
                        <p className="text-caption text-white/70">{label}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </aside>
          </div>
        )}
      </div>
      <ConfirmDialog
        isOpen={Boolean(withdrawTarget)}
        title="Withdraw application?"
        message={`Are you sure you want to withdraw your application for ${withdrawTarget?.job_title || withdrawTarget?.title || 'this role'} at ${withdrawTarget?.company || withdrawTarget?.company_name || 'this company'}? This moves the application to Closed and cannot be undone.`}
        confirmLabel="Withdraw"
        cancelLabel="Cancel"
        destructive
        loading={isWithdrawing}
        onConfirm={handleConfirmWithdraw}
        onClose={() => {
          if (!isWithdrawing) setWithdrawTarget(null)
        }}
      />
      <ConfirmDialog
        isOpen={Boolean(offerDecisionTarget)}
        title={
          offerDecisionTarget?.status === 'declined'
            ? 'Decline offer?'
            : 'Accept offer?'
        }
        message={
          offerDecisionTarget?.status === 'declined'
            ? `Are you sure you want to decline the offer for ${offerDecisionTarget?.app?.job_title || offerDecisionTarget?.app?.title || 'this role'} at ${offerDecisionTarget?.app?.company || offerDecisionTarget?.app?.company_name || 'this company'}? This moves the application to Closed as Offer declined and cannot be undone.`
            : `Are you sure you want to accept the offer for ${offerDecisionTarget?.app?.job_title || offerDecisionTarget?.app?.title || 'this role'} at ${offerDecisionTarget?.app?.company || offerDecisionTarget?.app?.company_name || 'this company'}? This moves the application to Closed as Accepted and cannot be undone.`
        }
        confirmLabel={
          offerDecisionTarget?.status === 'declined'
            ? 'Decline offer'
            : 'Accept offer'
        }
        cancelLabel="Cancel"
        destructive={offerDecisionTarget?.status === 'declined'}
        loading={isSubmittingOfferDecision}
        onConfirm={handleConfirmOfferDecision}
        onClose={() => {
          if (!isSubmittingOfferDecision) setOfferDecisionTarget(null)
        }}
      />
    </div>
  )
}
