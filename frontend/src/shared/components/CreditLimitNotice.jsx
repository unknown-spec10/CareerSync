import { Link } from 'react-router-dom'
import ErrorNotice from './ErrorNotice'
import {
  formatLocalRefillDate,
  formatLocalResetTime,
  getNextUtcMidnightIso,
} from '../utils/creditTiming'

const DEFAULT_DAILY_CAP = 20

/**
 * Shared inline recovery notice for HTTP 402 credit blocks and pre-flight
 * quota checks across all credit-gated surfaces.
 *
 * Wraps `ErrorNotice` and chooses honest recovery guidance based on the
 * structured backend reason and plan tier:
 * - `daily_limit_reached`: local reset time, explanation that upgrading does
 *   not lift the shared 20-credit daily cap, zero-credit alternatives, and NO
 *   `See plans` link.
 * - Practice Pro shortfall (`isPremium === true`): acknowledges Practice Pro
 *   is active, shows the next weekly refill date, and omits `See plans`.
 * - Free Student shortfall (`canUpgradeToResolve === true`): shows shortfall,
 *   next weekly refill date (when present), and a `See plans` link.
 */
export default function CreditLimitNotice({
  error,
  title,
  titleLevel,
  onActionClick,
  className = '',
}) {
  if (!error) return null

  const reason = error.reason || 'insufficient_credits'
  const isDailyCap = reason === 'daily_limit_reached'
  const isDailyGenerationCap = reason === 'daily_generation_limit_reached'
  const isWeeklyInterviewLimit = reason === 'weekly_interview_limit_reached'
  const isChargeFailed = reason === 'credit_charge_failed'
  const isPremium = Boolean(error.isPremium)
  const canUpgrade =
    !isDailyCap &&
    !isDailyGenerationCap &&
    !isChargeFailed &&
    !isPremium &&
    (typeof error.canUpgradeToResolve === 'boolean' ? error.canUpgradeToResolve : true)

  const dailyCap =
    typeof error.maxDailyCredits === 'number' && error.maxDailyCredits > 0
      ? error.maxDailyCredits
      : DEFAULT_DAILY_CAP
  const usedToday =
    typeof error.creditsUsedToday === 'number' ? error.creditsUsedToday : null
  const resetInfo = isDailyCap
    ? formatLocalResetTime(error.dailyResetAt || getNextUtcMidnightIso())
    : null
  const refillLabel = formatLocalRefillDate(error.nextRefillAt)

  const resolvedTitle =
    title ||
    (isDailyCap
      ? 'Daily usage limit reached'
      : isDailyGenerationCap
        ? 'Daily learning path limit reached'
        : isChargeFailed
          ? 'Could not complete credit charge'
          : isWeeklyInterviewLimit
            ? 'Weekly interview limit reached'
            : isPremium
              ? 'Weekly credits used'
              : 'Insufficient credits')

  const renderBody = () => {
    if (isDailyGenerationCap) {
      return (
        <span className="block space-y-1">
          {error.message && <span className="block">{error.message}</span>}
        </span>
      )
    }

    if (isChargeFailed) {
      return (
        <span className="block space-y-1">
          {error.message && <span className="block">{error.message}</span>}
        </span>
      )
    }

    if (isDailyCap) {
      return (
        <span className="block space-y-3">
          <span className="block tabular-nums">
            {usedToday !== null ? (
              <>You have used {usedToday} of {dailyCap} daily credits today. </>
            ) : error.message ? (
              <>{error.message} </>
            ) : null}
            {resetInfo && (
              <>Your daily cap resets at {resetInfo.fullLabel}. </>
            )}
            Upgrading your plan does not change the {dailyCap}-credit daily cap.
          </span>
          <span className="flex flex-wrap items-center gap-2">
            <Link
              to="/student/profile"
              onClick={onActionClick}
              className="app-btn-secondary app-btn-sm tabular-nums"
            >
              Review Resume (0 credits)
            </Link>
            <Link
              to="/jobs"
              onClick={onActionClick}
              className="app-btn-secondary app-btn-sm"
            >
              Browse Jobs
            </Link>
          </span>
        </span>
      )
    }

    if (isPremium) {
      return (
        <span className="block space-y-1 tabular-nums">
          {error.message && <span className="block">{error.message}</span>}
          <span className="block">
            Practice Pro is active on your account.
            {refillLabel
              ? ` Your weekly credits refill on ${refillLabel}.`
              : ' Wait for your next weekly credit refill.'}
          </span>
        </span>
      )
    }

    return (
      <span className="block space-y-1 tabular-nums">
        {error.message && <span className="block">{error.message}</span>}
        {refillLabel && (
          <span className="block">Next weekly refill: {refillLabel}.</span>
        )}
      </span>
    )
  }

  return (
    <ErrorNotice
      className={className}
      title={resolvedTitle}
      titleLevel={titleLevel}
      action={
        canUpgrade
          ? { to: '/dashboard/upgrade', label: 'See plans', onClick: onActionClick }
          : undefined
      }
    >
      {renderBody()}
    </ErrorNotice>
  )
}
