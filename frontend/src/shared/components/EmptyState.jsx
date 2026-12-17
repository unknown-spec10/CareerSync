/**
 * One empty-state primitive: optional icon, a title, optional description and
 * an optional action slot.
 *
 * The defaults are the admin empty state's markup, which the other call sites
 * now share. A call site whose empty block genuinely differs (a dashed lane
 * card, a card-bodied page block) passes its own classes/`titleAs` so the
 * rendered copy, colour and sizing stay exactly as they were.
 */
const DEFAULTS = {
  className: 'flex flex-col items-center justify-center px-6 py-12 text-center',
  iconClassName: 'mb-3 h-9 w-9 text-ink-subtle',
  titleClassName: 'text-body font-semibold text-ink',
  descriptionClassName: 'mt-1 max-w-md text-caption text-ink-muted',
}

export default function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  announce = false,
  titleAs: Title = 'p',
  className = DEFAULTS.className,
  iconClassName = DEFAULTS.iconClassName,
  titleClassName = DEFAULTS.titleClassName,
  descriptionClassName = DEFAULTS.descriptionClassName,
}) {
  return (
    <div className={className} role={announce ? 'status' : undefined}>
      {Icon && <Icon className={iconClassName} aria-hidden="true" />}
      {title && <Title className={titleClassName || undefined}>{title}</Title>}
      {description && <p className={descriptionClassName || undefined}>{description}</p>}
      {action}
    </div>
  )
}
