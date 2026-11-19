import { AlertTriangle, ChevronRight, Coins } from 'lucide-react'
import { getApiError } from '../../../shared/utils/apiError'

/**
 * AI credit balance.
 *
 * Three honest states behind the header: the balance, a failed read with the
 * real reason and a Retry wired to `onRetryCredits`, and the loading line while
 * the read is still in flight. A settled read with no payload is its own
 * "unavailable" state rather than an endless spinner.
 */
export default function CreditsSection({
  creditInfo,
  creditsError,
  loadingCredits = false,
  onRetryCredits,
  onViewHistory,
}) {
  const creditBalance = typeof creditInfo?.current_credits === 'number' ? creditInfo.current_credits : 0
  const deepAnalysisCost = creditInfo?.costs?.deep_analysis || 5
  const estimatedAnalyses = deepAnalysisCost > 0 ? Math.floor(creditBalance / deepAnalysisCost) : 0

  return (
    <section id="credits" className="surface-card p-8">
      <div className="flex items-center gap-3 mb-6">
        <div className="w-8 h-8 bg-yellow-100 dark:bg-yellow-500/15 rounded-pill flex items-center justify-center">
          <Coins className="w-5 h-5 text-yellow-600 dark:text-yellow-400" />
        </div>
        <h3 className="app-section-title">AI Credits</h3>
      </div>

      {creditInfo ? (
        <div>
          <div className="text-center py-8 rounded-card border border-amber-200 bg-amber-50/60 dark:border-amber-500/30 dark:bg-amber-500/10 mb-6">
            <div className="text-display-lg text-amber-600 dark:text-amber-400 mb-2">{creditBalance}</div>
            <p className="text-ink-muted font-medium">Tokens remaining</p>
            <p className="text-caption text-ink-muted mt-1">Estimated {estimatedAnalyses} deep career analyses</p>
            <p className="text-caption text-ink-subtle mt-2">
              Next refill in {creditInfo.next_refill_days}d {creditInfo.next_refill_hours}h
            </p>
          </div>
          <button type="button"
            onClick={onViewHistory}
            className="w-full px-6 py-3 text-primary-600 dark:text-primary-400 hover:text-primary-700 dark:hover:text-primary font-semibold flex items-center justify-center gap-2"
          >
            View Transaction History <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      ) : creditsError || !loadingCredits ? (
        <div
          role="alert"
          className="rounded-card border border-red-200 bg-red-50 p-4 text-caption text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="flex-1">
              <p className="font-semibold">Could not load your credit balance</p>
              <p className="mt-1">
                {creditsError
                  ? getApiError(creditsError, 'Your current balance is unknown.')
                  : 'Your current balance is unknown.'}
              </p>
              {onRetryCredits && (
                <button
                  type="button"
                  onClick={onRetryCredits}
                  className="app-btn-secondary app-btn-sm mt-3"
                >
                  Retry
                </button>
              )}
            </div>
          </div>
        </div>
      ) : (
        <p role="status" className="text-body text-ink-muted text-center py-8">
          Loading credit information...
        </p>
      )}
    </section>
  )
}
