import React, { useState, useEffect } from 'react'
import {
  Zap,
  Coins,
  Loader2
} from 'lucide-react'
import Modal from '../../../shared/components/Modal'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import CreditLimitNotice from '../../../shared/components/CreditLimitNotice'
import { loadCredits } from '../../../shared/api/queries'
import { useCachedQuery, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'

// Cooldown countdown shared by the header refresh button and the bypass modal.
export const CooldownTimer = React.memo(({ expiresAt, onCooldownEnd, className }) => {
  const [timeLeft, setTimeLeft] = useState('')

  useEffect(() => {
    if (!expiresAt) {
      setTimeLeft('')
      return undefined
    }

    const calculateTimeLeft = () => {
      const difference = +new Date(expiresAt) - +new Date()
      if (difference <= 0) {
        setTimeLeft('')
        if (onCooldownEnd) {
          onCooldownEnd()
        }
        return
      }

      const hours = Math.floor(difference / (1000 * 60 * 60))
      const minutes = Math.floor((difference / 1000 / 60) % 60)
      const seconds = Math.floor((difference / 1000) % 60)

      setTimeLeft(
        `${hours}h ${minutes.toString().padStart(2, '0')}m ${seconds.toString().padStart(2, '0')}s`
      )
    }

    calculateTimeLeft()
    const interval = setInterval(calculateTimeLeft, 1000)
    return () => clearInterval(interval)
  }, [expiresAt, onCooldownEnd])

  if (!timeLeft) return <span className={className}>calculating...</span>

  return (
    <span className={className}>
      {timeLeft}
    </span>
  )
})
CooldownTimer.displayName = 'CooldownTimer'

// Cooldown bypass confirmation modal. Controlled entirely via props; the
// native <dialog> supplies the top layer, focus containment and Esc/light
// dismiss, so there is no backdrop handler or body lock here.
export default function BypassModal({
  open,
  onClose,
  cooldownExpiresAt,
  onCooldownEnd,
  creditsBalance,
  bypassCost,
  recalcLoading,
  onConfirmBypass,
  error = '',
  isCreditError = false,
  creditError = null,
}) {
  const { data: cachedCredits } = useCachedQuery(CACHE_KEYS.credits, loadCredits, {
    enabled: false,
  })

  const isPremium = Boolean(cachedCredits?.is_premium)
  const nextRefillAt = cachedCredits?.next_refill_at ?? null
  const dailyResetAt = cachedCredits?.daily_reset_at ?? null
  const creditsUsedToday =
    typeof cachedCredits?.usage_today?.credits === 'number'
      ? cachedCredits.usage_today.credits
      : null
  const maxDailyCredits =
    typeof cachedCredits?.limits?.max_daily_credits === 'number' &&
    cachedCredits.limits.max_daily_credits > 0
      ? cachedCredits.limits.max_daily_credits
      : null
  const isDailyCappedPreflight =
    creditsUsedToday !== null &&
    maxDailyCredits !== null &&
    creditsUsedToday + bypassCost > maxDailyCredits
  const isLowBalancePreflight =
    creditsBalance !== null && creditsBalance < bypassCost

  const resolvedPostError = creditError
    ? {
        ...creditError,
        isPremium: creditError.isPremium || isPremium,
        canUpgradeToResolve:
          creditError.reason === 'daily_limit_reached' || creditError.isPremium || isPremium
            ? false
            : creditError.canUpgradeToResolve,
        nextRefillAt: creditError.nextRefillAt || nextRefillAt,
        dailyResetAt: creditError.dailyResetAt || dailyResetAt,
      }
    : isCreditError && error
      ? {
          status: 402,
          message: error,
          reason: /daily (?:usage )?limit reached/i.test(error)
            ? 'daily_limit_reached'
            : 'insufficient_credits',
          isPremium,
          canUpgradeToResolve: !isPremium && !/daily (?:usage )?limit reached/i.test(error),
          nextRefillAt,
          dailyResetAt,
        }
      : null

  const preflightError = isDailyCappedPreflight
    ? {
        status: 402,
        reason: 'daily_limit_reached',
        isPremium,
        canUpgradeToResolve: false,
        dailyResetAt,
        nextRefillAt,
        creditsUsedToday,
        maxDailyCredits,
        remainingToday: Math.max(0, maxDailyCredits - creditsUsedToday),
      }
    : isLowBalancePreflight
      ? {
          status: 402,
          reason: 'insufficient_credits',
          message: `You need at least ${bypassCost} credits to refresh early. Wait for your free refresh or weekly credit refill.`,
          isPremium,
          canUpgradeToResolve: !isPremium,
          nextRefillAt,
          dailyResetAt,
        }
      : null

  return (
    <Modal
      isOpen={open}
      onClose={onClose}
      size="md"
      title="Refresh Job Matches"
      footer={(
        <div className="flex flex-col gap-2 sm:flex-row">
          <button
            type="button"
            onClick={onClose}
            className="app-btn-secondary flex-1"
          >
            Wait for Free Refresh
          </button>
          <button
            type="button"
            disabled={recalcLoading || isLowBalancePreflight || isDailyCappedPreflight}
            onClick={onConfirmBypass}
            aria-busy={recalcLoading}
            className="app-btn-primary flex-1 text-sm"
          >
            {recalcLoading
              ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
              : <Coins className="h-4 w-4 shrink-0" aria-hidden="true" />}
            <span>Spend {bypassCost} Credits</span>
          </button>
        </div>
      )}
    >
      <div className="mb-4 h-1.5 w-full rounded-pill bg-primary-500/70" aria-hidden="true" />

      <div className="mb-4 flex items-center gap-3">
        <div className="rounded-card border border-warning/25 bg-warning/10 p-2.5 text-warning-ink shadow-soft-xs">
          <Zap className="w-6 h-6 animate-pulse" aria-hidden="true" />
        </div>
        <p className="text-caption text-ink-muted">Refresh your matches before the 24-hour wait ends</p>
      </div>

      <div className="space-y-4">
        <div className="p-4 bg-surface-sunken border border-hairline rounded-card">
          <p className="text-caption text-ink-muted leading-relaxed">
            You can refresh your job matches for <strong className="text-ink font-bold">free once every 24 hours</strong>. Wait for the timer to finish, or spend credits to update them now.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="bg-surface-sunken border border-hairline rounded-card p-3 flex flex-col justify-between">
            <span className="text-overline uppercase text-ink-subtle">Free Refresh In</span>
            <CooldownTimer
              expiresAt={cooldownExpiresAt}
              onCooldownEnd={onCooldownEnd}
              className="text-base font-extrabold text-warning-ink mt-1 font-mono"
            />
          </div>
          <div className="bg-surface-sunken border border-hairline rounded-card p-3 flex flex-col justify-between">
            <span className="text-overline uppercase text-ink-subtle">Your Balance</span>
            <span className="text-base font-extrabold text-ink mt-1">
              {creditsBalance !== null ? `${creditsBalance} Credits` : 'Loading...'}
            </span>
          </div>
        </div>

        <div className="p-4 bg-warning/10 border border-warning/20 rounded-card flex items-center justify-between shadow-soft-xs">
          <div className="flex items-center gap-2">
            <Coins className="w-5 h-5 shrink-0 text-warning-ink" aria-hidden="true" />
            <div>
              <div className="text-caption font-bold text-ink">Early Refresh Cost</div>
              <div className="text-[10px] text-ink-subtle font-semibold">Updates your job matches right away</div>
            </div>
          </div>
          <div className="text-title font-bold text-warning-ink">
            -{bypassCost} Credits
          </div>
        </div>

        {/* A failed paid refresh is reported here, inside the top-layer dialog.
            A toast raised behind a native <dialog> is invisible and expires
            before the user dismisses it. */}
        {resolvedPostError ? (
          <CreditLimitNotice error={resolvedPostError} onActionClick={onClose} />
        ) : error ? (
          <ErrorNotice message={error} />
        ) : null}

        {!resolvedPostError && preflightError && (
          <CreditLimitNotice
            error={preflightError}
            title={
              preflightError.reason === 'daily_limit_reached'
                ? 'Daily usage limit reached'
                : 'Insufficient Credits'
            }
            titleLevel={3}
            onActionClick={onClose}
          />
        )}
      </div>
    </Modal>
  )
}
