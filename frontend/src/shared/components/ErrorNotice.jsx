import { Link } from 'react-router-dom'
import { AlertTriangle } from 'lucide-react'

/**
 * The app's single inline error banner.
 *
 * Every page rendered the same markup by hand — error-token border, wash and
 * ink, a warning glyph, the message, and an optional Retry. That is one shape,
 * so it lives here.
 *
 * `title` is optional: pages that already have a heading pass only the message.
 * `onRetry` is optional; omit it when the failure can only repeat (the retry
 * would be a dead end) and the banner renders without a button.
 * `action` is an optional link object `{ to, label, onClick }` for contextual
 * recovery paths (e.g. "See plans" on HTTP 402 credit failures).
 */
export default function ErrorNotice({
  title,
  children,
  message,
  onRetry,
  retryLabel = 'Retry',
  action,
  className = '',
}) {
  const body = children ?? message
  return (
    <div
      role="alert"
      className={`flex flex-col gap-3 rounded-card border border-error/25 bg-error/10 p-4 text-caption text-error-ink sm:flex-row sm:items-start sm:justify-between ${className}`}
    >
      <span className="flex min-w-0 items-start gap-2">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0">
          {title && <span className="block font-semibold">{title}</span>}
          <span className={title ? 'mt-1 block' : undefined}>{body}</span>
        </span>
      </span>
      {(action || onRetry) && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 self-start">
          {action && (
            <Link
              to={action.to}
              onClick={action.onClick}
              className="app-btn-secondary app-btn-sm shrink-0"
            >
              {action.label}
            </Link>
          )}
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="app-btn-secondary app-btn-sm shrink-0"
            >
              {retryLabel}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
