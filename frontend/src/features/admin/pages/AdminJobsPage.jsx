import { useCallback, useEffect, useRef, useState } from 'react'
import { Briefcase, Check, RefreshCw, ShieldCheck, X } from 'lucide-react'
import AdminJobReviewDrawer from '../components/AdminJobReviewDrawer'
import AdminPageHeader from '../components/AdminPageHeader'
import AdminPagination from '../components/AdminPagination'
import AdminStatusBadge from '../components/AdminStatusBadge'
import RejectionReasonField from '../components/RejectionReasonField'
import EmptyState from '../../../shared/components/EmptyState'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import { SkeletonTable } from '../../../shared/components/SkeletonLoader'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import { ToastContainer } from '../../../shared/components/Toast'
import { useToast } from '../../../shared/hooks/useToast'
import { PAGINATION } from '../../../shared/constants/constants'
import { getApiError } from '../../../shared/utils/apiError'
import { formatDate } from '../utils/formatDate'
import {
  approveAdminJob,
  getAdminJobDetail,
  getAdminJobs,
  rejectAdminJob,
} from '../api/adminApi'

const PAGE_SIZE = PAGINATION.DEFAULT_PAGE_SIZE
const STATUS_OPTIONS = ['pending', 'approved', 'rejected', 'expired']

