import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { motion } from 'framer-motion'
import {
  Briefcase, Calendar, CheckCircle, XCircle,
  Send, PartyPopper, ChevronRight, BrainCircuit,
  Zap, User, TrendingUp, AlertTriangle
} from 'lucide-react'
import api from '../../../shared/api/api'
import { Link, useNavigate } from 'react-router-dom'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import EmptyState from '../../../shared/components/EmptyState'
import { getApiError } from '../../../shared/utils/apiError'
import ApplicationTracker, {
  groupApplicationsByLane,
  mapStatusToColumn,
} from '../components/ApplicationTracker'

export default function MyApplicationsPage() {
  const toast = useToast()
  const navigate = useNavigate()
  const [applications, setApplications] = useState([])
  const [loading, setLoading] = useState(true)
  // Set only when the list read itself failed. It hides the kanban, activity
  // and summary (which would otherwise read as a genuinely empty account) and
  // is the single channel for that failure — no toast duplicates it.
  const [loadError, setLoadError] = useState('')
  // One in-flight status change per application. Accept then Decline used to
  // fire two PATCHes and leave the card in whichever lane answered last; the
  // ref is the synchronous guard, the Set drives the disabled buttons.
  const [pendingStatusIds, setPendingStatusIds] = useState(() => new Set())
  const pendingStatusRef = useRef(new Set())

  // Stable across renders: the mount read and the Retry / status-change
  // refreshes all share one loader, so it can be an honest effect dependency.
  const fetchApplications = useCallback(async () => {
    try {
      setLoading(true)
      setLoadError('')
      const res = await api.get('/api/student/applications/jobs')
      const data = Array.isArray(res.data) ? res.data : (res.data?.applications || res.data?.jobs || [])
      setApplications(data)
    } catch (err) {
      console.error('Failed to load applications:', err)
      // The inline role="alert" card below is the only channel for this
      // failure; the list is not cleared into an empty state, it is hidden.
      setLoadError(getApiError(err, 'Failed to load applications. Please try again.'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchApplications()
  }, [fetchApplications])

  // Same lane buckets the tracker renders, reused for the summary and the
  // upcoming-interviews rail so the counts can never disagree with the board.
  const grouped = useMemo(() => groupApplicationsByLane(applications), [applications])

  const recentActivity = useMemo(() => {
    return applications
      .toSorted((a, b) => {
        const dateA = new Date(a.applied_at || a.created_at || 0)
        const dateB = new Date(b.applied_at || b.created_at || 0)
        return dateB - dateA
      })
      .slice(0, 5)
      .map(app => {
        const col = mapStatusToColumn(app.status)
        const status = String(app.status || '').toLowerCase()
        const icons = { applied: Send, interviewing: Calendar, offered: PartyPopper, rejected: XCircle, closed: status === 'accepted' ? CheckCircle : XCircle }
        const colors = {
          applied: 'bg-blue-100 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400',
          interviewing: 'bg-blue-100 text-blue-600 dark:bg-blue-900/30 dark:text-blue-400',
          offered: 'bg-emerald-100 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400',
          rejected: 'bg-rose-100 text-rose-600 dark:bg-rose-900/30 dark:text-rose-400',
          closed: status === 'accepted'
            ? 'bg-emerald-100 text-emerald-600 dark:bg-emerald-900/30 dark:text-emerald-400'
            : 'bg-surface-sunken text-ink-muted',
        }
        const descriptions = {
          applied: `Applied to ${app.job_title || 'a role'} at ${app.company || 'a company'}`,
          interviewing: `Interview stage with ${app.company || 'a company'}`,
          offered: `Offer received from ${app.company || 'a company'}`,
          rejected: `Application to ${app.company || 'a company'} not selected`,
          closed: status === 'accepted'
            ? `Offer accepted at ${app.company || 'a company'}`
            : `Application to ${app.company || 'a company'} withdrawn`,
        }
        const date = app.applied_at || app.created_at
        const timeStr = date ? new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : ''
        return { ...app, col, Icon: icons[col], colorClass: colors[col], description: descriptions[col], timeStr }
      })
  }, [applications])

  const upcomingInterviews = useMemo(() => grouped.interviewing.slice(0, 3), [grouped])

  function handlePrepareAI(app) {
    toast.info(`Opening AI Coach to prepare for ${app.job_title || 'your interview'}...`)
    navigate('/dashboard/interview')
  }

  const handleUpdateStatus = async (appId, newStatus) => {
    if (pendingStatusRef.current.has(appId)) return
    pendingStatusRef.current.add(appId)
    setPendingStatusIds(new Set(pendingStatusRef.current))
    try {
      await api.patch(`/api/student/applications/${appId}/status`, { status: newStatus })
      toast.success(`Application status updated successfully.`)
      fetchApplications()
    } catch (err) {
      console.error(err)
      toast.error(getApiError(err, 'Failed to update status. Please try again.'))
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
        <motion.div
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="mb-8"
        >
          <p className="eyebrow mb-2">Applications</p>
          <h1 className="app-page-title">
            My Applications
          </h1>
          <p className="app-page-subtitle">
            Track your job application progress and upcoming interviews.
          </p>
        </motion.div>

        {/* List read failed: one inline alert with retry; no kanban, activity
            or summary may render as if the account were empty. */}
        {loadError && (
          <div
            role="alert"
            className="mb-6 flex flex-col gap-3 rounded-card border border-red-200 bg-red-50 p-4 text-caption text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300 sm:flex-row sm:items-center sm:justify-between"
          >
            <span className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                <span className="block font-semibold">Could not load your applications</span>
                <span className="mt-0.5 block">{loadError}</span>
              </span>
            </span>
            <button
              type="button"
              onClick={fetchApplications}
              className="app-btn-secondary app-btn-sm shrink-0"
            >
              Retry
            </button>
          </div>
        )}

        {/* Main 70/30 Layout */}
        {!loadError && (
        <div className="flex flex-col lg:flex-row gap-6">

          {/* === LEFT: Main Kanban Pane (70%) === */}
          <div className="w-full lg:w-[70%] flex flex-col gap-8">

            {/* Kanban Board */}
            <ApplicationTracker
              applications={applications}
              loading={loading}
              pendingStatusIds={pendingStatusIds}
              onStatusChange={handleUpdateStatus}
              onPrepareAI={handlePrepareAI}
            />

            {/* Recent Activity */}
            <div>
              <h3 className="app-section-title mb-4">
                Recent Activity
              </h3>
              <div className="surface-card overflow-hidden">
                {loading ? (
                  <div className="divide-y divide-hairline">
                    {[0, 1, 2].map(i => (
                      <div key={i} className="p-4 flex items-center gap-4 animate-pulse">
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
                            <div className={`w-8 h-8 rounded-pill flex items-center justify-center flex-shrink-0 ${item.colorClass}`}>
                              <item.Icon className="w-4 h-4" />
                            </div>
                            <div>
                              <p className="text-caption text-ink">{item.description}</p>
                              {item.timeStr && (
                                <p className="text-caption text-ink-subtle">{item.timeStr}</p>
                              )}
                            </div>
                          </div>
                          {item.job_id && <ChevronRight className="w-4 h-4 text-ink-subtle flex-shrink-0" />}
                        </>
                      )
                      return (
                        <motion.li
                          key={item.id || idx}
                          initial={{ opacity: 0, x: -10 }}
                          animate={{ opacity: 1, x: 0 }}
                          transition={{ delay: idx * 0.05 }}
                          className="p-4 hov-surface transition-colors flex items-center justify-between"
                        >
                          {item.job_id ? (
                            <Link to={`/job/${item.job_id}`} className="flex items-center justify-between w-full">
                              {rowContent}
                            </Link>
                          ) : (
                            rowContent
                          )}
                        </motion.li>
                      )
                    })}
                  </ul>
                )}
              </div>
            </div>

          </div>

          {/* RIGHT: Sidebar (30%) — sticky rail on lg+ (static below lg where the layout stacks) */}
          <aside className="w-full lg:w-[30%] flex flex-col gap-5 lg:sticky lg:top-6 self-start">

            {/* Upcoming Interviews */}
            <motion.div
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.4, delay: 0.1 }}
              className="surface-card p-5"
            >
              <h3 className="font-semibold text-ink mb-4 flex items-center gap-2">
                <Calendar className="w-4 h-4 text-blue-500" />
                Upcoming Interviews
              </h3>
              {loading ? (
                <div className="space-y-4 animate-pulse">
                  {[0, 1].map(i => (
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
                    <li key={app.id || idx} className="flex gap-3 items-start">
                      <div className="w-10 h-10 rounded-card bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-700 flex items-center justify-center flex-shrink-0">
                        <Calendar className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                      </div>
                      <div className="min-w-0">
                        <h4 className="text-caption font-semibold text-ink truncate">
                          {app.job_title || app.title}
                        </h4>
                        <p className="text-caption text-ink-muted truncate">
                          {app.company}
                          {app.interview_date && ` • ${new Date(app.interview_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`}
                        </p>
                        <button type="button"
                          onClick={() => handlePrepareAI(app)}
                          className="text-caption text-blue-600 dark:text-blue-400 hover:underline mt-1 inline-block font-medium"
                        >
                          Prepare with AI Coach
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </motion.div>

            {/* AI Coach Activity / Recommended Actions */}
            <motion.div
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.4, delay: 0.2 }}
              className="surface-card p-5"
            >
              <h3 className="font-semibold text-ink mb-4 flex items-center gap-2">
                <Zap className="w-4 h-4 text-yellow-500" />
                Recommended Actions
              </h3>
              <ul className="space-y-2">
                {[
                  { Icon: BrainCircuit, label: 'Practice for technical round', color: 'text-yellow-500', to: '/dashboard/interview' },
                  { Icon: User, label: 'Finish your profile', color: 'text-blue-500', to: '/student/profile' },
                  { Icon: TrendingUp, label: 'Review job recommendations', color: 'text-emerald-500', to: '/jobs' },
                ].map(({ Icon, label, color, to }, idx) => (
                  <li
                    key={idx}
 className="p-0 border border-hairline rounded-card hov-surface cursor-pointer transition-colors group"
                  >
                    <Link to={to} className="flex items-center justify-between p-3 w-full h-full">
                      <div className="flex items-center gap-3">
                        <Icon className={`w-4 h-4 ${color}`} />
                        <span className="text-caption text-ink-muted">{label}</span>
                      </div>
                      <ChevronRight className="w-4 h-4 text-ink-subtle group-hover:translate-x-0.5 transition-transform" />
                    </Link>
                  </li>
                ))}
              </ul>
            </motion.div>

            {/* Quick stats */}
            <motion.div
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.4, delay: 0.3 }}
              className="rounded-panel bg-primary-800 p-5 shadow-soft-sm text-white"
            >
              <h3 className="font-semibold mb-3 flex items-center gap-2">
                <Briefcase className="w-4 h-4" /> Application Summary
              </h3>
              {loading ? (
                <div className="space-y-2 animate-pulse">
                  {[0, 1, 2].map(i => <div key={i} className="h-4 bg-primary-700/50 rounded-card" />)}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  {[
                    { label: 'Total', val: applications.length, color: 'text-blue-100' },
                    { label: 'Interviewing', val: grouped.interviewing.length, color: 'text-blue-200' },
                    { label: 'Offered', val: grouped.offered.length, color: 'text-emerald-300' },
                    { label: 'Accepted', val: grouped.closed.filter((app) => String(app.status).toLowerCase() === 'accepted').length, color: 'text-emerald-200' },
                    { label: 'Rejected', val: grouped.rejected.length, color: 'text-rose-300' },
                    { label: 'Withdrawn', val: grouped.closed.filter((app) => String(app.status).toLowerCase() === 'withdrawn').length, color: 'text-white/60' },
                  ].map(({ label, val, color }) => (
                    <div key={label} className="bg-primary-700/50 rounded-card p-3">
                      <p className={`text-title-lg font-bold ${color}`}>{val}</p>
                      <p className="text-caption text-white/70">{label}</p>
                    </div>
                  ))}
                </div>
              )}
            </motion.div>
          </aside>
        </div>
        )}
      </div>
    </div>
  )
}
