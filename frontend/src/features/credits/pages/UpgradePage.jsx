import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CreditCard,
  ExternalLink,
  FileText,
  Info,
  Loader2,
  Package,
  Sparkles,
  Zap,
} from 'lucide-react'

import api from '../../../shared/api/api'
import { loadCredits } from '../../../shared/api/queries'
import { useToast } from '../../../shared/hooks/useToast'
import { useCachedQuery, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'
import { ToastContainer } from '../../../shared/components/Toast'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import Heading from '../../../shared/components/Heading'
import { getApiError } from '../../../shared/utils/apiError'
import {
  formatLocalRefillDate,
  formatLocalResetTime,
  getNextUtcMidnightIso,
} from '../../../shared/utils/creditTiming'

const FREE_WEEKLY_CREDITS = 60
const DEFAULT_FREE_DAILY_CAP = 20
const DEFAULT_PRO_DAILY_CAP = 20

export default function UpgradePage() {
  const [processingAction, setProcessingAction] = useState(null)
  const [confirmDowngradeOpen, setConfirmDowngradeOpen] = useState(false)
  const [searchParams, setSearchParams] = useSearchParams()

  const toast = useToast()
  const processing = processingAction !== null

  // The shared read (and its error policy) lives in `shared/api/queries.js`.
  // This page's own rule is about the *display*: only a failed first read hides
  // the plan comparison, because a balance we never had is not a claim we can
  // make — a failed revalidation behind an already-rendered balance keeps it.
  const {
    data,
    error: queryError,
    loading,
    refetch,
  } = useCachedQuery(CACHE_KEYS.credits, loadCredits)

  const checkoutState = searchParams.get('checkout')
  useEffect(() => {
    if (checkoutState === 'success') {
      invalidate(CACHE_KEYS.credits)
      toast.success('Payment received! Your credits and plan will update as soon as confirmation completes.')
      const next = new URLSearchParams(searchParams)
      next.delete('checkout')
      next.delete('session_id')
      setSearchParams(next, { replace: true })
    } else if (checkoutState === 'canceled') {
      toast.info('Checkout was canceled. No payment was taken.')
      const next = new URLSearchParams(searchParams)
      next.delete('checkout')
      setSearchParams(next, { replace: true })
    }
  }, [checkoutState, searchParams, setSearchParams, toast])

  const balance = data ?? null
  const currentCredits = balance?.current_credits ?? 0
  const forfeitedCredits = Math.max(0, currentCredits - FREE_WEEKLY_CREDITS)
  const serverDailyCap = balance?.limits?.max_daily_credits
  const freeDailyCap = !balance?.is_premium && serverDailyCap ? serverDailyCap : DEFAULT_FREE_DAILY_CAP
  const proDailyCap = balance?.is_premium && serverDailyCap ? serverDailyCap : DEFAULT_PRO_DAILY_CAP
  const activeDailyCap = balance?.is_premium ? proDailyCap : freeDailyCap
  const dailyUsedToday = typeof balance?.usage_today?.credits === 'number' ? balance.usage_today.credits : 0
  const dailyResetInfo = formatLocalResetTime(balance?.daily_reset_at || getNextUtcMidnightIso())
  const nextRefillLabel = formatLocalRefillDate(balance?.next_refill_at)
  const fallbackRefillLabel =
    Number.isFinite(balance?.next_refill_days) || Number.isFinite(balance?.next_refill_hours)
      ? `In ${balance?.next_refill_days ?? 0}d ${balance?.next_refill_hours ?? 0}h`
      : 'Refills every 7 days'
  const weeklyRefillDisplay = nextRefillLabel || fallbackRefillLabel
  const dailyCapCopy = proDailyCap === freeDailyCap
    ? `your daily usage limit stays at ${freeDailyCap} credits per day.`
    : `your daily usage limit will drop from ${proDailyCap} to ${freeDailyCap} credits per day.`
  const downgradeMessage = forfeitedCredits > 0
    ? `Switching to Free Student caps your balance at ${FREE_WEEKLY_CREDITS} credits. You will immediately lose ${forfeitedCredits} ${forfeitedCredits === 1 ? 'credit' : 'credits'} (from ${currentCredits} to ${FREE_WEEKLY_CREDITS}) and ${dailyCapCopy}`
    : `Switching to Free Student caps your balance at ${FREE_WEEKLY_CREDITS} credits. You will lose 0 credits (your current balance of ${currentCredits} credits will stay the same) and ${dailyCapCopy}`

  const checkoutEnabled = Boolean(balance?.checkout_enabled)
  const portalEnabled = Boolean(balance?.portal_enabled)
  const demoSwitchingEnabled = Boolean(balance?.demo_switching_enabled)
  const creditPacks = Array.isArray(balance?.credit_packs) ? balance.credit_packs : []
  const billingUnavailable = balance !== null && !checkoutEnabled && !demoSwitchingEnabled

  // A failed revalidation of an already-rendered balance keeps the cards; only
  // a failed first read hides the plan comparison.
  const loadError = balance === null && queryError
    ? getApiError(queryError, 'Unable to load your credit account details')
    : ''
  const needsProfile = !loadError && balance === null

  const handleCheckout = async (payload, actionKey) => {
    try {
      setProcessingAction(actionKey)
      const res = await api.post('/api/billing/checkout-session', payload)
      const checkoutUrl = res.data?.url
      if (!checkoutUrl) {
        toast.error('Checkout session could not be started.')
        return
      }
      window.location.assign(checkoutUrl)
    } catch (err) {
      toast.error(getApiError(err, 'Unable to start Stripe Checkout'))
    } finally {
      setProcessingAction(null)
    }
  }

  const handleOpenPortal = async () => {
    try {
      setProcessingAction('portal')
      const res = await api.post('/api/billing/portal-session')
      const portalUrl = res.data?.url
      if (!portalUrl) {
        toast.error('Billing portal could not be opened.')
        return
      }
      window.location.assign(portalUrl)
    } catch (err) {
      toast.error(getApiError(err, 'Unable to open billing portal'))
    } finally {
      setProcessingAction(null)
    }
  }

  const handleDemoUpgrade = async () => {
    try {
      setProcessingAction('demo-upgrade')
      const res = await api.post('/api/credits/upgrade')
      // The header wallet and every other credits consumer share this entry.
      invalidate(CACHE_KEYS.credits)
      // Never state a number the server did not return.
      const weeklyLimit = res.data?.weekly_limit ?? res.data?.weekly_credit_limit
      toast.success(
        weeklyLimit
          ? `Pro plan activated (demo). Weekly credits refilled to ${weeklyLimit}.`
          : 'Pro plan activated (demo).'
      )
    } catch (err) {
      toast.error(getApiError(err, 'Upgrade activation failed'))
    } finally {
      setProcessingAction(null)
    }
  }

  const handleDemoDowngrade = async () => {
    try {
      setProcessingAction('demo-downgrade')
      await api.post('/api/credits/downgrade')
      setConfirmDowngradeOpen(false)
      invalidate(CACHE_KEYS.credits)
      toast.success('Switched back to the Free tier (demo).')
    } catch (err) {
      setConfirmDowngradeOpen(false)
      toast.error(getApiError(err, 'Downgrade adjustment failed'))
    } finally {
      setProcessingAction(null)
    }
  }

  const renderFreeAction = () => {
    if (needsProfile) {
      return (
        <Link
          to="/student/profile"
          className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2"
        >
          <span>Upload resume to unlock</span>
        </Link>
      )
    }

    if (!balance?.is_premium) {
      return (
        <button
          type="button"
          disabled
          className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2 cursor-not-allowed"
        >
          <span>Current Active Plan</span>
        </button>
      )
    }

    if (portalEnabled) {
      return (
        <button
          type="button"
          onClick={handleOpenPortal}
          disabled={processing}
          aria-busy={processingAction === 'portal'}
          className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2 active:scale-95 duration-200"
        >
          {processingAction === 'portal' ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
          ) : (
            <ExternalLink className="h-4 w-4 shrink-0" />
          )}
          <span>Manage plan in billing portal</span>
        </button>
      )
    }

    if (demoSwitchingEnabled) {
      return (
        <button
          type="button"
          onClick={() => setConfirmDowngradeOpen(true)}
          disabled={processing}
          aria-busy={processingAction === 'demo-downgrade'}
          className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2 active:scale-95 duration-200"
        >
          {processingAction === 'demo-downgrade' ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
          ) : (
            <ArrowRight className="h-4 w-4 shrink-0" />
          )}
          <span>Switch to Free Tier</span>
        </button>
      )
    }

    return (
      <button
        type="button"
        disabled
        className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2 cursor-not-allowed"
      >
        <span>Plan changes unavailable</span>
      </button>
    )
  }

  const renderProAction = () => {
    if (needsProfile) {
      return (
        <Link
          to="/student/profile"
          className="app-btn-sm inline-flex w-full items-center justify-center gap-2 rounded-pill border border-white/35 text-caption font-semibold text-white transition-colors hover:bg-primary-700"
        >
          <span>Upload resume to unlock Pro</span>
        </Link>
      )
    }

    if (balance?.is_premium) {
      if (portalEnabled) {
        return (
          <button
            type="button"
            onClick={handleOpenPortal}
            disabled={processing}
            aria-busy={processingAction === 'portal'}
            className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2 active:scale-95 duration-200"
          >
            {processingAction === 'portal' ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
            ) : (
              <CreditCard className="h-4 w-4 shrink-0" />
            )}
            <span>Manage billing</span>
          </button>
        )
      }
      return (
        <button
          type="button"
          disabled
          className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2 cursor-not-allowed"
        >
          <span>Pro Plan Activated</span>
        </button>
      )
    }

    if (checkoutEnabled) {
      return (
        <button
          type="button"
          onClick={() => handleCheckout({ mode: 'subscription' }, 'pro')}
          disabled={processing}
          aria-busy={processingAction === 'pro'}
          className="app-btn-primary app-btn-sm inline-flex w-full items-center justify-center gap-2 shadow-soft-sm active:scale-95 duration-200"
        >
          {processingAction === 'pro' ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
          ) : (
            <ArrowRight className="h-4 w-4 shrink-0" />
          )}
          <span>Upgrade to Practice Pro</span>
        </button>
      )
    }

    if (demoSwitchingEnabled) {
      return (
        <button
          type="button"
          onClick={handleDemoUpgrade}
          disabled={processing}
          aria-busy={processingAction === 'demo-upgrade'}
          className="app-btn-primary app-btn-sm inline-flex w-full items-center justify-center gap-2 shadow-soft-sm active:scale-95 duration-200"
        >
          {processingAction === 'demo-upgrade' ? (
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
          ) : (
            <ArrowRight className="h-4 w-4 shrink-0" />
          )}
          <span>Activate Pro (demo)</span>
        </button>
      )
    }

    return (
      <button
        type="button"
        disabled
        className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2 cursor-not-allowed"
      >
        <span>Billing currently unavailable</span>
      </button>
    )
  }

  return (
      <div className="relative text-ink font-body max-w-container-max mx-auto px-4 py-8">
        <ToastContainer toasts={toast.toasts} removeToast={toast.removeToast} />

        {/* Hero Section */}
        <div className="mb-8">
          <div className="inline-flex items-center gap-2 rounded-pill border border-primary-100 bg-primary-50 dark:border-primary-500/30 dark:bg-primary-500/10 px-3 py-1 text-overline uppercase text-primary mb-4 shadow-soft-xs">
            <Zap className="w-3.5 h-3.5" />
            Pricing & Quotas
          </div>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <h1 className="app-page-title mb-3">
                Elevate Your Career Practice
              </h1>
              <p className="app-page-subtitle">
                Credits pay for full mock interviews and generated learning paths. Both plans use the same
                per-action costs — the plan only changes how many credits you get each week.
              </p>
            </div>
            {portalEnabled && !balance?.is_premium && (
              <button
                type="button"
                onClick={handleOpenPortal}
                disabled={processing}
                aria-busy={processingAction === 'portal'}
                className="app-btn-secondary app-btn-sm inline-flex shrink-0 items-center gap-2"
              >
                {processingAction === 'portal' ? (
                  <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                ) : (
                  <CreditCard className="h-4 w-4 shrink-0" />
                )}
                <span>Manage billing</span>
              </button>
            )}
          </div>

          {demoSwitchingEnabled && !checkoutEnabled && (
            <p className="mt-4 inline-flex items-center gap-2 rounded-pill border border-warning/25 bg-warning/10 px-3 py-1 text-caption font-semibold text-warning-ink">
              <Zap className="w-3.5 h-3.5" aria-hidden="true" />
              Demo build — switching plans is instant and takes no payment. No card details are collected.
            </p>
          )}

          {billingUnavailable && (
            <div
              role="status"
              className="mt-4 flex items-start gap-2.5 rounded-card border border-hairline bg-surface-sunken px-4 py-3 text-caption text-ink-muted max-w-2xl"
            >
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-ink-subtle" aria-hidden="true" />
              <span>
                Self-service billing and plan upgrades are not configured on this deployment.
                Your weekly free credits continue to refill automatically.
              </span>
            </div>
          )}
        </div>

        {/* Loading Skeleton */}
        {loading ? (
          <div
            data-testid="upgrade-loading-skeleton"
            className="grid grid-cols-1 lg:grid-cols-2 gap-8 max-w-4xl mx-auto animate-pulse"
          >
            {[1, 2].map((i) => (
              <div key={i} className="h-96 rounded-panel border border-hairline bg-surface-sunken" />
            ))}
          </div>
        ) : loadError ? (
          <div
            role="alert"
            className="mx-auto flex w-full max-w-2xl flex-col gap-3 rounded-card border border-error/25 bg-error/10 p-4 text-caption text-error-ink sm:flex-row sm:items-start sm:justify-between"
          >
            <span className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                <span className="block font-semibold">Could not load your credit account</span>
                <span className="mt-1 block">{loadError}</span>
                <span className="mt-1 block">Your current plan and credits are unknown, so the plan comparison is hidden.</span>
              </span>
            </span>
            <button
              type="button"
              onClick={() => refetch()}
              className="app-btn-secondary app-btn-sm shrink-0"
            >
              Retry
            </button>
          </div>
        ) : (
          <div className="max-w-4xl mx-auto">
            {needsProfile && (
              <section
                aria-label="Profile setup required"
                className="mb-6 flex flex-col justify-between gap-4 rounded-panel border border-primary-200 bg-primary-50/70 p-5 dark:border-primary-500/30 dark:bg-primary-500/10 sm:flex-row sm:items-center sm:p-6"
              >
                <div className="flex items-start gap-4 sm:items-center">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-card border border-hairline bg-surface-container-lowest text-primary">
                    <FileText className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div>
                    <Heading level={2} className="text-body font-semibold text-ink">
                      Set up your profile to activate credits
                    </Heading>
                    <p className="mt-1 text-caption text-ink-muted">
                      Upload a resume to create your student profile and unlock your {FREE_WEEKLY_CREDITS} weekly practice credits.
                    </p>
                  </div>
                </div>
                <Link
                  to="/student/profile"
                  className="app-btn-primary app-btn-sm inline-flex shrink-0 items-center justify-center gap-2"
                >
                  Go to profile
                </Link>
              </section>
            )}
            {balance && (
              <section
                aria-label="Current quota status"
                className="surface-card mb-6 p-4 sm:px-5"
              >
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                  <div className="min-w-0">
                    <p className="text-overline uppercase text-ink-subtle">Active Tier</p>
                    <p className="mt-1 text-caption font-semibold text-ink">
                      {balance.is_premium ? 'Practice Pro' : 'Free Student'}
                    </p>
                    <p className="mt-0.5 text-micro tabular-nums text-ink-muted">
                      {currentCredits} credits available
                    </p>
                  </div>
                  <div className="min-w-0">
                    <p className="text-overline uppercase text-ink-subtle">Daily Usage</p>
                    <p
                      className={`mt-1 text-caption font-semibold tabular-nums ${
                        dailyUsedToday >= activeDailyCap ? 'text-error-ink' : 'text-ink'
                      }`}
                    >
                      {dailyUsedToday} / {activeDailyCap} credits today
                    </p>
                    <p className="mt-0.5 text-micro text-ink-muted">
                      Shared cap on all plans
                    </p>
                  </div>
                  <div className="min-w-0">
                    <p className="text-overline uppercase text-ink-subtle">Daily Reset</p>
                    <p className="mt-1 text-caption font-semibold tabular-nums text-ink">
                      {dailyResetInfo ? dailyResetInfo.fullLabel : 'Next UTC midnight'}
                    </p>
                  </div>
                  <div className="min-w-0">
                    <p className="text-overline uppercase text-ink-subtle">Weekly Refill</p>
                    <p className="mt-1 text-caption font-semibold tabular-nums text-ink">
                      {weeklyRefillDisplay}
                    </p>
                  </div>
                </div>
              </section>
            )}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 items-stretch">

              {/* FREE TIER CARD */}
              <div className={`relative flex flex-col surface-card p-6 ${balance?.is_premium ? 'bg-surface-sunken shadow-none' : ''}`}>
                {balance && !balance.is_premium && (
                  <div className="absolute top-4 right-4 px-2 py-0.5 text-overline uppercase bg-surface-sunken text-ink-muted rounded-pill">
                    Current Plan
                  </div>
                )}
                <div className="mb-5">
                  <span className="eyebrow">Basic Tier</span>
                  <Heading level={2} className="text-title-lg text-ink mt-1">Free Student</Heading>
                  <div className="flex items-baseline gap-1.5 mt-3">
                    <span className="text-display-lg text-ink">60</span>
                    <span className="text-caption text-ink-subtle font-semibold">credits / week</span>
                  </div>
                </div>

                <div className="space-y-4 flex-1 mb-8">
                  <div className="eyebrow border-b border-hairline pb-2">
                    Plan Quota Details
                  </div>
                  {[
                    { text: '60 weekly practice credits' },
                    { text: '10 credits per live mock interview' },
                    { text: '10 credits per generated learning path' },
                    { text: '5 credits to refresh recommendations inside the cooldown' },
                    { text: 'Resume parsing and ATS scorecard at no credit cost' },
                    { text: `${freeDailyCap}-credit daily usage cap` },
                  ].map((f, idx) => (
                    <div key={idx} className="flex items-start gap-2.5 text-caption text-ink-muted font-medium">
                      <Check className="w-4 h-4 text-success-ink shrink-0 mt-0.5" />
                      <span>{f.text}</span>
                    </div>
                  ))}
                </div>

                {renderFreeAction()}
              </div>

              {/* PRO TIER CARD — premium dark price card (intentional white text) */}
              <div
                className={`relative flex flex-col rounded-panel p-6 border bg-primary-800 text-white shadow-soft-lg overflow-hidden ${
                  balance?.is_premium ? 'border-primary-400' : 'border-primary-700'
                }`}
              >
                {balance?.is_premium && (
                  <div className="absolute top-4 right-4 px-2 py-0.5 text-overline uppercase bg-primary-700 text-white rounded-pill">
                    Current Plan
                  </div>
                )}

                <div className="mb-5">
                  <div className="flex items-center gap-1">
                    <span className="text-overline uppercase text-primary-200">Professional Tier</span>
                    <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                  </div>
                  <Heading level={2} className="text-title-lg mt-1">Practice Pro</Heading>
                  <div className="flex items-baseline gap-1.5 mt-3">
                    <span className="text-display-lg">300</span>
                    <span className="text-caption text-white/60 font-semibold">credits / week</span>
                  </div>
                </div>

                <div className="space-y-4 flex-1 mb-8">
                  <div className="text-overline uppercase text-white/60 border-b border-white/15 pb-2">
                    Plan Quota Details
                  </div>
                  {[
                    { text: '300 weekly practice credits (5x the free allowance)' },
                    { text: `${proDailyCap}-credit daily usage cap` },
                    { text: 'Same per-action costs as the Free tier' },
                    { text: 'Refills every 7 days' },
                    { text: 'Everything in the Free tier' },
                  ].map((f, idx) => (
                    <div key={idx} className="flex items-start gap-2.5 text-caption text-white/80 font-medium">
                      <Check className="w-4 h-4 text-primary-300 shrink-0 mt-0.5" />
                      <span>{f.text}</span>
                    </div>
                  ))}
                </div>

                {renderProAction()}
              </div>
            </div>

            {/* ONE-TIME CREDIT PACKS */}
            {checkoutEnabled && creditPacks.length > 0 && (
              <section className="mt-10" aria-labelledby="credit-packs-heading">
                <div className="mb-4">
                  <div className="inline-flex items-center gap-1.5 eyebrow mb-1">
                    <Package className="w-3.5 h-3.5" aria-hidden="true" />
                    One-Time Top-Ups
                  </div>
                  <Heading level={2} variant="section" id="credit-packs-heading">
                    Credit Packs
                  </Heading>
                  <p className="text-caption text-ink-muted mt-1">
                    Need extra practice for an upcoming interview week? Add credits once with no recurring subscription.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {creditPacks.map((pack) => {
                    const actionKey = `pack:${pack.id}`
                    const isBusy = processingAction === actionKey
                    return (
                      <div
                        key={pack.id}
                        className="surface-card p-5 flex flex-col justify-between gap-4"
                      >
                        <div>
                          <div className="flex items-baseline justify-between gap-2">
                            <h3 className="text-title-sm font-semibold text-ink">{pack.label}</h3>
                            {pack.price_display && (
                              <span className="text-title-sm font-bold text-primary">
                                {pack.price_display}
                              </span>
                            )}
                          </div>
                          <p className="mt-2 text-caption text-ink-muted">
                            +{pack.credits} practice credits added immediately after checkout
                          </p>
                        </div>

                        <button
                          type="button"
                          onClick={() =>
                            handleCheckout({ mode: 'payment', pack_id: pack.id }, actionKey)
                          }
                          disabled={processing}
                          aria-busy={isBusy}
                          className="app-btn-secondary app-btn-sm inline-flex w-full items-center justify-center gap-2"
                        >
                          {isBusy ? (
                            <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                          ) : (
                            <ArrowRight className="h-4 w-4 shrink-0" />
                          )}
                          <span>Buy {pack.credits} credits</span>
                        </button>
                      </div>
                    )
                  })}
                </div>
              </section>
            )}
          </div>
        )}

        <ConfirmDialog
          isOpen={confirmDowngradeOpen}
          title="Switch to Free Student?"
          message={downgradeMessage}
          confirmLabel="Confirm downgrade"
          cancelLabel="Keep Practice Pro"
          destructive
          loading={processingAction === 'demo-downgrade'}
          onConfirm={handleDemoDowngrade}
          onClose={() => {
            if (!processing) {
              setConfirmDowngradeOpen(false)
            }
          }}
        />
      </div>
  )
}
