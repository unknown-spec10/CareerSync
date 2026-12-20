import { useState, useEffect, useCallback } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  FileText,
  Filter,
  Gift,
  Loader2,
  RefreshCw,
  RotateCcw,
} from 'lucide-react'
import api from '../../../shared/api/api'
import EmptyState from '../../../shared/components/EmptyState'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import LiveRegion from '../../../shared/components/LiveRegion'
import Heading from '../../../shared/components/Heading'
import { ToastContainer } from '../../../shared/components/Toast'
import { useToast } from '../../../shared/hooks/useToast'
import { getApiError } from '../../../shared/utils/apiError'
import { logApiFailure } from '../../../shared/utils/apiRetry'
import { creditActivityLabel, creditAmount, isCreditDebit } from '../../../shared/utils/credits'

const PAGE_SIZE = 50

const EMPTY_SUMMARY = {
  total_spent: 0,
  total_refilled: 0,
  total_bonuses: 0,
  total_refunded: 0,
}

function deriveSummaryFromRows(rows) {
  return {
    total_spent: rows
      .filter((tx) => tx.transaction_type === 'spend')
      .reduce((sum, tx) => sum + Math.abs(creditAmount(tx)), 0),
    total_refilled: rows
      .filter((tx) => tx.transaction_type === 'refill')
      .reduce((sum, tx) => sum + creditAmount(tx), 0),
    total_bonuses: rows
      .filter((tx) => tx.transaction_type === 'bonus')
      .reduce((sum, tx) => sum + creditAmount(tx), 0),
    total_refunded: rows
      .filter((tx) => tx.transaction_type === 'refund')
      .reduce((sum, tx) => sum + creditAmount(tx), 0),
  }
}

