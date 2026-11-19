/**
 * One badge primitive for every status chip in the app.
 *
 * `variant` selects the size/shape family (the three systems that existed:
 * admin tables, the application-tracker lanes, and the compact dashboard
 * chips), `tone` selects the semantic colour. The label is always supplied by
 * the caller: status vocabularies differ (admin statuses vs application lanes),
 * and importing one feature's label map into another is what this replaces.
 *
 * Classes are byte-for-byte the ones the call sites used before, so the badge
 * renders identically. Do not fold two variants together without checking the
 * colour/size difference at each call site.
 */
const BASE = {
  admin: 'inline-flex items-center rounded-pill border px-2.5 py-0.5 text-[11px] font-semibold',
  lane: 'text-caption font-bold px-2 py-0.5 rounded-pill',
  compact: 'px-2 py-0.5 rounded-pill text-[10px] font-bold uppercase tracking-[0.1em]',
}

const TONE = {
  admin: {
    success: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300',
    warning: 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300',
    danger: 'border-red-200 bg-red-50 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300',
    info: 'border-primary-500/20 bg-primary-500/10 text-primary',
    neutral: 'border-hairline bg-surface-sunken text-ink-muted',
  },
  lane: {
    success: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
    warning: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
    danger: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300',
    info: 'bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300',
    neutral: 'bg-surface-sunken text-ink-muted',
  },
  compact: {
    success: 'bg-success/10 text-success border border-success/20',
    warning: 'bg-warning/10 text-warning border border-warning/20',
    danger: 'bg-rose-500/10 text-rose-600 border border-rose-500/20',
    info: 'bg-primary-500/10 text-primary-700 dark:text-primary-300',
    neutral: 'bg-surface-sunken text-ink-subtle border border-hairline',
  },
}

export default function StatusBadge({
  variant = 'admin',
  tone = 'neutral',
  label,
  children,
  className = '',
}) {
  const family = TONE[variant] ? variant : 'admin'
  const classes = [BASE[family], TONE[family][tone] || TONE[family].neutral, className]
    .filter(Boolean)
    .join(' ')
  return <span className={classes}>{label ?? children}</span>
}
