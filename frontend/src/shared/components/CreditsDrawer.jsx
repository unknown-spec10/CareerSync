import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, ArrowDown, Gift, RefreshCw, RotateCcw } from 'lucide-react'
import ErrorNotice from './ErrorNotice'
import Modal from './Modal'
import ProgressBar from './ProgressBar'
import api from '../api/api'
import { getApiError } from '../utils/apiError'
import { creditActivityLabel, creditAmount, isCreditDebit } from '../utils/credits'

const PREVIEW_ROWS = 4

/**
 * The single place to see credits: balance, weekly allowance, per-action costs,
 * plan and recent ledger rows. Opened from the sidebar wallet (and the mobile
 * wallet).
 *
 * It owns every state the balance read can be in, so no other page has to:
 * - ready          the normal view
 * - loading        first read in flight (a background revalidation is not this)
 * - error          the read failed; the real reason plus a Retry wired to the
 *                  shared `refetch`
 * - no balance     404, i.e. a student with no applicant row yet. That is
 *                  onboarding, not a failure: no Retry that can only repeat it.
 */
export default function CreditsDrawer({
  isOpen,
  onClose,
  credits,
  creditsError,
  creditsLoading = false,
  onRetry,
}) {
  const [transactions, setTransactions] = useState(null)
  const [historyError, setHistoryError] = useState('')
  const [historyRefreshing, setHistoryRefreshing] = useState(false)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const requestSeqRef = useRef(0)
  const dailyUsageLabelId = useId()

  const isReady = Boolean(credits) && !creditsError
  // Primitive balance signature so revalidating `credits` with an equal-valued
  // object does not trigger duplicate transaction fetches while genuine
  // balance, plan, or daily-usage updates refresh recent activity in place.
  const balanceSignature = isReady
    ? `${credits?.current_credits ?? ''}|${credits?.weekly_limit ?? ''}|${Boolean(credits?.is_premium)}|${credits?.usage_today?.credits ?? ''}`
    : null
  // `useCachedQuery` stores the thrown Error, not a string.
  const creditsErrorMessage = creditsError
    ? (creditsError.message || String(creditsError))
    : ''

  useEffect(() => {
    if (!isOpen || !isReady || balanceSignature === null) return undefined
    const requestId = ++requestSeqRef.current
    let alive = true
    setHistoryRefreshing(true)
    setHistoryError('')
    api
      .get('/api/credits/transactions', { params: { limit: PREVIEW_ROWS }, cacheFor: 0 })
      .then(({ data }) => {
        if (!alive || requestSeqRef.current !== requestId) return
        setTransactions(Array.isArray(data) ? data : [])
      })
      .catch((err) => {
        if (!alive || requestSeqRef.current !== requestId) return
        setHistoryError(getApiError(err, 'Could not load your credit history.'))
      })
      .finally(() => {
        if (!alive || requestSeqRef.current !== requestId) return
        setHistoryRefreshing(false)
      })
    return () => {
      alive = false
    }
  }, [isOpen, isReady, balanceSignature, refreshNonce])

  const refreshHistory = () => {
    setRefreshNonce((count) => count + 1)
  }

  const balance = credits?.current_credits ?? 0
  const weeklyLimit = credits?.weekly_limit ?? 0
  const isPremium = Boolean(credits?.is_premium)
  const refillDays = credits?.next_refill_days
  const refillHours = credits?.next_refill_hours
  const hasRefill = Number.isFinite(refillDays) || Number.isFinite(refillHours)
  const carriesOver = weeklyLimit > 0 && balance > weeklyLimit
  const fillPercent = weeklyLimit > 0 ? Math.min(100, Math.max(0, (balance / weeklyLimit) * 100)) : 0
  const barTone = fillPercent >= 50 ? 'bg-success' : fillPercent >= 25 ? 'bg-warning' : 'bg-error'

  const dailyUsed = credits?.usage_today?.credits
  const dailyLimit = credits?.limits?.max_daily_credits
  const hasDailyLimit = typeof dailyLimit === 'number' && dailyLimit > 0
  const dailyUsedSafe = typeof dailyUsed === 'number' ? dailyUsed : 0
  const dailyPercent = hasDailyLimit
    ? Math.min(100, Math.max(0, (dailyUsedSafe / dailyLimit) * 100))
    : 0
  const dailyBarTone =
    dailyPercent >= 100 ? 'bg-error' : dailyPercent >= 75 ? 'bg-warning' : 'bg-primary'

  // Only quote prices the backend actually returns; never invent a cost.
  const costs = [
    typeof credits?.costs?.full_interview === 'number'
      ? `${credits.costs.full_interview} credits per live mock`
      : null,
    typeof credits?.costs?.learning_path === 'number'
      ? `${credits.costs.learning_path} credits per learning path`
      : null,
  ].filter(Boolean)

  const renderBody = () => {
    if (creditsError) {
      return (
        <div role="alert" className="flex flex-col gap-3 rounded-card border border-error/25 bg-error/10 p-4 text-caption text-error-ink">
          <span className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0">
              <span className="block font-semibold">Could not load your credit balance</span>
              <span className="mt-1 block">{creditsErrorMessage}</span>
            </span>
          </span>
          {onRetry && (
            <button type="button" onClick={onRetry} className="app-btn-secondary app-btn-sm self-start">
              Retry
            </button>
          )}
        </div>
      )
    }

    if (creditsLoading && !credits) {
      return (
        <div className="flex flex-col gap-3" aria-hidden="true">
          <div className="h-10 w-32 animate-pulse rounded-card bg-surface-sunken" />
          <div className="h-2 w-full animate-pulse rounded-pill bg-surface-sunken" />
          <div className="h-9 w-full animate-pulse rounded-card bg-surface-sunken" />
        </div>
      )
    }

    if (!credits) {
      return (
        <div className="rounded-card border border-hairline bg-surface-sunken p-4">
          <p className="text-caption font-semibold text-ink">No credits yet</p>
          <p className="mt-1 text-caption text-ink-muted">
            Upload a resume to set up your profile and receive your weekly credits.
          </p>
          <Link to="/student/profile" onClick={onClose} className="app-btn-secondary app-btn-sm mt-3">
            Go to profile
          </Link>
        </div>
      )
    }

    return (
      <>
        <div>
          <div className="flex items-baseline gap-2">
            <span className="font-display text-display-lg font-bold tabular-nums text-ink">{balance}</span>
            <span className="text-caption text-ink-muted">credits available</span>
          </div>
          <p className="mt-1 text-caption text-ink-subtle">
            {weeklyLimit > 0 ? `${weeklyLimit} per week` : 'Weekly allowance unavailable'}
            {hasRefill ? ` · next refill in ${refillDays ?? 0}d ${refillHours ?? 0}h` : ''}
          </p>
          {weeklyLimit > 0 && (
            <ProgressBar
              role="meter"
              value={balance}
              min={0}
              max={weeklyLimit}
              label="Weekly credit balance"
              valueText={`${balance} of ${weeklyLimit} weekly credits`}
              className="mt-3 h-2 w-full overflow-hidden rounded-pill bg-surface-sunken"
              barClassName={`h-full rounded-pill ${barTone}`}
            />
          )}
          {costs.length > 0 && (
            <p className="mt-2 text-caption text-ink-subtle">{costs.join(' · ')}</p>
          )}
          {carriesOver && (
            <p className="mt-2 text-caption text-ink-subtle">
              Above the weekly allowance — this includes credits carried over from earlier weeks.
            </p>
          )}
          {hasDailyLimit && (
            <div className="mt-4 rounded-card border border-hairline bg-surface-sunken px-3.5 py-3">
              <div className="flex items-center justify-between gap-2 text-caption">
                <span id={dailyUsageLabelId} className="font-semibold text-ink">Daily usage</span>
                <span className="tabular-nums text-ink-muted">
                  {dailyUsedSafe} / {dailyLimit} credits today
                </span>
              </div>
              <ProgressBar
                role="meter"
                value={dailyUsedSafe}
                min={0}
                max={dailyLimit}
                labelledBy={dailyUsageLabelId}
                valueText={`${dailyUsedSafe} of ${dailyLimit} credits used today`}
                className="mt-2 h-1.5 w-full overflow-hidden rounded-pill bg-surface-raised"
                barClassName={`h-full rounded-pill ${dailyBarTone}`}
              />
            </div>
          )}
        </div>

        <div className="flex items-center justify-between gap-3 rounded-card border border-hairline px-4 py-3">
          <div className="min-w-0">
            <p className="app-label">Plan</p>
            <p className="truncate text-caption font-semibold text-ink">
              {isPremium
                ? credits?.demo_switching_enabled
                  ? 'Practice Pro (demo)'
                  : 'Practice Pro'
                : 'Free Student'}
            </p>
          </div>
          <Link to="/dashboard/upgrade" onClick={onClose} className="app-btn-secondary app-btn-sm shrink-0">
            Change plan
          </Link>
        </div>

        <div>
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <p className="app-label">Recent activity</p>
              <button
                type="button"
                onClick={refreshHistory}
                disabled={historyRefreshing}
                aria-label="Refresh recent activity"
                className="inline-flex h-6 w-6 items-center justify-center rounded-pill text-ink-subtle transition-colors hover:bg-surface-sunken hover:text-ink disabled:cursor-wait disabled:opacity-60"
              >
                <RefreshCw
                  aria-hidden="true"
                  className={`h-3.5 w-3.5 ${historyRefreshing ? 'animate-spin' : ''}`}
                />
              </button>
              {historyRefreshing && transactions !== null && (
                <span role="status" aria-live="polite" className="text-[11px] text-ink-subtle">
                  Refreshing…
                </span>
              )}
            </div>
            <Link
              to="/dashboard/credits/transactions"
              onClick={onClose}
              className="text-caption font-semibold text-primary-700 hover:underline dark:text-primary-300"
            >
              View all
            </Link>
          </div>

          {historyError && (
            <ErrorNotice
              message={historyError}
              onRetry={refreshHistory}
              className={transactions !== null ? 'mb-3 p-3' : 'p-3'}
            />
          )}

          {transactions === null && !historyError ? (
            <div role="status" className="flex flex-col gap-3">
              <span className="sr-only">Loading recent credit activity...</span>
              {[0, 1, 2].map((row) => (
                <div key={row} aria-hidden="true" className="h-9 animate-pulse rounded-card bg-surface-sunken" />
              ))}
            </div>
          ) : transactions === null ? null : transactions.length === 0 ? (
            <p className="text-caption text-ink-muted">No credit activity yet.</p>
          ) : (
            <ul
              aria-busy={historyRefreshing || undefined}
              className={`divide-y divide-hairline transition-opacity ${historyRefreshing ? 'opacity-70' : ''}`}
            >
              {transactions.slice(0, PREVIEW_ROWS).map((tx, index) => {
                const debit = isCreditDebit(tx)
                const amount = Math.abs(creditAmount(tx))
                const Icon =
                  tx.transaction_type === 'refill'
                    ? RefreshCw
                    : tx.transaction_type === 'bonus'
                      ? Gift
                      : tx.transaction_type === 'refund'
                        ? RotateCcw
                        : ArrowDown
                const createdAt = tx.created_at ? new Date(tx.created_at) : null
                return (
                  <li
                    key={tx.id ?? `${tx.created_at ?? index}-${index}`}
                    className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-card border ${
                          debit
                            ? 'border-error/25 bg-error/10 text-error-ink'
                            : 'border-success/25 bg-success/10 text-success-ink'
                        }`}
                      >
                        <Icon className="h-4 w-4" aria-hidden="true" />
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-caption font-semibold text-ink">
                          {creditActivityLabel(tx.activity_type)}
                        </p>
                        {createdAt && (
                          <p className="truncate text-[11px] text-ink-subtle">
                            {createdAt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                          </p>
                        )}
                      </div>
                    </div>
                    <span
                      className={`shrink-0 text-caption font-semibold tabular-nums ${
                        debit ? 'text-error-ink' : 'text-success-ink'
                      }`}
                    >
                      {debit ? '−' : '+'}
                      {amount}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </>
    )
  }

  return (
    <Modal isOpen={isOpen} onClose={onClose} size="md" title="AI Credits">
      <div className="flex flex-col gap-5">{renderBody()}</div>
    </Modal>
  )
}