const TransactionHistoryPage = () => {
  const [transactions, setTransactions] = useState([])
  const [summary, setSummary] = useState(EMPTY_SUMMARY)
  const [totalCount, setTotalCount] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [skip, setSkip] = useState(0)
  const [needsProfile, setNeedsProfile] = useState(false)
  const [loading, setLoading] = useState(true)
  const [exporting, setExporting] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [filter, setFilter] = useState('all') // 'all', 'spend', 'refill', 'bonus', 'refund'

  const toast = useToast()

  const fetchTransactions = useCallback(async (nextSkip = skip, nextFilter = filter) => {
    try {
      setLoading(true)
      setLoadError('')
      setNeedsProfile(false)
      const params = { skip: nextSkip, limit: PAGE_SIZE }
      if (nextFilter !== 'all') {
        params.transaction_type = nextFilter
      }
      const response = await api.get('/api/credits/transactions/ledger', { params })
      const payload = response.data
      if (Array.isArray(payload)) {
        const filteredRows = nextFilter === 'all'
          ? payload
          : payload.filter((tx) => tx.transaction_type === nextFilter)
        setTransactions(filteredRows)
        setTotalCount(filteredRows.length)
        setHasMore(false)
        setSummary(deriveSummaryFromRows(payload))
      } else {
        const items = Array.isArray(payload?.items) ? payload.items : []
        setTransactions(items)
        setTotalCount(Number.isFinite(payload?.total_count) ? payload.total_count : items.length)
        setHasMore(Boolean(payload?.has_more))
        setSummary(payload?.summary ?? deriveSummaryFromRows(items))
      }
    } catch (error) {
      if (error?.response?.status === 404) {
        setNeedsProfile(true)
        setTransactions([])
        setTotalCount(0)
        setHasMore(false)
        setSummary(EMPTY_SUMMARY)
        return
      }
      // A failed read must never be presented as "you have no transactions".
      logApiFailure('Error loading credit transactions:', error)
      setLoadError(getApiError(error, 'Unable to load your credit history'))
    } finally {
      setLoading(false)
    }
  }, [skip, filter])

  useEffect(() => {
    fetchTransactions(skip, filter)
  }, [skip, filter, fetchTransactions])

  const handleFilterChange = (nextFilter) => {
    setFilter(nextFilter)
    setSkip(0)
  }

  const handleExportCsv = async () => {
    try {
      setExporting(true)
      const params = filter !== 'all' ? { transaction_type: filter } : {}
      const response = await api.get('/api/credits/transactions/export', {
        params,
        responseType: 'blob',
      })
      const blob = response.data instanceof Blob
        ? response.data
        : new Blob([response.data ?? ''], { type: 'text/csv;charset=utf-8;' })
      const url = window.URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'credit-transactions.csv'
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.URL.revokeObjectURL(url)
    } catch (error) {
      toast.error(getApiError(error, 'Unable to export credit transactions'))
    } finally {
      setExporting(false)
    }
  }

  const amountOf = creditAmount
  const isDebit = isCreditDebit
  const getActivityLabel = creditActivityLabel

  const getTypeIcon = (type, tx) => {
    if (isDebit(tx)) return <ArrowDown className="w-5 h-5 text-error-ink" />
    switch (type) {
      case 'spend':
        return <ArrowDown className="w-5 h-5 text-error-ink" />
      case 'refill':
        return <RefreshCw className="w-5 h-5 text-success-ink" />
      case 'bonus':
        return <Gift className="w-5 h-5 text-warning-ink" />
      case 'refund':
        return <RotateCcw className="w-5 h-5 text-success-ink" />
      default:
        return <Clock className="w-5 h-5 text-ink-subtle" />
    }
  }

  const getTypeColor = (type, tx) => {
    if (isDebit(tx)) {
      return 'text-error-ink bg-error/10 border-error/25'
    }
    switch (type) {
      case 'spend':
        return 'text-error-ink bg-error/10 border-error/25'
      case 'refill':
        return 'text-success-ink bg-success/10 border-success/25'
      case 'bonus':
        return 'text-warning-ink bg-warning/10 border-warning/25'
      case 'refund':
        return 'text-success-ink bg-success/10 border-success/25'
      default:
        return 'text-ink-muted bg-surface-sunken border-hairline'
    }
  }

  const hasAnyLifetimeActivity =
    transactions.length > 0 ||
    totalCount > 0 ||
    summary.total_spent > 0 ||
    summary.total_refilled > 0 ||
    summary.total_bonuses !== 0 ||
    summary.total_refunded > 0

  const rangeStart = totalCount === 0 ? 0 : skip + 1
  const rangeEnd = Math.min(skip + transactions.length, totalCount)
  const showPagination = !loadError && (totalCount > PAGE_SIZE || skip > 0)

  if (loading && transactions.length === 0 && !loadError && !needsProfile) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-8">
        <div role="status" className="surface-card p-6">
          <span className="sr-only">Loading credit transactions...</span>
          <div aria-hidden="true" className="animate-pulse space-y-4">
            <div className="h-6 bg-surface-sunken rounded-card w-1/4"></div>
            {[...Array(5)].map((_, i) => (
              <div key={i} className="h-20 bg-surface-sunken rounded-card"></div>
            ))}
          </div>
        </div>
      </div>
    )
  }

  const transactionsStatusMessage = loadError || loading || needsProfile
    ? ''
    : transactions.length === 0
      ? filter === 'all'
        ? 'No transactions found.'
        : `No ${filter} transactions found.`
      : filter === 'all'
        ? `Showing ${transactions.length} ${transactions.length === 1 ? 'transaction' : 'transactions'}.`
        : `Showing ${transactions.length} ${filter} ${transactions.length === 1 ? 'transaction' : 'transactions'}.`

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 text-ink font-body">
      <LiveRegion message={transactionsStatusMessage} />
      <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />
      <div className="mb-8 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="eyebrow mb-2">Credits</p>
          <h1 className="app-page-title mb-2">Credit Transaction History</h1>
          <p className="app-page-subtitle">Track your credit usage, refills, bonuses, and refunds</p>
        </div>
        {!needsProfile && (
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={exporting || loading}
              aria-busy={exporting}
              className="app-btn-secondary app-btn-sm inline-flex shrink-0 items-center gap-2"
            >
              {exporting ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
              ) : (
                <Download className="h-4 w-4 shrink-0" aria-hidden="true" />
              )}
              Export CSV
            </button>
            <button
              type="button"
              onClick={() => fetchTransactions(skip, filter)}
              disabled={loading}
              className="app-btn-secondary app-btn-sm inline-flex shrink-0 items-center gap-2"
            >
              <RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />
              Refresh
            </button>
          </div>
        )}
      </div>

      {/* Filter Buttons */}
      {!needsProfile && (
        <div className="surface-card p-4 mb-6">
          <div className="flex flex-wrap items-center gap-2">
            <Filter className="w-5 h-5 text-ink-subtle" />
            <span className="text-caption font-medium text-ink-muted">Filter:</span>
            <div className="flex flex-wrap gap-2">
              {['all', 'spend', 'refill', 'bonus', 'refund'].map((type) => (
                <button
                  type="button"
                  key={type}
                  aria-pressed={filter === type}
                  onClick={() => handleFilterChange(type)}
                  className={`rounded-pill font-medium transition-all ${
                    filter === type
                      ? 'app-btn-primary app-btn-sm rounded-pill'
                      : 'app-btn-secondary app-btn-sm rounded-pill'
                  }`}
                >
                  {type.charAt(0).toUpperCase() + type.slice(1)}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {loadError && (
        <ErrorNotice
          className="mb-6"
          title="Could not load your credit history"
          message={loadError}
          onRetry={() => fetchTransactions(skip, filter)}
        />
      )}

      {/* Missing Profile Onboarding State */}
      {needsProfile && (
        <div className="surface-card">
          <EmptyState
            icon={FileText}
            title="No credit history yet"
            description="Upload a resume to set up your student profile and activate your weekly practice credits."
            action={
              <Link
                to="/student/profile"
                className="app-btn-primary app-btn-sm mt-4 inline-flex items-center gap-2"
              >
                Go to profile
              </Link>
            }
          />
        </div>
      )}

      {/* Transactions List */}
      {!loadError && !needsProfile && (
        <div className="surface-card overflow-hidden">
          {transactions.length > 0 ? (
            <div className="divide-y divide-hairline">
              {transactions.map((tx) => {
                const description = typeof tx.description === 'string' ? tx.description.trim() : ''
                const receiptUrl = typeof tx.receipt_url === 'string' ? tx.receipt_url.trim() : ''
                return (
                  <div
                    key={tx.id}
                    className="app-reveal p-4 hov-surface transition-colors"
                  >
                    <div className="flex items-center justify-between gap-4">
                      <div className="flex items-start space-x-4 flex-1 min-w-0">
                        <div className={`p-2 rounded-card border shrink-0 mt-0.5 ${getTypeColor(tx.transaction_type, tx)}`}>
                          {getTypeIcon(tx.transaction_type, tx)}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="font-semibold text-ink">
                            {getActivityLabel(tx.activity_type)}
                          </div>
                          <div className="text-caption text-ink-muted">
                            {new Date(tx.created_at).toLocaleString('en-US', {
                              month: 'short',
                              day: 'numeric',
                              year: 'numeric',
                              hour: 'numeric',
                              minute: '2-digit',
                            })}
                          </div>
                          {description && (
                            <div className="text-caption text-ink-muted mt-1">{description}</div>
                          )}
                          {receiptUrl && (
                            <a
                              href={receiptUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="mt-1.5 inline-flex items-center gap-1 text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline"
                            >
                              <span>View receipt</span>
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                            </a>
                          )}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div
                          className={`text-title-lg font-bold ${
                            isDebit(tx)
                              ? 'text-error-ink'
                              : 'text-success-ink'
                          }`}
                        >
                          {isDebit(tx) ? '-' : '+'}
                          {Math.abs(amountOf(tx))}
                        </div>
                        <div className="text-caption text-ink-muted">
                          Balance: {tx.balance_after}
                        </div>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <EmptyState
              icon={Clock}
              title="No transactions found"
              className="text-center py-12 text-ink-muted"
              iconClassName="w-12 h-12 mx-auto mb-4 opacity-50"
              titleClassName=""
              action={filter !== 'all' && (
                <button
                  type="button"
                  onClick={() => handleFilterChange('all')}
                  className="mt-2 text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline"
                >
                  Clear filter
                </button>
              )}
            />
          )}

          {showPagination && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline px-4 py-3 text-caption text-ink-muted">
              <span>
                Showing {rangeStart}–{rangeEnd} of {totalCount}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSkip((prev) => Math.max(0, prev - PAGE_SIZE))}
                  disabled={skip === 0 || loading}
                  className="app-btn-secondary app-btn-sm inline-flex items-center gap-1"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                  <span>Previous</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSkip((prev) => prev + PAGE_SIZE)}
                  disabled={!hasMore || loading}
                  className="app-btn-secondary app-btn-sm inline-flex items-center gap-1"
                >
                  <span>Next</span>
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Summary Card */}
      {!loadError && !needsProfile && hasAnyLifetimeActivity && (
        <div className="surface-card mt-6 p-6">
          <Heading level={2} variant="section" className="mb-4">Summary</Heading>
          <div className="grid grid-cols-3 gap-4">
            <div>
              <div className="text-caption text-ink-muted">Total Spent</div>
              <div className="text-title-lg font-bold text-ink">
                {summary.total_spent}
              </div>
            </div>
            <div>
              <div className="text-caption text-ink-muted">Total Refilled</div>
              <div className="text-title-lg font-bold text-ink">
                {summary.total_refilled}
              </div>
            </div>
            <div>
              <div className="text-caption text-ink-muted">Total Bonuses</div>
              {/* Bonuses keep their ledger sign: a negative bonus row is a debit,
                  not a positive contribution to this total. */}
              <div className="text-title-lg font-bold text-ink">
                {summary.total_bonuses}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default TransactionHistoryPage
