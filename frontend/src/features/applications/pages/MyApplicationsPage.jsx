import { useState, useMemo, useRef } from 'react'
import {
  Briefcase, Calendar, Check, CheckCircle, Copy, XCircle,
  Send, PartyPopper, ChevronRight, BrainCircuit,
  Zap, User, TrendingUp, Search, Plus, Trash2
} from 'lucide-react'
import api from '../../../shared/api/api'
import { Link, useNavigate } from 'react-router-dom'
import { useToast } from '../../../shared/hooks/useToast'
import { ToastContainer } from '../../../shared/components/Toast'
import EmptyState from '../../../shared/components/EmptyState'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import CoverLetterComposer from '../../../shared/components/CoverLetterComposer'
import Modal from '../../../shared/components/Modal'
import Heading from '../../../shared/components/Heading'
import { getApiError } from '../../../shared/utils/apiError'
import { useCachedQuery, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import { loadApplications } from '../../../shared/api/queries'
import ApplicationTracker, {
  formatCalendarDate,
  groupApplicationsByLane,
  mapStatusToColumn,
} from '../components/ApplicationTracker'
import ApplicationFormFields from '../components/ApplicationFormFields'

const SOURCE_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'internal', label: 'Internal' },
  { id: 'external', label: 'External' },
]

const EMPTY_EXTERNAL_FORM = {
  external_title: '',
  external_company: '',
  status: 'applied',
  interview_date: '',
  salary_range: '',
  external_url: '',
  student_notes: '',
  cover_letter: '',
}

function toDateInputValue(value) {
  if (!value) return ''
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value).trim())
  return match ? match[1] : ''
}

