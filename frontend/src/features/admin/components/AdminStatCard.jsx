const TONES = {
  primary: 'bg-primary-500/10 text-primary-600 dark:text-primary-400',
  warning: 'bg-warning/10 text-warning-ink',
  success: 'bg-success/10 text-success-ink',
  danger: 'bg-error/10 text-error-ink',
  // Legacy names kept so existing call sites keep working.
  amber: 'bg-warning/10 text-warning-ink',
  emerald: 'bg-success/10 text-success-ink',
  rose: 'bg-error/10 text-error-ink',
}

export default function AdminStatCard({ label, value, hint, icon: Icon, tone = 'primary' }) {
  return (
    <div className="surface-card flex h-full flex-col p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-overline uppercase text-ink-subtle">
            {label}
          </p>
          <p className="mt-2 font-display text-3xl font-bold leading-none text-ink">
            {value}
          </p>
        </div>
        {Icon && (
          <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-card ${TONES[tone] || TONES.primary}`}>
            <Icon className="h-5 w-5" aria-hidden="true" />
          </span>
        )}
      </div>
      {hint && (
        <p className="mt-3 text-caption text-ink-muted">{hint}</p>
      )}
    </div>
  )
}
