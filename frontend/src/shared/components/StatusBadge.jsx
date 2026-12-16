/**
 * One badge primitive for every status chip in the app.
 *
 * `size` picks the family (xs = dashboard chips, sm = application lanes,
 * md = admin tables); `tone` picks the semantic colour. The label is always
 * supplied by the caller: status vocabularies differ (admin statuses vs
 * application lanes), and importing one feature's label map into another is
 * what this replaces.
 *
 * Colour comes from the status tokens only — `success`/`warning`/`error` are
 * the wash and border swatches, `*-ink` is the legible label colour, both
 * defined once in index.css and flipped in dark mode. Do not reintroduce raw
 * palette steps (emerald-50, red-200, …) at a call site: that is how three
 * different greens ended up meaning the same thing.
 */
const SIZES = {
  xs: 'px-2 py-0.5 rounded-pill text-[10px] font-bold uppercase tracking-[0.1em]',
  sm: 'text-caption font-bold px-2 py-0.5 rounded-pill',
  md: 'inline-flex items-center rounded-pill border px-2.5 py-0.5 text-[11px] font-semibold',
}

const TONE = {
  success: 'border-success/25 bg-success/10 text-success-ink',
  warning: 'border-warning/25 bg-warning/10 text-warning-ink',
  danger: 'border-error/25 bg-error/10 text-error-ink',
  info: 'border-primary-500/25 bg-primary-500/10 text-primary-700 dark:text-primary-300',
  neutral: 'border-hairline bg-surface-sunken text-ink-muted',
}

// Lanes and compact chips are borderless in their original systems; keep that.
const NO_BORDER = new Set(['xs', 'sm'])

export default function StatusBadge({
  size = 'md',
  tone = 'neutral',
  label,
  children,
  className = '',
}) {
  const family = SIZES[size] ? size : 'md'
  const toneClass = TONE[tone] || TONE.neutral
  const resolvedTone = NO_BORDER.has(family)
    ? toneClass.replace(/border-\S+\s?/, '')
    : toneClass
  const classes = [SIZES[family], resolvedTone, className]
    .filter(Boolean)
    .join(' ')
  return <span className={classes}>{label ?? children}</span>
}
