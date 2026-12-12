import { useState, useEffect } from 'react'
import { motion } from 'framer-motion'
import { ArrowDown, Gift, Clock, Filter, RefreshCw, AlertTriangle } from 'lucide-react'
import api from '../../../shared/api/api'
import EmptyState from '../../../shared/components/EmptyState'
import { getApiError } from '../../../shared/utils/apiError'
import { logApiFailure } from '../../../shared/utils/apiRetry'

const TransactionHistoryPage = () => {
  const [transactions, setTransactions] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [filter, setFilter] = useState('all') // 'all', 'spend', 'refill', 'bonus'

  useEffect(() => {
    fetchTransactions()
  }, [])

  const fetchTransactions = async () => {
    try {
      setLoading(true)
      setLoadError('')
      const response = await api.get('/api/credits/transactions')
      setTransactions(Array.isArray(response.data) ? response.data : [])
    } catch (error) {
      logApiFailure('Error fetching transactions:', error)
      // A failed read must never be presented as "you have no transactions".
      setLoadError(getApiError(error, 'Unable to load your credit history'))
    } finally {
      setLoading(false)
    }
  }

  const filteredTransactions = transactions.filter(tx => {
    if (filter === 'all') return true
    return tx.transaction_type === filter
  })

  // The ledger stores the real sign (spends and negative adjustments are
  // negative). Never infer a credit from `transaction_type` alone: a bonus can
  // be a debit. A `spend` row is always a debit even if an older row carries a
  // positive magnitude.
  const amountOf = (tx) => {
    const value = Number(tx?.amount)
    return Number.isFinite(value) ? value : 0
  }

  const isDebit = (tx) => amountOf(tx) < 0 || tx?.transaction_type === 'spend'

  const getTypeIcon = (type, tx) => {
    if (isDebit(tx)) return <ArrowDown className="w-5 h-5 text-red-500" />
    switch (type) {
      case 'spend':
        return <ArrowDown className="w-5 h-5 text-red-500" />
      case 'refill':
        return <RefreshCw className="w-5 h-5 text-green-500" />
      case 'bonus':
        return <Gift className="w-5 h-5 text-yellow-500" />
      default:
        return <Clock className="w-5 h-5 text-ink-subtle" />
    }
  }

  const getTypeColor = (type, tx) => {
    if (isDebit(tx)) {
      return 'text-red-600 bg-red-50 border-red-200 dark:text-red-300 dark:bg-red-500/10 dark:border-red-500/30'
    }
    switch (type) {
      case 'spend':
        return 'text-red-600 bg-red-50 border-red-200 dark:text-red-300 dark:bg-red-500/10 dark:border-red-500/30'
      case 'refill':
        return 'text-green-600 bg-green-50 border-green-200 dark:text-green-300 dark:bg-green-500/10 dark:border-green-500/30'
      case 'bonus':
        return 'text-yellow-600 bg-yellow-50 border-yellow-200 dark:text-yellow-300 dark:bg-yellow-500/10 dark:border-yellow-500/30'
      default:
        return 'text-ink-muted bg-surface-sunken border-hairline'
    }
  }

  const getActivityLabel = (activityType) => {
    const labels = {
      full_interview: 'Full Interview',
      micro_session: 'Micro Practice',
      coding_question: 'Coding Question',
      project_idea: 'Project Idea',
      weekly_refill: 'Weekly Refill',
      improvement_bonus: 'Improvement Bonus',
      admin_adjustment: 'Admin Adjustment',
      initial_credit: 'Initial Credits'
    }
    return labels[activityType] || activityType
  }

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-8">
        <div className="surface-card p-6">
          <div className="animate-pulse space-y-4">
            <div className="h-6 bg-surface-sunken rounded-card w-1/4"></div>
            {[...Array(5)].map((_, i) => (
              <div key={i} className="h-20 bg-surface-sunken rounded-card"></div>
            ))}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 text-ink font-body">
      <div className="mb-8 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <p className="eyebrow mb-2">Credits</p>
          <h1 className="app-page-title mb-2">Credit Transaction History</h1>
          <p className="app-page-subtitle">Track your credit usage, refills, and bonuses</p>
        </div>
        <button
          type="button"
          onClick={fetchTransactions}
          className="app-btn-secondary app-btn-sm inline-flex shrink-0 items-center gap-2"
        >
          <RefreshCw className="h-4 w-4 shrink-0" aria-hidden="true" />
          Refresh
        </button>
      </div>

      {/* Filter Buttons */}
      <div className="surface-card p-4 mb-6">
        <div className="flex items-center space-x-2">
          <Filter className="w-5 h-5 text-ink-subtle" />
          <span className="text-caption font-medium text-ink-muted">Filter:</span>
          <div className="flex space-x-2">
            {['all', 'spend', 'refill', 'bonus'].map(type => (
              <button type="button"
                key={type}
                onClick={() => setFilter(type)}
                className={`rounded-pill font-medium transition-all ${ filter === type ? 'app-btn-primary app-btn-sm rounded-pill' : 'app-btn-secondary app-btn-sm rounded-pill' }`}
              >
                {type.charAt(0).toUpperCase() + type.slice(1)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {loadError && (
        <div
          role="alert"
          className="mb-6 flex flex-col gap-3 rounded-card border border-red-200 bg-red-50 p-4 text-caption text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300 sm:flex-row sm:items-start sm:justify-between"
        >
          <span className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              <span className="block font-semibold">Could not load your credit history</span>
              <span className="mt-1 block">{loadError}</span>
            </span>
          </span>
          <button
            type="button"
            onClick={fetchTransactions}
            className="app-btn-secondary app-btn-sm shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Transactions List */}
      {!loadError && (
      <div className="surface-card overflow-hidden">
        {filteredTransactions.length > 0 ? (
          <div className="divide-y divide-hairline">
            {filteredTransactions.map((tx) => (
              <motion.div
                key={tx.id}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
 className="p-4 hov-surface transition-colors"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-4 flex-1">
                    <div className={`p-2 rounded-card border ${getTypeColor(tx.transaction_type, tx)}`}>
                      {getTypeIcon(tx.transaction_type, tx)}
                    </div>
                    <div className="flex-1">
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
                      {tx.notes && (
                        <div className="text-caption text-ink-muted mt-1">{tx.notes}</div>
                      )}
                    </div>
                  </div>
                  <div className="text-right">
                    <div
                      className={`text-title-lg font-bold ${
                        isDebit(tx)
                          ? 'text-red-600 dark:text-red-400'
                          : 'text-green-600 dark:text-green-400'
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
              </motion.div>
            ))}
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
      {!loadError && transactions.length > 0 && (
        <div className="mt-6 rounded-panel bg-primary-800 p-6 text-white shadow-soft-sm">
          <h3 className="text-title mb-4">Summary</h3>
          <div className="grid grid-cols-3 gap-4">
            <div>
              <div className="text-caption text-white/80">Total Spent</div>
              <div className="text-title-lg font-bold">
                {transactions
                  .filter(tx => tx.transaction_type === 'spend')
                  .reduce((sum, tx) => sum + Math.abs(amountOf(tx)), 0)}
              </div>
            </div>
            <div>
              <div className="text-caption text-white/80">Total Refilled</div>
              <div className="text-title-lg font-bold">
                {transactions
                  .filter(tx => tx.transaction_type === 'refill')
                  .reduce((sum, tx) => sum + amountOf(tx), 0)}
              </div>
            </div>
            <div>
              <div className="text-caption text-white/80">Total Bonuses</div>
              {/* Bonuses keep their ledger sign: a negative bonus row is a debit,
                  not a positive contribution to this total. */}
              <div className="text-title-lg font-bold">
                {transactions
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
