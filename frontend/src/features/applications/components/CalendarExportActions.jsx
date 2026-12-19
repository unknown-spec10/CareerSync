import { CalendarPlus, Download } from 'lucide-react'
import { buildGoogleCalendarUrl, downloadInterviewIcs } from '../../../shared/utils/calendarExport'

export default function CalendarExportActions({
  application,
  compact = false,
  showLabel = true,
  className = '',
}) {
  const googleUrl = buildGoogleCalendarUrl(application)
  if (!googleUrl) return null

  const roleTitle = application?.job_title || application?.title || 'this role'
  const buttonClass = compact
    ? 'inline-flex items-center gap-1 rounded-card border border-hairline bg-surface-raised px-2 py-1 text-xs font-medium text-ink transition-colors hov-surface cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500/40'
    : 'inline-flex items-center gap-1.5 rounded-card border border-hairline bg-surface-raised px-2.5 py-1.5 text-caption font-medium text-ink transition-colors hov-surface cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500/40'

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2 ${className}`.trim()}
      role="group"
      aria-label={`Add ${roleTitle} interview to calendar`}
    >
      {showLabel && (
        <span className="text-xs font-medium text-ink-muted">Add to Calendar</span>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <a
          href={googleUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Add ${roleTitle} interview to Google Calendar`}
          className={buttonClass}
        >
          <CalendarPlus className="h-3.5 w-3.5 text-primary-600 dark:text-primary-400 shrink-0" aria-hidden="true" />
          <span>{compact ? 'Google Calendar' : 'Google Calendar'}</span>
        </a>
        <button
          type="button"
          onClick={() => downloadInterviewIcs(application)}
          aria-label={`Download .ics file for ${roleTitle} interview`}
          className={buttonClass}
        >
          <Download className="h-3.5 w-3.5 text-ink-muted shrink-0" aria-hidden="true" />
          <span>{compact ? '.ics' : 'Download .ics'}</span>
        </button>
      </div>
    </div>
  )
}
