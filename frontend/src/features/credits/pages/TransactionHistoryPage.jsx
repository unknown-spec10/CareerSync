import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { ArrowDown, Gift, Clock, Filter, RefreshCw, RotateCcw, FileText } from 'lucide-react'
import { loadCreditTransactions } from '../../../shared/api/queries'
import EmptyState from '../../../shared/components/EmptyState'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import LiveRegion from '../../../shared/components/LiveRegion'
import Heading from '../../../shared/components/Heading'
import { getApiError } from '../../../shared/utils/apiError'
import { creditActivityLabel, creditAmount, isCreditDebit } from '../../../shared/utils/credits'

const TransactionHistoryPage = () => {
  const [transactions, setTransactions] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [filter, setFilter] = useState('all') // 'all', 'spend', 'refill', 'bonus', 'refund'

  useEffect(() => {
    fetchTransactions()
  }, [])

  const fetchTransactions = async () => {
    try {
      setLoading(true)
      setLoadError('')
      const rows = await loadCreditTransactions()
      setTransactions(rows)
    } catch (error) {
      // A failed read must never be presented as "you have no transactions".
      setLoadError(getApiError(error, 'Unable to load your credit history'))
    } finally {
      setLoading(false)
    }
  }

  const needsProfile = !loadError && transactions === null
  const transactionRows = Array.isArray(transactions) ? transactions : []
  const filteredTransactions = transactionRows.filter(tx => {
    if (filter === 'all') return true
    return tx.transaction_type === filter
  })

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

  if (loading) {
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

  const transactionsStatusMessage = loadError || needsProfile
    ? ''
    : filteredTransactions.length === 0
      ? filter === 'all'
        ? 'No transactions found.'
        : `No ${filter} transactions found.`
      : filter === 'all'
        ? `Showing ${filteredTransactions.length} ${filteredTransactions.length === 1 ? 'transaction' : 'transactions'}.`
        : `Showing ${filteredTransactions.length} ${filter} ${filteredTransactions.length === 1 ? 'transaction' : 'transactions'}.`

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 text-ink font-body">
      <LiveRegion message={transactionsStatusMessage} />
      <div className="mb-8 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="eyebrow mb-2">Credits</p>
          <h1 className="app-page-title mb-2">Credit Transaction History</h1>
          <p className="app-page-subtitle">Track your credit usage, refills, bonuses, and refunds</p>
        </div>
        {!needsProfile && (
          <button
            type="button"
            onClick={fetchTransactions}
            className="app-btn-secondary app-btn-sm inline-flex shrink-0 items-center gap-2"
          >
            <RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />
            Refresh
          </button>
        )}
      </div>

      {/* Filter Buttons */}
      {!needsProfile && (
        <div className="surface-card p-4 mb-6">
          <div className="flex flex-wrap items-center gap-2">
            <Filter className="w-5 h-5 text-ink-subtle" />
            <span className="text-caption font-medium text-ink-muted">Filter:</span>
            <div className="flex flex-wrap gap-2">
              {['all', 'spend', 'refill', 'bonus', 'refund'].map(type => (
                <button type="button"
                  key={type}
                  aria-pressed={filter === type}
                  onClick={() => setFilter(type)}
                  className={`rounded-pill font-medium transition-all ${ filter === type ? 'app-btn-primary app-btn-sm rounded-pill' : 'app-btn-secondary app-btn-sm rounded-pill' }`}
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
          onRetry={fetchTransactions}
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
        {filteredTransactions.length > 0 ? (
          <div className="divide-y divide-hairline">
            {filteredTransactions.map((tx) => {
              const description = typeof tx.description === 'string' ? tx.description.trim() : ''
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
                          minute: '2-digit'
                        })}
                      </div>
                      {description && (
                        <div className="text-caption text-ink-muted mt-1">{description}</div>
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
              <button type="button"
                onClick={() => setFilter('all')}
                className="mt-2 text-caption font-semibold text-primary-600 dark:text-primary-400 hover:underline"
              >
                Clear filter
              </button>
            )}
          />
        )}
      </div>
      )}

      {/* Summary Card */}
      {!loadError && !needsProfile && transactionRows.length > 0 && (
        <div className="surface-card mt-6 p-6">
          <Heading level={2} variant="section" className="mb-4">Summary</Heading>
          <div className="grid grid-cols-3 gap-4">
            <div>
              <div className="text-caption text-ink-muted">Total Spent</div>
              <div className="text-title-lg font-bold text-ink">
                {transactionRows
                  .filter(tx => tx.transaction_type === 'spend')
                  .reduce((sum, tx) => sum + Math.abs(amountOf(tx)), 0)}
              </div>
            </div>
            <div>
              <div className="text-caption text-ink-muted">Total Refilled</div>
              <div className="text-title-lg font-bold text-ink">
                {transactionRows
                  .filter(tx => tx.transaction_type === 'refill')
                  .reduce((sum, tx) => sum + amountOf(tx), 0)}
              </div>
            </div>
            <div>
              <div className="text-caption text-ink-muted">Total Bonuses</div>
              {/* Bonuses keep their ledger sign: a negative bonus row is a debit,
                  not a positive contribution to this total. */}
              <div className="text-title-lg font-bold text-ink">
                {transactionRows
                  .filter(tx => tx.transaction_type === 'bonus')
                  .reduce((sum, tx) => sum + amountOf(tx), 0)}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default TransactionHistoryPage
