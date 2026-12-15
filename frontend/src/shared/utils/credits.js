/**
 * Shared credit-ledger helpers.
 *
 * The transaction history page and the credits drawer both render the same
 * rows, so the label map and the debit/sign rules live here rather than being
 * copied into each surface.
 */

const ACTIVITY_LABELS = {
  full_interview: 'Full Interview',
  micro_session: 'Micro Practice',
  coding_question: 'Coding Question',
  project_idea: 'Project Idea',
  weekly_refill: 'Weekly Refill',
  improvement_bonus: 'Improvement Bonus',
  admin_adjustment: 'Admin Adjustment',
  initial_credit: 'Initial Credits',
  learning_path_generation: 'Learning Path',
  bonus_credits: 'Bonus Credits',
  recommendation_refresh: 'Recommendation Refresh',
  refund: 'Credit Refund',
}

export function creditActivityLabel(activityType) {
  if (typeof activityType !== 'string') return 'Activity'
  const normalized = activityType.trim()
  if (!normalized) return 'Activity'
  if (ACTIVITY_LABELS[normalized]) return ACTIVITY_LABELS[normalized]
  return (
    normalized
      .split(/[_\s-]+/)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
      .join(' ') || 'Activity'
  )
}

export function creditAmount(tx) {
  const value = Number(tx?.amount)
  return Number.isFinite(value) ? value : 0
}

/**
 * The ledger stores the real sign (spends and negative adjustments are
 * negative). Never infer a credit from `transaction_type` alone: a bonus can
 * be a debit. A `spend` row is always a debit even if an older row carries a
 * positive magnitude.
 */
export function isCreditDebit(tx) {
  return creditAmount(tx) < 0 || tx?.transaction_type === 'spend'
}
