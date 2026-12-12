import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowRight,
  Briefcase,
  CheckCircle2,
  FileText,
  RefreshCw,
  ScrollText,
  Settings2,
  Upload,
  Users,
} from 'lucide-react'
import AdminPageHeader from '../components/AdminPageHeader'
import AdminStatCard from '../components/AdminStatCard'
import AdminPagination from '../components/AdminPagination'
import EmptyState from '../../../shared/components/EmptyState'
import { SkeletonStats } from '../../../shared/components/SkeletonLoader'
import { getApiError } from '../../../shared/utils/apiError'
import { formatDateTime } from '../utils/formatDate'
import { PAGINATION } from '../../../shared/constants/constants'
import {
  getAdminAuditLogs,
  getAdminConfig,
  getAdminOverview,
} from '../api/adminApi'

const AUDIT_PAGE_SIZE = PAGINATION.DEFAULT_PAGE_SIZE

const errorBannerClass =
  'flex items-start gap-3 rounded-card border border-red-200 bg-red-50 p-4 text-caption text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300'

export default function AdminDashboardPage() {
  const [overview, setOverview] = useState(null)
  const [audit, setAudit] = useState({ logs: [], total: 0 })
  const [config, setConfig] = useState([])
  const [configLoaded, setConfigLoaded] = useState(false)
  const [configLoading, setConfigLoading] = useState(false)
  const [auditPage, setAuditPage] = useState(0)
  const [auditLoading, setAuditLoading] = useState(false)
  const [tab, setTab] = useState('audit')
  const [loading, setLoading] = useState(true)
  // One error channel per section: the banner/card that carries the message is
  // also the only channel for it (no duplicate toast for the same failure).
  const [loadError, setLoadError] = useState('')
  const [auditError, setAuditError] = useState('')
  const [configError, setConfigError] = useState('')
  // The configuration panel is a read-only reference the console lands beside,
  // not on: it is read when its tab is opened, once, and refreshed only after
  // that. A ref (not state) so a request does not re-trigger its own effect.
  const configRequestedRef = useRef(false)

  const loadConfig = useCallback(async () => {
    configRequestedRef.current = true
    setConfigLoading(true)
    setConfigError('')
    try {
      const data = await getAdminConfig()
      setConfig(data?.config || [])
      setConfigLoaded(true)
    } catch (err) {
      setConfig([])
      setConfigLoaded(false)
      setConfigError(getApiError(err, 'Unable to load configuration'))
    } finally {
      setConfigLoading(false)
    }
  }, [])

  const loadDashboard = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    setAuditError('')

    // Two independent reads: overview + first audit page. allSettled keeps a
    // failed overview from hiding an audit log that loaded successfully (and
    // the other way round); each section owns its own error channel below.
    // The configuration panel is read on first use (and re-read here only once
    // it has been loaded), so mounting the console does not spend a request on
    // a panel nobody opened.
    const [overviewResult, auditResult] = await Promise.allSettled([
      getAdminOverview(),
      getAdminAuditLogs({ skip: 0, limit: AUDIT_PAGE_SIZE }),
    ])

    if (overviewResult.status === 'fulfilled') {
      setOverview(overviewResult.value)
    } else {
      // Clear the previous payload: stale/zero stat cards under a failure
      // banner would read as current numbers.
      setOverview(null)
      setLoadError(getApiError(overviewResult.reason, 'Unable to load the admin overview'))
    }

    if (auditResult.status === 'fulfilled') {
      setAudit({
        logs: auditResult.value?.logs || [],
        total: auditResult.value?.total || 0,
      })
      setAuditPage(0)
    } else {
      setAudit({ logs: [], total: 0 })
      setAuditError(getApiError(auditResult.reason, 'Unable to load audit logs'))
    }

    if (configRequestedRef.current) await loadConfig()

    setLoading(false)
  }, [loadConfig])

  useEffect(() => {
    loadDashboard()
  }, [loadDashboard])

  // The config tab owns its own read: the first time it is opened, and never
  // again unless the panel's Retry or the page Refresh asks.
  useEffect(() => {
    if (tab !== 'config' || configRequestedRef.current) return
    loadConfig()
  }, [tab, loadConfig])

  const changeAuditPage = async (nextPage) => {
    if (nextPage < 0) return
    setAuditLoading(true)
    try {
      const data = await getAdminAuditLogs({
        skip: nextPage * AUDIT_PAGE_SIZE,
        limit: AUDIT_PAGE_SIZE,
      })
      setAudit({ logs: data?.logs || [], total: data?.total || 0 })
      setAuditError('')
      setAuditPage(nextPage)
    } catch (err) {
      // Inline in the audit tab — the same surface that shows the failure.
      setAuditError(getApiError(err, 'Unable to load audit logs'))
    } finally {
      setAuditLoading(false)
    }
  }

  const jobsByStatus = overview?.jobs_by_status || {}
  const pendingJobs = jobsByStatus.pending || 0
  const recentActivity = overview?.latest_audits || []
  const creditTotals = overview?.credit_totals || {}

  return (
    <div className="pb-8">
      <AdminPageHeader
        title="Admin dashboard"
        description="Platform health, moderation pressure, and a read-only view of configuration and audit history."
      >
        <button
          type="button"
          onClick={loadDashboard}
          disabled={loading}
          className="app-btn-secondary app-btn-sm inline-flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RefreshCw className={`h-4 w-4 shrink-0 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          Refresh
        </button>
      </AdminPageHeader>

      {loading ? (
        <div className="space-y-6">
          <SkeletonStats />
          <div className="h-24 animate-pulse rounded-panel border border-hairline bg-surface-sunken" />
          <div className="h-72 animate-pulse rounded-panel border border-hairline bg-surface-sunken" />
        </div>
      ) : (
        <>
          {loadError && (
            <div className={`mb-6 ${errorBannerClass}`} role="alert">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="font-semibold">Overview unavailable</p>
                <p className="mt-0.5 text-[11px]">{loadError}</p>
              </div>
              <button type="button" onClick={loadDashboard} className="app-btn-secondary app-btn-sm">
                Retry
              </button>
            </div>
          )}

          {overview && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <AdminStatCard
                  label="Total users"
                  value={overview.users_total ?? 0}
                  hint="Registered accounts across every role"
                  icon={Users}
                />
                <AdminStatCard
                  label="Applicants"
                  value={overview.applicants_total ?? 0}
                  hint="Candidate profiles on the platform"
                  icon={FileText}
                  tone="emerald"
                />
                <AdminStatCard
                  label="Resume uploads"
                  value={overview.uploads_total ?? 0}
                  hint="Files processed by the parsing pipeline"
                  icon={Upload}
                  tone="primary"
                />
                <AdminStatCard
                  label="Pending approvals"
                  value={pendingJobs}
                  hint={`${jobsByStatus.approved ?? 0} approved · ${jobsByStatus.rejected ?? 0} rejected`}
                  icon={Briefcase}
                  tone={pendingJobs > 0 ? 'amber' : 'emerald'}
                />
              </div>
            )}

              <Link
                to="/admin/jobs"
                className={`group mt-6 flex flex-col gap-3 rounded-card border p-4 transition-colors sm:flex-row sm:items-center sm:justify-between ${
                  !overview || pendingJobs > 0
                    ? 'border-amber-200 bg-amber-50 hover:bg-amber-100/70 dark:border-amber-500/30 dark:bg-amber-500/10 dark:hover:bg-amber-500/15'
                    : 'border-emerald-200 bg-emerald-50 hover:bg-emerald-100/70 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:hover:bg-emerald-500/15'
                }`}
              >
                <div className="flex items-start gap-3">
                  <span
                    className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-card ${
                      !overview || pendingJobs > 0
                        ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
                        : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                    }`}
                  >
                    {!overview || pendingJobs > 0 ? (
                      <AlertTriangle className="h-5 w-5" aria-hidden="true" />
                    ) : (
                      <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
                    )}
                  </span>
                  <div>
                    <p className="text-body font-semibold text-ink">
                      {!overview
                        ? 'Moderation queue status unavailable'
                        : pendingJobs > 0
                          ? `${pendingJobs} job request${pendingJobs === 1 ? '' : 's'} awaiting moderation`
                          : 'Moderation queue is clear'}
                    </p>
                    <p className="mt-0.5 text-caption text-ink-muted">
                      {overview
                        ? 'Approve or reject pending listings from the jobs moderation queue.'
                        : 'The overview could not be loaded; open the queue to review pending listings.'}
                    </p>
                  </div>
                </div>
                <span className="inline-flex items-center gap-1 text-caption font-semibold text-primary">
                  Open moderation queue
                  <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                </span>
              </Link>

              <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-3">
                <section className="surface-card p-5 lg:col-span-2">
                  <div className="mb-4 flex items-center gap-2">
                    <ScrollText className="h-4 w-4 text-primary" aria-hidden="true" />
                    <h2 className="text-body font-bold text-ink">
                      Recent activity
                    </h2>
                  </div>
                  {loadError ? (
                    <p className="text-caption text-ink-muted">
                      Recent activity unavailable because the overview could not be loaded.
                    </p>
                  ) : recentActivity.length === 0 ? (
                    <EmptyState
                      icon={ScrollText}
                      title="No activity recorded yet"
                      description="Admin actions will appear here as soon as they are audited."
                    />
                  ) : (
                    <ul className="divide-y divide-hairline">
                      {recentActivity.map((entry) => (
                        <li key={entry.id} className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
                          <div className="min-w-0">
                            <p className="truncate text-caption font-semibold text-ink">
                              {entry.action}
                            </p>
                            <p className="mt-0.5 text-[11px] text-ink-muted">
                              {entry.target_type || 'Unknown target'}
                              {entry.target_id != null ? ` #${entry.target_id}` : ''}
                              {entry.user_id != null ? ` · actor #${entry.user_id}` : ''}
                            </p>
                          </div>
                          <time className="shrink-0 text-[11px] text-ink-subtle">
                            {formatDateTime(entry.created_at)}
                          </time>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <section className="surface-card p-5">
                  <div className="mb-4 flex items-center gap-2">
                    <Briefcase className="h-4 w-4 text-primary" aria-hidden="true" />
                    <h2 className="text-body font-bold text-ink">
                      Credit snapshot
                    </h2>
                  </div>
                  <dl className="space-y-3 text-caption">
                    {[
                      ['Accounts', overview ? (creditTotals.accounts ?? 0) : '—'],
                      ['Credits in circulation', overview ? (creditTotals.current_credits ?? 0) : '—'],
                      ['Lifetime earned', overview ? (creditTotals.total_earned ?? 0) : '—'],
                      ['Lifetime spent', overview ? (creditTotals.total_spent ?? 0) : '—'],
                    ].map(([label, value]) => (
                      <div key={label} className="flex items-center justify-between gap-3">
                        <dt className="text-ink-muted">{label}</dt>
                        <dd className="font-semibold text-ink">{value}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              </div>

              <section className="mt-6 overflow-hidden rounded-panel border border-hairline bg-surface-raised shadow-soft-sm">
                <div
                  role="tablist"
                  aria-label="Admin reference tabs"
                  className="flex gap-1 border-b border-hairline px-3 pt-3"
                >
                  <button
                    type="button"
                    role="tab"
                    id="admin-audit-tab"
                    aria-selected={tab === 'audit'}
                    aria-controls="admin-audit-panel"
                    onClick={() => setTab('audit')}
                    className={`rounded-t-card px-4 py-2 text-caption font-semibold transition-colors ${
                      tab === 'audit'
                        ? 'border-b-2 border-primary text-primary'
                        : 'text-ink-muted hover:text-ink'
                    }`}
                  >
                    Audit log
                  </button>
                  <button
                    type="button"
                    role="tab"
                    id="admin-config-tab"
                    aria-selected={tab === 'config'}
                    aria-controls="admin-config-panel"
                    onClick={() => setTab('config')}
                    className={`rounded-t-card px-4 py-2 text-caption font-semibold transition-colors ${
                      tab === 'config'
                        ? 'border-b-2 border-primary text-primary'
                        : 'text-ink-muted hover:text-ink'
                    }`}
                  >
                    Configuration
                  </button>
                </div>

                {tab === 'audit' ? (
                  <div role="tabpanel" id="admin-audit-panel" aria-labelledby="admin-audit-tab">
                    {auditError && (
                      <div className="border-b border-hairline p-4">
                        <div className={errorBannerClass} role="alert">
                          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold">Audit log unavailable</p>
                            <p className="mt-0.5 text-[11px]">{auditError}</p>
                          </div>
                          <button type="button" onClick={loadDashboard} className="app-btn-secondary app-btn-sm">
                            Retry
                          </button>
                        </div>
                      </div>
                    )}
                    {audit.logs.length === 0 ? (
                      // A failed read is not an empty log: the alert above is
                      // the only thing shown, never the empty state.
                      auditError ? null : (
                        <EmptyState
                          icon={ScrollText}
                          title="No audit entries"
                          description="Administrative actions are recorded here with actor and target details."
                        />
                      )
                    ) : (
                      <div
                        className="overflow-x-auto"
                        role="region"
                        aria-labelledby="admin-audit-caption"
                        tabIndex={0}
                      >
                        <table className="min-w-full text-left text-caption">
                          <caption id="admin-audit-caption" className="sr-only">
                            Audit log entries, newest first, with action, target, actor and details
                          </caption>
                          <thead className="bg-surface-sunken text-ink-subtle uppercase tracking-[0.12em] text-overline">
                            <tr>
                              <th scope="col" className="px-4 py-2.5 font-semibold">When</th>
                              <th scope="col" className="px-4 py-2.5 font-semibold">Action</th>
                              <th scope="col" className="px-4 py-2.5 font-semibold">Target</th>
                              <th scope="col" className="px-4 py-2.5 font-semibold">Actor</th>
                              <th scope="col" className="px-4 py-2.5 font-semibold">Details</th>
                            </tr>
                          </thead>
                          <tbody>
                            {audit.logs.map((entry) => (
                              <tr key={entry.id} className="border-b border-hairline align-top hover:bg-surface-sunken">
                                <td className="whitespace-nowrap px-4 py-2.5 text-ink-muted">
                                  {formatDateTime(entry.created_at)}
                                </td>
                                <td className="px-4 py-2.5 font-mono text-[11px] font-semibold text-ink">
                                  {entry.action}
                                </td>
                                <td className="whitespace-nowrap px-4 py-2.5 text-ink-muted">
                                  {entry.target_type || '—'}
                                  {entry.target_id != null ? ` #${entry.target_id}` : ''}
                                </td>
                                <td className="whitespace-nowrap px-4 py-2.5 text-ink-muted">
                                  {entry.user_id != null ? `#${entry.user_id}` : '—'}
                                </td>
                                <td className="max-w-xs px-4 py-2.5">
                                  <span
                                    className="block truncate font-mono text-[10px] text-ink-subtle"
                                    title={entry.details ? JSON.stringify(entry.details) : ''}
                                  >
                                    {entry.details ? JSON.stringify(entry.details) : '—'}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    <AdminPagination
                      page={auditPage}
                      pageSize={AUDIT_PAGE_SIZE}
                      total={audit.total}
                      onPageChange={changeAuditPage}
                      loading={auditLoading}
                    />
                  </div>
                ) : (
                  <div role="tabpanel" id="admin-config-panel" aria-labelledby="admin-config-tab">
                    <div className="flex items-center gap-2 border-b border-hairline bg-surface-sunken px-4 py-2 text-[11px] text-ink-muted">
                      <Settings2 className="h-3.5 w-3.5" aria-hidden="true" />
                      Read-only view. Configuration changes must go through the backend.
                    </div>
                    {configError ? (
                      // A failed read is not an empty configuration: report it
                      // inline with a retry instead of the empty state.
                      <div className="p-4">
                        <div className={errorBannerClass} role="alert">
                          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                          <div className="min-w-0 flex-1">
                            <p className="font-semibold">Configuration unavailable</p>
                            <p className="mt-0.5 text-[11px]">{configError}</p>
                          </div>
                          <button type="button" onClick={loadConfig} className="app-btn-secondary app-btn-sm">
                            Retry
                          </button>
                        </div>
                      </div>
                    ) : configLoading ? (
                      // A pending read is not an empty configuration either: the
                      // table replaces this notice when the payload arrives.
                      <div className="p-4" role="status" aria-live="polite">
                        <p className="text-caption text-ink-muted">Loading configuration…</p>
                      </div>
                    ) : !configLoaded || config.length === 0 ? (
                      <EmptyState
                        icon={Settings2}
                        title="No configuration entries"
                        description="Seeded system configuration keys will appear here."
                      />
                    ) : (
                      <div
                        className="overflow-x-auto"
                        role="region"
                        aria-labelledby="admin-config-caption"
                        tabIndex={0}
                      >
                        <table className="min-w-full text-left text-caption">
                          <caption id="admin-config-caption" className="sr-only">
                            Read-only system configuration, with key, value, category and description
                          </caption>
                          <thead className="bg-surface-sunken text-ink-subtle uppercase tracking-[0.12em] text-overline">
                            <tr>
                              <th scope="col" className="px-4 py-2.5 font-semibold">Key</th>
                              <th scope="col" className="px-4 py-2.5 font-semibold">Value</th>
                              <th scope="col" className="px-4 py-2.5 font-semibold">Category</th>
                              <th scope="col" className="px-4 py-2.5 font-semibold">Description</th>
                            </tr>
                          </thead>
                          <tbody>
                            {config.map((entry) => (
                              <tr key={entry.key} className="border-b border-hairline align-top hover:bg-surface-sunken">
                                <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[11px] font-semibold text-ink">
                                  {entry.key}
                                </td>
                                <td className="px-4 py-2.5">
                                  <pre className="max-h-28 max-w-md overflow-auto whitespace-pre-wrap break-words rounded-card bg-surface-sunken p-2 font-mono text-[10px] text-ink-muted">
                                    {typeof entry.value === 'string'
                                      ? entry.value
                                      : JSON.stringify(entry.value, null, 2)}
                                  </pre>
                                </td>
                                <td className="whitespace-nowrap px-4 py-2.5 text-ink-muted">
                                  {entry.category || '—'}
                                </td>
                                <td className="max-w-xs px-4 py-2.5 text-ink-muted">
                                  {entry.description || '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </section>
        </>
      )}
    </div>
  )
}