function parseInterviewTimestamp(value) {
  if (!value) return Number.POSITIVE_INFINITY
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value).trim())
  const date = match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : new Date(String(value))
  const ms = date.getTime()
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms
}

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
    ? getApiError(applicationsError, 'Failed to load applications. Please try again.')
    : ''
  const hasLoadedApplications = applicationsData !== undefined
  const firstLoadFailed = Boolean(loadError) && !hasLoadedApplications
  // One in-flight status change per application. Accept then Decline used to
  // fire two PATCHes and leave the card in whichever lane answered last; the
  // ref is the synchronous guard, the Set drives the disabled buttons.
  const [pendingStatusIds, setPendingStatusIds] = useState(() => new Set())
  const pendingStatusRef = useRef(new Set())
  const [withdrawTarget, setWithdrawTarget] = useState(null)
  const isWithdrawing = Boolean(withdrawTarget && pendingStatusIds.has(withdrawTarget.application_id))
  const [offerDecisionTarget, setOfferDecisionTarget] = useState(null)
  const isSubmittingOfferDecision = Boolean(
    offerDecisionTarget && pendingStatusIds.has(offerDecisionTarget.app.application_id)
  )

  // Client-side search and source filter for the Kanban board.
  const [searchQuery, setSearchQuery] = useState('')
  const [sourceFilter, setSourceFilter] = useState('all')

  // Add External Job modal state.
  const [addModalOpen, setAddModalOpen] = useState(false)
  const [externalForm, setExternalForm] = useState(EMPTY_EXTERNAL_FORM)
  const [creatingExternal, setCreatingExternal] = useState(false)

  // Application Details & Notes modal state.
  const [detailTarget, setDetailTarget] = useState(null)
  const [detailForm, setDetailForm] = useState(EMPTY_EXTERNAL_FORM)
  const [savingDetails, setSavingDetails] = useState(false)
  const [copiedInternalCoverLetter, setCopiedInternalCoverLetter] = useState(false)

  // Delete external application confirmation dialog state.
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deletingExternal, setDeletingExternal] = useState(false)

  const filteredApplications = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    return applications.filter((app) => {
      const isExternal = Boolean(app.is_external || app.job_id == null)
      if (sourceFilter === 'internal' && isExternal) return false
      if (sourceFilter === 'external' && !isExternal) return false
      if (!query) return true
      const title = String(app.job_title || app.title || '').toLowerCase()
      const company = String(app.company || app.company_name || '').toLowerCase()
      return title.includes(query) || company.includes(query)
    })
  }, [applications, searchQuery, sourceFilter])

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
          applied: 'bg-primary-500/10 text-primary-700 dark:text-primary-300',
          interviewing: 'bg-primary-500/10 text-primary-700 dark:text-primary-300',
          offered: 'bg-success/10 text-success-ink',
          rejected: 'bg-error/10 text-error-ink',
          closed: status === 'accepted'
            ? 'bg-success/10 text-success-ink'
            : 'bg-surface-sunken text-ink-muted',
        }
        const descriptions = {
          applied: `Applied to ${app.job_title || 'a role'} at ${app.company || 'a company'}`,
          interviewing: `Interview stage with ${app.company || 'a company'}`,
          offered: `Offer received from ${app.company || 'a company'}`,
          rejected: `Application to ${app.company || 'a company'} not selected`,
          closed: status === 'accepted'
            ? `Offer accepted at ${app.company || 'a company'}`
            : status === 'declined'
              ? `Offer declined at ${app.company || 'a company'}`
              : `Application to ${app.company || 'a company'} withdrawn`,
        }
        const date = app.applied_at || app.created_at
        const timeStr = date ? new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : ''
        const resumeLabel = typeof app.resume_label === 'string' ? app.resume_label.trim() : ''
        const resumeFilename = typeof app.resume_filename === 'string' ? app.resume_filename.trim() : ''
        const displayResume = resumeLabel || resumeFilename
        const metadataStr = [timeStr, displayResume ? `Resume: ${displayResume}` : '']
          .filter(Boolean)
          .join(' · ')
        const resumeTooltip =
          resumeFilename && resumeFilename !== displayResume ? resumeFilename : displayResume || undefined
        return {
          ...app,
          col,
          Icon: icons[col],
          colorClass: colors[col],
          description: descriptions[col],
          timeStr,
          displayResume,
          metadataStr,
          resumeTooltip,
        }
      })
  }, [applications])

  const upcomingInterviews = useMemo(() => {
    return grouped.interviewing
      .toSorted((a, b) => parseInterviewTimestamp(a.interview_date) - parseInterviewTimestamp(b.interview_date))
      .slice(0, 3)
  }, [grouped])

  function handlePrepareAI(app) {
    toast.info(`Opening AI Coach to prepare for ${app.job_title || 'your interview'}...`)
    navigate(app.job_id ? `/dashboard/interview?job=${app.job_id}` : '/dashboard/interview')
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
      await handleUpdateStatus(offerDecisionTarget.app.application_id, offerDecisionTarget.status)
    } finally {
      setOfferDecisionTarget(null)
    }
  }

  const handleStageChange = (app, nextStatus) => {
    if (nextStatus === 'withdrawn') {
      setWithdrawTarget(app)
      return
    }
    handleUpdateStatus(app.application_id, nextStatus)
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
      toast.error(getApiError(err, 'Failed to update status. Please try again.'))
    } finally {
      pendingStatusRef.current.delete(appId)
      setPendingStatusIds(new Set(pendingStatusRef.current))
    }
  }

  const handleOpenAddModal = () => {
    setExternalForm(EMPTY_EXTERNAL_FORM)
    setAddModalOpen(true)
  }

  const handleCreateExternal = async (e) => {
    e.preventDefault()
    if (creatingExternal) return
    const title = externalForm.external_title.trim()
    const company = externalForm.external_company.trim()
    if (!title || !company) {
      toast.error('Please enter both a job title and a company name.')
      return
    }

    setCreatingExternal(true)
    try {
      await api.post('/api/student/applications/external', {
        external_title: title,
        external_company: company,
        status: externalForm.status || 'applied',
        interview_date: externalForm.interview_date || null,
        salary_range: externalForm.salary_range.trim() || null,
        external_url: externalForm.external_url.trim() || null,
        student_notes: externalForm.student_notes.trim() || null,
        cover_letter: externalForm.cover_letter.trim() || null,
      })
      toast.success('External job application added.')
      setAddModalOpen(false)
      setExternalForm(EMPTY_EXTERNAL_FORM)
      invalidate(CACHE_KEYS.applications)
      await refetchApplications()
    } catch (err) {
      console.error(err)
      toast.error(getApiError(err, 'Failed to add external application. Please try again.'))
    } finally {
      setCreatingExternal(false)
    }
  }

  const handleOpenDetails = (app) => {
    const normalized = String(app.status || 'applied').toLowerCase()
    const mappedStatus =
      normalized === 'interview'
        ? 'interviewing'
        : normalized === 'reviewing'
          ? 'under_review'
          : normalized
    setDetailTarget(app)
    setCopiedInternalCoverLetter(false)
    setDetailForm({
      external_title: app.job_title || app.title || '',
      external_company: app.company || app.company_name || '',
      status: mappedStatus,
      interview_date: toDateInputValue(app.interview_date),
      salary_range: app.salary_range || '',
      external_url: app.external_url || '',
      student_notes: app.student_notes || '',
      cover_letter: app.cover_letter || '',
    })
  }

  const handleSaveDetails = async (e) => {
    e.preventDefault()
    if (!detailTarget || savingDetails) return
    const isExternal = Boolean(detailTarget.is_external || detailTarget.job_id == null)

    const currentStatus = String(detailTarget.status || 'applied').toLowerCase()
    const normalizedCurrentStatus =
      currentStatus === 'interview'
        ? 'interviewing'
        : currentStatus === 'reviewing'
          ? 'under_review'
          : currentStatus
    const payload = {
      status: detailForm.status || normalizedCurrentStatus,
      interview_date: detailForm.interview_date || null,
      salary_range: detailForm.salary_range.trim() || null,
      student_notes: detailForm.student_notes.trim() || null,
    }
    if (isExternal) {
      const title = detailForm.external_title.trim()
      const company = detailForm.external_company.trim()
      if (!title || !company) {
        toast.error('Please enter both a job title and a company name.')
        return
      }
      payload.external_title = title
      payload.external_company = company
      payload.external_url = detailForm.external_url.trim() || null
      payload.cover_letter = detailForm.cover_letter.trim() || null
    }

    setSavingDetails(true)
    try {
      await api.patch(`/api/student/applications/${detailTarget.application_id}`, payload)
      toast.success('Application details saved.')
      setDetailTarget(null)
      invalidate(CACHE_KEYS.applications)
      await refetchApplications()
    } catch (err) {
      console.error(err)
      toast.error(getApiError(err, 'Failed to save application details. Please try again.'))
    } finally {
      setSavingDetails(false)
    }
  }

  const handleConfirmDeleteExternal = async () => {
    if (!deleteTarget || deletingExternal) return
    setDeletingExternal(true)
    try {
      await api.delete(`/api/student/applications/${deleteTarget.application_id}`)
      toast.success('External application deleted.')
      setDeleteTarget(null)
      setDetailTarget(null)
      invalidate(CACHE_KEYS.applications)
      await refetchApplications()
    } catch (err) {
      console.error(err)
      toast.error(getApiError(err, 'Failed to delete external application. Please try again.'))
    } finally {
      setDeletingExternal(false)
    }
  }

  const detailIsExternal = Boolean(detailTarget && (detailTarget.is_external || detailTarget.job_id == null))
  const detailNormalizedStatus = String(detailTarget?.status || 'applied').toLowerCase()
  const detailIsTerminalForWithdraw = ['accepted', 'declined', 'rejected'].includes(detailNormalizedStatus)

  return (
    <div className="min-h-screen bg-canvas text-ink font-body">
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />

      <div className="max-w-screen-xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Page Header & Compact Toolbar */}
        <div className="mb-8 flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="eyebrow mb-2">Applications</p>
            <h1 className="app-page-title">
              My Applications
            </h1>
            <p className="app-page-subtitle">
              Track your job application progress and upcoming interviews.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Search Input */}
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-subtle"
                aria-hidden="true"
              />
              <input
                type="search"
                aria-label="Search applications"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search role or company..."
                className="w-60 rounded-card border border-hairline bg-surface-raised py-2 pl-9 pr-3 text-caption text-ink placeholder:text-ink-subtle focus:outline-none focus:ring-2 focus:ring-primary-500/40"
              />
            </div>

            {/* Segmented Source Filter */}
            <div
              role="group"
              aria-label="Filter applications by source"
              className="inline-flex rounded-card border border-hairline bg-surface-raised p-0.5"
            >
              {SOURCE_FILTERS.map(({ id, label }) => {
                const active = sourceFilter === id
                return (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSourceFilter(id)}
                    className={`rounded-card px-3 py-1.5 text-caption font-medium transition-colors cursor-pointer ${
                      active
                        ? 'bg-primary-700 text-white'
                        : 'text-ink-muted hover:text-ink'
                    }`}
                  >
                    {label}
                  </button>
                )
              })}
            </div>

            {/* Add External Job CTA */}
            <button
              type="button"
              onClick={handleOpenAddModal}
              className="app-btn-primary app-btn-sm inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add External Job
            </button>
          </div>
        </div>

        {/* List read failed. A first-load failure is the only body content; a
            failed background re-read keeps the last successful board and only
            adds this banner above it. One inline channel either way — no toast
            duplicates it. */}
        {loadError && (
          <ErrorNotice
            className="mb-6"
            title={firstLoadFailed ? 'Could not load your applications' : 'Could not refresh your applications'}
            onRetry={() => refetchApplications()}
          >
            <>
              {loadError}
              {!firstLoadFailed && (
                <span className="mt-0.5 block">Showing what loaded successfully before the refresh.</span>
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
              applications={filteredApplications}
              loading={loading}
              pendingStatusIds={pendingStatusIds}
              onOfferDecision={(app, status) => setOfferDecisionTarget({ app, status })}
              onWithdraw={setWithdrawTarget}
              onStageChange={handleStageChange}
              onOpenDetails={handleOpenDetails}
              onPrepareAI={handlePrepareAI}
            />

            {/* Recent Activity */}
            <div>
              <Heading level={2} variant="section" className="mb-4">
                Recent Activity
              </Heading>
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
                          <div className="flex items-center gap-4 min-w-0">
                            <div className={`w-8 h-8 rounded-pill flex items-center justify-center shrink-0 ${item.colorClass}`}>
                              <item.Icon className="w-4 h-4" />
                            </div>
                            <div className="min-w-0">
                              <p className="text-caption text-ink">{item.description}</p>
                              {item.metadataStr && (
                                <p
                                  className="text-caption text-ink-subtle truncate"
                                  title={item.resumeTooltip}
                                >
                                  {item.metadataStr}
                                </p>
                              )}
                            </div>
                          </div>
                          {item.job_id && <ChevronRight className="w-4 h-4 text-ink-subtle shrink-0" />}
                        </>
                      )
                      return (
                        <li
                          key={item.application_id ?? item.id ?? idx}
                          className="app-reveal p-4 hov-surface transition-colors flex items-center justify-between"
                          style={{ '--reveal-delay': `${idx * 50}ms` }}
                        >
                          {item.job_id ? (
                            <Link to={`/job/${item.job_id}`} className="flex items-center justify-between w-full">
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
            <div className="app-reveal surface-card p-5" style={{ '--reveal-delay': '100ms' }}>
              <Heading level={2} className="font-semibold text-ink mb-4 flex items-center gap-2">
                <Calendar className="w-4 h-4 text-primary-600 dark:text-primary-400" />
                Upcoming Interviews
              </Heading>
              {loading ? (
                <div className="space-y-4 animate-pulse">
                  {[0, 1].map(i => (
                    <div key={i} className="flex gap-3">
                      <div className="w-10 h-10 rounded-card bg-surface-sunken shrink-0" />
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
                  {upcomingInterviews.map((app, idx) => {
                    const interviewLabel = formatCalendarDate(app.interview_date)
                    return (
                      <li key={app.application_id ?? app.id ?? idx} className="flex gap-3 items-start">
                        <div className="w-10 h-10 rounded-card bg-primary-500/10 border border-primary-500/25 flex items-center justify-center shrink-0">
                          <Calendar className="w-5 h-5 text-primary-600 dark:text-primary-400" />
                        </div>
                        <div className="min-w-0">
                          <Heading level={3} className="text-caption font-semibold text-ink truncate">
                            {app.job_title || app.title}
                          </Heading>
                          <p className="text-caption text-ink-muted truncate">
                            {app.company}
                            {interviewLabel ? ` • ${interviewLabel}` : ''}
                          </p>
                          <button type="button"
                            onClick={() => handlePrepareAI(app)}
                            className="mt-1 inline-block text-caption font-medium text-primary-700 hover:underline dark:text-primary-300"
                          >
                            Prepare with AI Coach
                          </button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>

            {/* AI Coach Activity / Recommended Actions */}
            <div className="app-reveal surface-card p-5" style={{ '--reveal-delay': '200ms' }}>
              <Heading level={2} className="font-semibold text-ink mb-4 flex items-center gap-2">
                <Zap className="w-4 h-4 text-primary-600 dark:text-primary-400" />
                Recommended Actions
              </Heading>
              <ul className="space-y-2">
                {[
                  { Icon: BrainCircuit, label: 'Practice for technical round', to: '/dashboard/interview' },
                  { Icon: User, label: 'Finish your profile', to: '/student/profile' },
                  { Icon: TrendingUp, label: 'Review job recommendations', to: '/jobs' },
                ].map(({ Icon, label, to }, idx) => (
                  <li
                    key={idx}
                    className="p-0 border border-hairline rounded-card hov-surface cursor-pointer transition-colors group"
                  >
                    <Link to={to} className="flex items-center justify-between p-3 w-full h-full">
                      <div className="flex items-center gap-3">
                        <Icon className="w-4 h-4 text-primary-600 dark:text-primary-400" />
                        <span className="text-caption text-ink-muted">{label}</span>
                      </div>
                      <ChevronRight className="w-4 h-4 text-ink-subtle group-hover:translate-x-0.5 transition-transform" />
                    </Link>
                  </li>
                ))}
              </ul>
            </div>

            {/* Quick stats */}
            <div className="app-reveal rounded-panel bg-primary-800 p-5 shadow-soft-sm text-white" style={{ '--reveal-delay': '300ms' }}>
              <Heading level={2} className="font-semibold mb-3 flex items-center gap-2">
                <Briefcase className="w-4 h-4" /> Application Summary
              </Heading>
              {loading ? (
                <div className="space-y-2 animate-pulse">
                  {[0, 1, 2].map(i => <div key={i} className="h-4 bg-primary-700/50 rounded-card" />)}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  {[
                    { label: 'Total', val: applications.length },
                    { label: 'Interviewing', val: grouped.interviewing.length },
                    { label: 'Offered', val: grouped.offered.length },
                    { label: 'Accepted', val: grouped.closed.filter((app) => String(app.status).toLowerCase() === 'accepted').length },
                    { label: 'Declined', val: grouped.closed.filter((app) => String(app.status).toLowerCase() === 'declined').length },
                    { label: 'Rejected', val: grouped.rejected.length },
                    { label: 'Withdrawn', val: grouped.closed.filter((app) => String(app.status).toLowerCase() === 'withdrawn').length },
                  ].map(({ label, val }) => (
                    <div key={label} className="bg-primary-700/50 rounded-card p-3">
                      <p className="text-title-lg font-bold text-white">{val}</p>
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

      {/* Add External Job Modal */}
      <Modal
        isOpen={addModalOpen}
        onClose={() => {
          if (!creatingExternal) setAddModalOpen(false)
        }}
        title="Add External Job"
        size="md"
        className="!max-w-[660px]"
        closeOnOverlayClick={!creatingExternal}
        footer={
          <div className="flex items-center justify-end gap-3">
            <button
              type="button"
              disabled={creatingExternal}
              onClick={() => setAddModalOpen(false)}
              className="app-btn-secondary app-btn-sm cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="add-external-job-form"
              disabled={creatingExternal}
              className="app-btn-primary app-btn-sm cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
            >
              {creatingExternal ? 'Adding...' : 'Add Application'}
            </button>
          </div>
        }
      >
<<<<<<< HEAD
        <ApplicationFormFields
          formId="add-external-job-form"
          idPrefix="ext"
          values={externalForm}
          onFieldChange={(field, value) => setExternalForm((prev) => ({ ...prev, [field]: value }))}
          onSubmit={handleCreateExternal}
          showExternalFields
          placeholders={{
            title: 'e.g. Software Engineer',
            company: 'e.g. Stripe',
            notes: 'Interview prep topics, recruiter contact, or key requirements...',
          }}
        />
=======
        <form id="add-external-job-form" onSubmit={handleCreateExternal} className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="ext-job-title" className="text-caption font-medium text-ink">
                Job Title
              </label>
              <input
                id="ext-job-title"
                type="text"
                required
                maxLength={255}
                value={externalForm.external_title}
                onChange={(e) => setExternalForm((prev) => ({ ...prev, external_title: e.target.value }))}
                placeholder="e.g. Software Engineer"
                className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="ext-company" className="text-caption font-medium text-ink">
                Company
              </label>
              <input
                id="ext-company"
                type="text"
                required
                maxLength={255}
                value={externalForm.external_company}
                onChange={(e) => setExternalForm((prev) => ({ ...prev, external_company: e.target.value }))}
                placeholder="e.g. Stripe"
                className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="ext-stage" className="text-caption font-medium text-ink">
                Stage
              </label>
              <select
                id="ext-stage"
                value={externalForm.status}
                onChange={(e) => setExternalForm((prev) => ({ ...prev, status: e.target.value }))}
                className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
              >
                <option value="applied">Applied</option>
                <option value="interviewing">Interviewing</option>
                <option value="offered">Offered</option>
                <option value="rejected">Rejected</option>
                <option value="withdrawn">Closed (Withdrawn)</option>
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="ext-interview-date" className="text-caption font-medium text-ink">
                Interview Date
              </label>
              <input
                id="ext-interview-date"
                type="date"
                value={externalForm.interview_date}
                onChange={(e) => setExternalForm((prev) => ({ ...prev, interview_date: e.target.value }))}
                className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="ext-salary" className="text-caption font-medium text-ink">
                Salary Range
              </label>
              <input
                id="ext-salary"
                type="text"
                maxLength={120}
                value={externalForm.salary_range}
                onChange={(e) => setExternalForm((prev) => ({ ...prev, salary_range: e.target.value }))}
                placeholder="e.g. $135k - $155k"
                className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="ext-url" className="text-caption font-medium text-ink">
                External Job URL
              </label>
              <input
                id="ext-url"
                type="url"
                maxLength={1000}
                value={externalForm.external_url}
                onChange={(e) => setExternalForm((prev) => ({ ...prev, external_url: e.target.value }))}
                placeholder="https://company.com/careers"
                className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
              />
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="ext-notes" className="text-caption font-medium text-ink">
              Student Notes
            </label>
            <textarea
              id="ext-notes"
              rows={3}
              maxLength={5000}
              value={externalForm.student_notes}
              onChange={(e) => setExternalForm((prev) => ({ ...prev, student_notes: e.target.value }))}
              placeholder="Interview prep topics, recruiter contact, or key requirements..."
              className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
            />
          </div>

          <CoverLetterComposer
            showJobDescriptionInput
            jobTitle={externalForm.external_title}
            companyName={externalForm.external_company}
            value={externalForm.cover_letter}
            onChange={(val) => setExternalForm((prev) => ({ ...prev, cover_letter: val }))}
            disabled={creatingExternal}
            rows={5}
            helperText="Draft, refine, and copy your cover letter for the external career portal, then save it with this application."
          />
        </form>
>>>>>>> origin/pr/204
      </Modal>

      {/* Application Details & Notes Modal */}
      <Modal
        isOpen={Boolean(detailTarget)}
        onClose={() => {
          if (!savingDetails && !deletingExternal) setDetailTarget(null)
        }}
        title={`Application Details — ${detailTarget?.company || detailTarget?.job_title || 'Application'}`}
        size="md"
        className="!max-w-[660px]"
        closeOnOverlayClick={!savingDetails && !deletingExternal}
        footer={
          <div className="flex items-center justify-between gap-3">
            <div>
              {detailIsExternal && (
                <button
                  type="button"
                  disabled={savingDetails || deletingExternal}
                  onClick={() => setDeleteTarget(detailTarget)}
                  className="inline-flex items-center gap-1.5 rounded-card border border-error/40 px-3 py-2 text-caption font-medium text-error-ink transition-colors hover:bg-error/10 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Delete
                </button>
              )}
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={savingDetails || deletingExternal}
                onClick={() => setDetailTarget(null)}
                className="app-btn-secondary app-btn-sm cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
              >
                Cancel
              </button>
              <button
                type="submit"
                form="application-details-form"
                disabled={savingDetails || deletingExternal}
                className="app-btn-primary app-btn-sm cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
              >
                {savingDetails ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>
        }
      >
<<<<<<< HEAD
        <ApplicationFormFields
          formId="application-details-form"
          idPrefix="detail"
          values={detailForm}
          onFieldChange={(field, value) => setDetailForm((prev) => ({ ...prev, [field]: value }))}
          onSubmit={handleSaveDetails}
          showExternalFields={detailIsExternal}
          readOnlyStatus={detailNormalizedStatus}
          disableWithdrawn={detailIsTerminalForWithdraw}
          placeholders={{
            notes: 'Focus areas, interview feedback, or follow-up tasks...',
          }}
        />
=======
        <form id="application-details-form" onSubmit={handleSaveDetails} className="flex flex-col gap-4">
          {detailIsExternal && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="detail-job-title" className="text-caption font-medium text-ink">
                  Job Title
                </label>
                <input
                  id="detail-job-title"
                  type="text"
                  required
                  maxLength={255}
                  value={detailForm.external_title}
                  onChange={(e) => setDetailForm((prev) => ({ ...prev, external_title: e.target.value }))}
                  className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <label htmlFor="detail-company" className="text-caption font-medium text-ink">
                  Company
                </label>
                <input
                  id="detail-company"
                  type="text"
                  required
                  maxLength={255}
                  value={detailForm.external_company}
                  onChange={(e) => setDetailForm((prev) => ({ ...prev, external_company: e.target.value }))}
                  className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
                />
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="detail-stage" className="text-caption font-medium text-ink">
                Stage
              </label>
              <select
                id="detail-stage"
                value={detailForm.status}
                onChange={(e) => setDetailForm((prev) => ({ ...prev, status: e.target.value }))}
                className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
              >
                {detailNormalizedStatus === 'accepted' && <option value="accepted">Accepted</option>}
                {detailNormalizedStatus === 'declined' && <option value="declined">Offer declined</option>}
                {detailNormalizedStatus === 'under_review' && (
                  <option value="under_review">Under review</option>
                )}
                {detailNormalizedStatus === 'shortlisted' && (
                  <option value="shortlisted">Shortlisted</option>
                )}
                <option value="applied">Applied</option>
                <option value="interviewing">Interviewing</option>
                <option value="offered">Offered</option>
                <option value="rejected">Rejected</option>
                <option value="withdrawn" disabled={detailIsTerminalForWithdraw}>
                  Closed (Withdrawn)
                </option>
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="detail-interview-date" className="text-caption font-medium text-ink">
                Interview Date
              </label>
              <input
                id="detail-interview-date"
                type="date"
                value={detailForm.interview_date}
                onChange={(e) => setDetailForm((prev) => ({ ...prev, interview_date: e.target.value }))}
                className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
              />
            </div>
          </div>

          <div className={`grid grid-cols-1 gap-4 ${detailIsExternal ? 'sm:grid-cols-2' : ''}`}>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="detail-salary" className="text-caption font-medium text-ink">
                Salary Range
              </label>
              <input
                id="detail-salary"
                type="text"
                maxLength={120}
                value={detailForm.salary_range}
                onChange={(e) => setDetailForm((prev) => ({ ...prev, salary_range: e.target.value }))}
                placeholder="e.g. $135k - $155k"
                className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
              />
            </div>
            {detailIsExternal && (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="detail-url" className="text-caption font-medium text-ink">
                  External Job URL
                </label>
                <input
                  id="detail-url"
                  type="url"
                  maxLength={1000}
                  value={detailForm.external_url}
                  onChange={(e) => setDetailForm((prev) => ({ ...prev, external_url: e.target.value }))}
                  placeholder="https://company.com/careers"
                  className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
                />
              </div>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor="detail-notes" className="text-caption font-medium text-ink">
              Student Notes
            </label>
            <textarea
              id="detail-notes"
              rows={3}
              maxLength={5000}
              value={detailForm.student_notes}
              onChange={(e) => setDetailForm((prev) => ({ ...prev, student_notes: e.target.value }))}
              placeholder="Focus areas, interview feedback, or follow-up tasks..."
              className="w-full rounded-card border border-hairline bg-surface-raised px-3 py-2 text-body text-ink focus:outline-none focus:ring-2 focus:ring-primary-500/40"
            />
          </div>

          {detailIsExternal ? (
            <CoverLetterComposer
              showJobDescriptionInput
              jobTitle={detailForm.external_title}
              companyName={detailForm.external_company}
              value={detailForm.cover_letter}
              onChange={(val) => setDetailForm((prev) => ({ ...prev, cover_letter: val }))}
              disabled={savingDetails || deletingExternal}
              rows={5}
            />
          ) : detailTarget?.cover_letter ? (
            <div className="space-y-2 rounded-card border border-hairline bg-surface-sunken p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-caption font-medium text-ink">Submitted Cover Letter</p>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await navigator.clipboard?.writeText(detailTarget.cover_letter)
                      setCopiedInternalCoverLetter(true)
                      setTimeout(() => setCopiedInternalCoverLetter(false), 1500)
                    } catch {
                      toast.error('Could not copy cover letter to clipboard.')
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-card border border-hairline bg-surface-raised px-2.5 py-1 text-xs font-medium text-ink hov-surface cursor-pointer"
                >
                  {copiedInternalCoverLetter ? (
                    <Check className="h-3.5 w-3.5 text-success-ink" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
                  )}
                  <span>{copiedInternalCoverLetter ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
              <p className="whitespace-pre-wrap break-words text-caption text-ink-muted">
                {detailTarget.cover_letter}
              </p>
              <p className="text-xs text-ink-subtle">
                Submitted cover letters are locked so your employer record stays accurate.
              </p>
            </div>
          ) : null}
        </form>
>>>>>>> origin/pr/204
      </Modal>

      <ConfirmDialog
        isOpen={Boolean(deleteTarget)}
        title="Delete external application?"
        message={`Are you sure you want to permanently delete ${deleteTarget?.job_title || deleteTarget?.title || 'this external role'} at ${deleteTarget?.company || deleteTarget?.company_name || 'this company'}?`}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        destructive
        loading={deletingExternal}
        onConfirm={handleConfirmDeleteExternal}
        onClose={() => {
          if (!deletingExternal) setDeleteTarget(null)
        }}
      />

      <ConfirmDialog
        isOpen={Boolean(withdrawTarget)}
        title="Withdraw application?"
        message={`Are you sure you want to withdraw your application for ${withdrawTarget?.job_title || withdrawTarget?.title || 'this role'} at ${withdrawTarget?.company || withdrawTarget?.company_name || 'this company'}? This moves the application to Closed, and you can re-apply while the job remains open.`}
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
        title={offerDecisionTarget?.status === 'declined' ? 'Decline offer?' : 'Accept offer?'}
        message={
          offerDecisionTarget?.status === 'declined'
            ? `Are you sure you want to decline the offer for ${offerDecisionTarget?.app?.job_title || offerDecisionTarget?.app?.title || 'this role'} at ${offerDecisionTarget?.app?.company || offerDecisionTarget?.app?.company_name || 'this company'}? This moves the application to Closed as Offer declined and cannot be undone.`
            : `Are you sure you want to accept the offer for ${offerDecisionTarget?.app?.job_title || offerDecisionTarget?.app?.title || 'this role'} at ${offerDecisionTarget?.app?.company || offerDecisionTarget?.app?.company_name || 'this company'}? This moves the application to Closed as Accepted and cannot be undone.`
        }
        confirmLabel={offerDecisionTarget?.status === 'declined' ? 'Decline offer' : 'Accept offer'}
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