export default function AdminJobsPage() {
  const {
    toasts,
    removeToast,
    success: showSuccess,
    error: showError,
  } = useToast()

  const [statusFilter, setStatusFilter] = useState('pending')
  const [page, setPage] = useState(0)
  const [jobs, setJobs] = useState([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [confirmAction, setConfirmAction] = useState(null)
  const [dialogRejectionReason, setDialogRejectionReason] = useState('')
  const [actionLoading, setActionLoading] = useState(false)

  const [drawerJob, setDrawerJob] = useState(null)
  const [drawerDetail, setDrawerDetail] = useState(null)
  const [drawerLoading, setDrawerLoading] = useState(false)
  const [drawerError, setDrawerError] = useState('')
  const [drawerActionError, setDrawerActionError] = useState('')
  const [drawerRejectionReason, setDrawerRejectionReason] = useState('')

  const requestRef = useRef(0)
  const drawerRequestRef = useRef(0)

  const loadJobs = useCallback(
    async ({ silent = false } = {}) => {
      const requestId = ++requestRef.current
      if (!silent) setLoading(true)
      try {
        const data = await getAdminJobs({
          status: statusFilter,
          skip: page * PAGE_SIZE,
          limit: PAGE_SIZE,
        })
        if (requestId !== requestRef.current) return
        setJobs(data?.jobs || [])
        setTotal(data?.total || 0)
        setLoadError('')
      } catch (err) {
        if (requestId !== requestRef.current) return
        // The queue renders this as a banner: do not also toast it.
        setLoadError(getApiError(err, 'Unable to load jobs'))
      } finally {
        if (requestId === requestRef.current && !silent) setLoading(false)
      }
    },
    [statusFilter, page],
  )

  useEffect(() => {
    loadJobs()
  }, [loadJobs])

  const closeDrawer = useCallback(() => {
    if (actionLoading) return
    drawerRequestRef.current += 1
    setDrawerJob(null)
    setDrawerDetail(null)
    setDrawerLoading(false)
    setDrawerError('')
    setDrawerActionError('')
    setDrawerRejectionReason('')
  }, [actionLoading])

  const fetchJobDetail = useCallback(async (job) => {
    const requestId = ++drawerRequestRef.current
    setDrawerLoading(true)
    setDrawerError('')
    setDrawerActionError('')
    try {
      const data = await getAdminJobDetail(job.id)
      if (requestId !== drawerRequestRef.current) return
      setDrawerDetail(data)
    } catch (err) {
      if (requestId !== drawerRequestRef.current) return
      setDrawerError(getApiError(err, 'Unable to load job details'))
    } finally {
      if (requestId === drawerRequestRef.current) setDrawerLoading(false)
    }
  }, [])

  const openDrawer = (job) => {
    setDrawerJob(job)
    setDrawerDetail(null)
    setDrawerRejectionReason('')
    setDrawerActionError('')
    fetchJobDetail(job)
  }

  const changeStatus = (status) => {
    setStatusFilter(status)
    setPage(0)
  }

  const openConfirmAction = (job, action) => {
    setDialogRejectionReason('')
    setConfirmAction({ job, action })
  }

  const executeModeration = async ({
    job,
    action,
    reason = '',
    source = 'dialog',
    onFailure,
  }) => {
    const previousJobs = jobs
    const previousTotal = total

    setActionLoading(true)
    if (source === 'dialog') {
      setConfirmAction(null)
    } else {
      setDrawerActionError('')
    }

    // Optimistic removal from the queue; restored verbatim if the transition
    // is rejected (e.g. HTTP 409 when the job was moderated in another tab).
    setJobs((prev) => prev.filter((row) => row.id !== job.id))
    setTotal((value) => Math.max(0, value - 1))

    try {
      if (action === 'approve') {
        await approveAdminJob(job.id)
        showSuccess(`“${job.title}” approved.`)
      } else {
        await rejectAdminJob(job.id, reason)
        showSuccess(`“${job.title}” rejected.`)
      }

      if (source === 'drawer') {
        drawerRequestRef.current += 1
        setDrawerJob(null)
        setDrawerDetail(null)
        setDrawerError('')
        setDrawerActionError('')
        setDrawerRejectionReason('')
      } else {
        setDialogRejectionReason('')
      }

      await loadJobs({ silent: true })
    } catch (err) {
      setJobs(previousJobs)
      setTotal(previousTotal)
      // One failure, one channel: drawer reports inline (top-layer dialog hides
      // toasts); row-level dialog closes immediately and reports via toast.
      onFailure(getApiError(err, `Unable to ${action} this job`))
    } finally {
      setActionLoading(false)
    }
  }

  const confirmModeration = async () => {
    if (!confirmAction) return
    await executeModeration({
      job: confirmAction.job,
      action: confirmAction.action,
      reason: confirmAction.action === 'reject' ? dialogRejectionReason : '',
      source: 'dialog',
      onFailure: showError,
    })
  }

  const handleDrawerApprove = () => {
    const targetJob = drawerDetail?.job || drawerJob
    if (!targetJob || actionLoading) return
    executeModeration({
      job: targetJob,
      action: 'approve',
      source: 'drawer',
      onFailure: setDrawerActionError,
    })
  }

  const handleDrawerReject = () => {
    const targetJob = drawerDetail?.job || drawerJob
    if (!targetJob || actionLoading) return
    executeModeration({
      job: targetJob,
      action: 'reject',
      reason: drawerRejectionReason,
      source: 'drawer',
      onFailure: setDrawerActionError,
    })
  }

  const isPendingFilter = statusFilter === 'pending'

  return (
    <div className="pb-8">
      <AdminPageHeader
        title="Job moderation"
        description="Review employer submissions, approve public listings, or reject them with an audited decision."
      >
        <button
          type="button"
          onClick={() => loadJobs()}
          disabled={loading}
          className="app-btn-secondary app-btn-sm inline-flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RefreshCw
            className={`h-4 w-4 shrink-0 ${loading ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          Refresh
        </button>
      </AdminPageHeader>

      <div className="surface-card mb-4 flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between">
        <div
          role="group"
          aria-label="Job status filter"
          className="flex flex-wrap gap-1.5"
        >
          {STATUS_OPTIONS.map((status) => {
            const active = statusFilter === status
            return (
              <button
                key={status}
                type="button"
                aria-pressed={active}
                onClick={() => changeStatus(status)}
                className={`app-btn-sm inline-flex items-center justify-center gap-2 rounded-pill capitalize ${active ? 'app-btn-primary' : 'app-btn-secondary'}`}
              >
                {status}
              </button>
            )
          })}
        </div>
        <p role="status" className="text-caption text-ink-muted">
          {total} {statusFilter} listing{total === 1 ? '' : 's'}
        </p>
      </div>

      {loadError && <ErrorNotice className="mb-4" message={loadError} />}

      <div className="overflow-hidden rounded-panel border border-hairline bg-surface-raised shadow-soft-sm">
        {loading ? (
          <div className="p-4">
            <SkeletonTable rows={5} columns={6} />
          </div>
        ) : jobs.length === 0 ? (
          <EmptyState
            icon={isPendingFilter ? ShieldCheck : Briefcase}
            title={
              isPendingFilter
                ? 'Moderation queue is clear'
                : `No ${statusFilter} jobs`
            }
            description={
              isPendingFilter
                ? 'New employer submissions will appear here for review.'
                : 'Switch the status filter to review a different part of the pipeline.'
            }
          />
        ) : (
          <div
            className="overflow-x-auto"
            role="region"
            aria-labelledby="admin-jobs-caption"
            tabIndex={0}
          >
            {/* Focusable so keyboard users can scroll the overflow; named so
                screen readers can find the region. */}
            <table className="min-w-full text-left text-caption">
              <caption id="admin-jobs-caption" className="sr-only">
                Job listings in the selected moderation status, with employer,
                dates and decisions
              </caption>
              <thead className="bg-surface-sunken text-ink-subtle uppercase tracking-[0.12em] text-overline">
                <tr>
                  <th scope="col" className="px-4 py-3 font-semibold">
                    Role
                  </th>
                  <th
                    scope="col"
                    className="hidden px-4 py-3 font-semibold md:table-cell"
                  >
                    Company
                  </th>
                  <th
                    scope="col"
                    className="hidden px-4 py-3 font-semibold md:table-cell"
                  >
                    Location
                  </th>
                  <th scope="col" className="px-4 py-3 font-semibold">
                    Status
                  </th>
                  <th
                    scope="col"
                    className="hidden px-4 py-3 font-semibold md:table-cell"
                  >
                    Posted
                  </th>
                  <th
                    scope="col"
                    className="hidden px-4 py-3 font-semibold lg:table-cell"
                  >
                    Expires
                  </th>
                  <th
                    scope="col"
                    className="px-4 py-3 text-right font-semibold"
                  >
                    Decision
                  </th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => {
                  const isSelected = drawerJob?.id === job.id
                  return (
                    <tr
                      key={job.id}
                      className={`border-b border-hairline transition-colors hover:bg-surface-sunken ${
                        isSelected ? 'bg-surface-sunken/70' : ''
                      }`}
                    >
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          onClick={() => openDrawer(job)}
                          className="text-left font-semibold text-ink transition-colors hover:text-primary focus-visible:underline"
                        >
                          {job.title}
                        </button>
                        <p className="mt-0.5 text-[11px] text-ink-muted">
                          Job #{job.id}
                        </p>
                      </td>
                      <td className="hidden px-4 py-3 text-[11px] text-ink-muted md:table-cell">
                        {job.company_name || '—'}
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-[11px] text-ink-muted md:table-cell">
                        {job.location_city || '—'}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <AdminStatusBadge status={job.status} />
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-[11px] text-ink-muted md:table-cell">
                        {formatDate(job.created_at)}
                      </td>
                      <td className="hidden whitespace-nowrap px-4 py-3 text-[11px] text-ink-muted lg:table-cell">
                        {formatDate(job.expires_at)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        {job.status === 'pending' ? (
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => openDrawer(job)}
                              aria-label={`Review ${job.title}`}
                              className="app-btn-secondary inline-flex h-9 items-center justify-center rounded-lg px-3 text-xs font-semibold text-primary"
                            >
                              Review
                            </button>
                            <button
                              type="button"
                              onClick={() => openConfirmAction(job, 'approve')}
                              aria-label={`Approve ${job.title}`}
                              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-pill border border-success/25 bg-success/10 px-3 text-xs font-semibold text-success-ink transition-colors hover:bg-success/15"
                            >
                              <Check
                                className="h-3.5 w-3.5 shrink-0"
                                aria-hidden="true"
                              />
                              Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => openConfirmAction(job, 'reject')}
                              aria-label={`Reject ${job.title}`}
                              className="inline-flex h-9 items-center justify-center gap-1.5 rounded-pill border border-error/25 bg-error/10 px-3 text-xs font-semibold text-error-ink transition-colors hover:bg-error/15"
                            >
                              <X
                                className="h-3.5 w-3.5 shrink-0"
                                aria-hidden="true"
                              />
                              Reject
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center justify-end gap-3">
                            <span className="text-[11px] text-ink-subtle">
                              Decision recorded
                            </span>
                            <button
                              type="button"
                              onClick={() => openDrawer(job)}
                              aria-label={`Review ${job.title}`}
                              className="app-btn-secondary inline-flex h-9 items-center justify-center rounded-lg px-3 text-xs font-semibold text-primary"
                            >
                              Review
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {!loading && jobs.length > 0 && (
          <AdminPagination
            page={page}
            pageSize={PAGE_SIZE}
            total={total}
            onPageChange={(next) => setPage(Math.max(0, next))}
            loading={loading}
          />
        )}
      </div>

      <ConfirmDialog
        isOpen={Boolean(confirmAction)}
        title={
          confirmAction?.action === 'approve'
            ? 'Approve this job?'
            : 'Reject this job?'
        }
        message={
          confirmAction
            ? confirmAction.action === 'approve'
              ? `Approve “${confirmAction.job.title}” from ${confirmAction.job.company_name || 'this employer'}? It becomes visible in public job search immediately.`
              : `Reject “${confirmAction.job.title}” from ${confirmAction.job.company_name || 'this employer'}? The listing leaves the moderation queue and cannot be approved later.`
            : ''
        }
        confirmLabel={
          confirmAction?.action === 'approve' ? 'Approve job' : 'Reject job'
        }
        destructive={confirmAction?.action === 'reject'}
        loading={actionLoading}
        onConfirm={confirmModeration}
        onClose={() => {
          if (!actionLoading) {
            setConfirmAction(null)
            setDialogRejectionReason('')
          }
        }}
      >
        {confirmAction?.action === 'reject' && (
          <RejectionReasonField
            value={dialogRejectionReason}
            onChange={setDialogRejectionReason}
            disabled={actionLoading}
            rows={3}
          />
        )}
      </ConfirmDialog>

      <AdminJobReviewDrawer
        isOpen={Boolean(drawerJob)}
        summaryJob={drawerJob}
        detail={drawerDetail}
        loading={drawerLoading}
        error={drawerError}
        actionLoading={actionLoading}
        actionError={drawerActionError}
        rejectionReason={drawerRejectionReason}
        onRejectionReasonChange={setDrawerRejectionReason}
        onRetry={() => drawerJob && fetchJobDetail(drawerJob)}
        onApprove={handleDrawerApprove}
        onReject={handleDrawerReject}
        onClose={closeDrawer}
      />

      <ToastContainer toasts={toasts} removeToast={removeToast} />
    </div>
  )
}
