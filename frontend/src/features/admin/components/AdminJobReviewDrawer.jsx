import { useId } from 'react'
import { Check, ExternalLink, ShieldAlert, X } from 'lucide-react'
import AdminStatusBadge from './AdminStatusBadge'
import RejectionReasonField from './RejectionReasonField'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import Spinner from '../../../shared/components/Spinner'
import { useDialog } from '../../../shared/hooks/useDialog'
import { formatDate, formatDateTime } from '../utils/formatDate'

const WORK_TYPE_LABELS = {
  remote: 'Remote',
  'on-site': 'On-site',
  hybrid: 'Hybrid',
}

const formatWorkType = (value) => {
  if (!value) return 'Not specified'
  const key = String(value).toLowerCase()
  return WORK_TYPE_LABELS[key] || value
}

const formatExperience = (years) => {
  if (years === null || years === undefined || Number.isNaN(Number(years))) {
    return 'Not specified'
  }
  const numeric = Number(years)
  if (numeric <= 0) return 'Entry level'
  return `${numeric}+ year${numeric === 1 ? '' : 's'}`
}

const formatCgpa = (cgpa) => {
  if (cgpa === null || cgpa === undefined || Number.isNaN(Number(cgpa))) {
    return 'Not specified'
  }
  return String(cgpa)
}

const formatSkillLabel = (skill) => {
  if (typeof skill === 'string') return skill.trim()
  if (skill && typeof skill === 'object') {
    const name = String(skill.name || '').trim()
    const level = String(skill.level || '').trim()
    if (!name) return ''
    return level ? `${name} (${level})` : name
  }
  return ''
}

const normalizeSkills = (skills) => {
  if (!Array.isArray(skills)) return []
  return skills.map(formatSkillLabel).filter(Boolean)
}

const parseSafeWebsite = (website) => {
  if (!website || typeof website !== 'string') return null
  const trimmed = website.trim()
  if (!trimmed) return null
  if (/^https?:\/\//i.test(trimmed)) {
    return {
      href: trimmed,
      label: trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, ''),
    }
  }
  // Only auto-prefix bare hostnames (no scheme/whitespace).
  if (!/\s/.test(trimmed) && !trimmed.includes(':') && trimmed.includes('.')) {
    return {
      href: `https://${trimmed}`,
      label: trimmed.replace(/\/+$/, ''),
    }
  }
  return { href: null, label: trimmed }
}

const formatLocation = (city, state) => {
  const parts = [city, state]
    .map((p) => (p ? String(p).trim() : ''))
    .filter(Boolean)
  return parts.length > 0 ? parts.join(', ') : ''
}

const DrawerSkeleton = () => (
  <div className="space-y-6" aria-busy="true" aria-label="Loading job details">
    <div className="grid grid-cols-3 gap-3">
      {[0, 1, 2].map((idx) => (
        <div
          key={idx}
          className="rounded-xl border border-hairline bg-surface-sunken p-3 space-y-2"
        >
          <div className="h-3 w-16 rounded bg-hairline animate-pulse" />
          <div className="h-4 w-20 rounded bg-hairline animate-pulse" />
        </div>
      ))}
    </div>
    <div className="space-y-2.5">
      <div className="h-4 w-32 rounded bg-surface-sunken animate-pulse" />
      <div className="h-3.5 w-full rounded bg-surface-sunken animate-pulse" />
      <div className="h-3.5 w-11/12 rounded bg-surface-sunken animate-pulse" />
      <div className="h-3.5 w-4/5 rounded bg-surface-sunken animate-pulse" />
    </div>
    <div className="space-y-2.5">
      <div className="h-4 w-28 rounded bg-surface-sunken animate-pulse" />
      <div className="flex flex-wrap gap-2">
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            className="h-7 w-20 rounded-pill bg-surface-sunken animate-pulse"
          />
        ))}
      </div>
    </div>
  </div>
)

/**
 * Right-hand slide-over review drawer for `/admin/jobs`.
 *
 * Uses native `<dialog className="app-drawer">` via `useDialog` so the browser
 * manages focus containment, top-layer stacking, inert background, Escape
 * dismissal, and focus return to the trigger button. While `actionLoading` is
 * true, every dismissal path (Escape, backdrop click, close button) is blocked.
 */
export default function AdminJobReviewDrawer({
  isOpen,
  summaryJob,
  detail,
  loading,
  error,
  actionLoading,
  actionError,
  rejectionReason,
  onRejectionReasonChange,
  onRetry,
  onApprove,
  onReject,
  onClose,
}) {
  const titleId = useId()
  const canDismiss = !actionLoading
  const drawerRef = useDialog({
    open: Boolean(isOpen),
    onClose: () => {
      if (canDismiss) onClose()
    },
    lightDismiss: canDismiss,
    escapeDismiss: canDismiss,
  })

  if (!isOpen) return null

  const job = detail?.job || summaryJob || {}
  const employer = detail?.employer || null
  const isPending = job.status === 'pending'
  const requiredSkills = normalizeSkills(job.required_skills)
  const optionalSkills = normalizeSkills(job.optional_skills)
  const website = parseSafeWebsite(employer?.website)
  const employerLocation = formatLocation(
    employer?.location_city || job.location_city,
    employer?.location_state || job.location_state,
  )
  const companyName =
    employer?.company_name || summaryJob?.company_name || 'Unknown employer'
  const descriptionParagraphs =
    typeof job.description === 'string'
      ? job.description
          .split(/\n{2,}/)
          .map((part) => part.trim())
          .filter(Boolean)
      : []

  const hasAuditInfo =
    Boolean(job.rejection_reason) ||
    Boolean(job.reviewed_at) ||
    Boolean(job.reviewed_by_email)

  return (
    <dialog
      ref={drawerRef}
      className="app-drawer"
      aria-labelledby={titleId}
      closedby={canDismiss ? 'any' : 'none'}
    >
      <div className="flex h-full min-h-0 flex-col bg-surface-overlay">
        {/* Pinned Header */}
        <div className="shrink-0 border-b border-hairline px-6 pb-4 pt-6">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h2
                id={titleId}
                className="font-display text-title text-ink tracking-tight"
              >
                {job.title || 'Job review'}
              </h2>
              <p className="mt-1 text-caption text-ink-muted">
                Job #{job.id} · Submitted {formatDate(job.created_at)} · Expires{' '}
                {formatDate(job.expires_at)}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2.5">
              {job.status && <AdminStatusBadge status={job.status} />}
              <button
                type="button"
                onClick={onClose}
                disabled={actionLoading}
                aria-label="Close review drawer"
                className="rounded-lg p-1.5 text-ink-muted transition-colors hover:bg-surface-sunken hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Compact Employer Trust Bar */}
          <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-hairline pt-3.5 text-caption">
            <span className="font-semibold text-ink">{companyName}</span>
            {employer &&
              (employer.is_verified ? (
                <span className="inline-flex items-center gap-1 rounded-pill border border-success/25 bg-success/10 px-2.5 py-0.5 text-xs font-medium text-success-ink">
                  <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                  Verified employer
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-pill border border-warning/25 bg-warning/10 px-2.5 py-0.5 text-xs font-medium text-warning-ink">
                  <ShieldAlert
                    className="h-3 w-3 shrink-0"
                    aria-hidden="true"
                  />
                  Unverified employer
                </span>
              ))}
            {(website || employerLocation) && (
              <span className="inline-flex flex-wrap items-center gap-1.5 text-ink-muted">
                {website &&
                  (website.href ? (
                    <a
                      href={website.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-ink-muted transition-colors hover:text-primary"
                    >
                      <span>{website.label}</span>
                      <ExternalLink
                        className="h-3 w-3 shrink-0"
                        aria-hidden="true"
                      />
                    </a>
                  ) : (
                    <span>{website.label}</span>
                  ))}
                {website && employerLocation && (
                  <span aria-hidden="true">·</span>
                )}
                {employerLocation && <span>{employerLocation}</span>}
              </span>
            )}
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {loading ? (
            <DrawerSkeleton />
          ) : error ? (
            <ErrorNotice
              title="Unable to load job details"
              message={error}
              onRetry={onRetry}
            />
          ) : (
            <>
              {/* Key-Facts Row */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-hairline bg-surface-sunken p-3">
                  <p className="text-overline uppercase text-ink-subtle">
                    Work Type
                  </p>
                  <p className="mt-1 text-sm font-semibold text-ink">
                    {formatWorkType(job.work_type)}
                  </p>
                </div>
                <div className="rounded-xl border border-hairline bg-surface-sunken p-3">
                  <p className="text-overline uppercase text-ink-subtle">
                    Experience
                  </p>
                  <p className="mt-1 text-sm font-semibold text-ink">
                    {formatExperience(job.min_experience_years)}
                  </p>
                </div>
                <div className="rounded-xl border border-hairline bg-surface-sunken p-3">
                  <p className="text-overline uppercase text-ink-subtle">
                    Minimum CGPA
                  </p>
                  <p className="mt-1 text-sm font-semibold text-ink">
                    {formatCgpa(job.min_cgpa)}
                  </p>
                </div>
              </div>

              {/* Recorded Moderation Audit Info (for previously moderated jobs) */}
              {!isPending && hasAuditInfo && (
                <section className="rounded-xl border border-hairline bg-surface-sunken p-4 space-y-2">
                  <h3 className="text-caption font-semibold text-ink">
                    Moderation decision
                  </h3>
                  {job.rejection_reason && (
                    <div className="rounded-lg border border-error/25 bg-error/10 p-3 text-caption text-error-ink">
                      <span className="block text-[11px] font-semibold uppercase tracking-wide opacity-80">
                        Rejection reason
                      </span>
                      <p className="mt-1 whitespace-pre-line">
                        {job.rejection_reason}
                      </p>
                    </div>
                  )}
                  {(job.reviewed_at || job.reviewed_by_email) && (
                    <p className="text-xs text-ink-muted">
                      {job.reviewed_at
                        ? `Reviewed ${formatDateTime(job.reviewed_at)}`
                        : 'Reviewed'}
                      {job.reviewed_by_email
                        ? ` by ${job.reviewed_by_email}`
                        : ''}
                    </p>
                  )}
                </section>
              )}

              {/* Job Description */}
              <section>
                <h3 className="mb-2 text-caption font-semibold text-ink">
                  Job description
                </h3>
                {descriptionParagraphs.length > 0 ? (
                  <div className="space-y-3 text-sm leading-relaxed text-ink-muted">
                    {descriptionParagraphs.map((paragraph, idx) => (
                      <p key={idx} className="whitespace-pre-line">
                        {paragraph}
                      </p>
                    ))}
                  </div>
                ) : (
                  <p className="text-caption text-ink-subtle">
                    No description provided.
                  </p>
                )}
              </section>

              {/* Required Skills */}
              <section>
                <h3 className="mb-2.5 text-caption font-semibold text-ink">
                  Required skills
                </h3>
                {requiredSkills.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {requiredSkills.map((skill, idx) => (
                      <span
                        key={`${skill}-${idx}`}
                        className="rounded-pill border border-hairline bg-surface-sunken px-3 py-1 text-xs font-medium text-ink"
                      >
                        {skill}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-caption text-ink-subtle">None listed</p>
                )}
              </section>

              {/* Optional Skills */}
              <section>
                <h3 className="mb-2.5 text-caption font-semibold text-ink">
                  Optional skills
                </h3>
                {optionalSkills.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {optionalSkills.map((skill, idx) => (
                      <span
                        key={`${skill}-${idx}`}
                        className="rounded-pill border border-hairline bg-surface-sunken px-3 py-1 text-xs font-medium text-ink-muted"
                      >
                        {skill}
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="text-caption text-ink-subtle">None listed</p>
                )}
              </section>
            </>
          )}
        </div>

        {/* Pinned Footer */}
        {!loading && !error && isPending && (
          <div className="shrink-0 space-y-3 border-t border-hairline bg-surface-overlay px-6 py-4">
            {actionError && <ErrorNotice message={actionError} />}

            <RejectionReasonField
              value={rejectionReason}
              onChange={onRejectionReasonChange}
              disabled={actionLoading}
              rows={2}
            />

            <div className="flex items-center gap-3 pt-1">
              <button
                type="button"
                onClick={onApprove}
                disabled={actionLoading}
                aria-busy={actionLoading}
                className="app-btn-primary inline-flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-60"
              >
                {actionLoading ? <Spinner className="h-4 w-4" /> : null}
                <span>Approve job</span>
              </button>
              <button
                type="button"
                onClick={onReject}
                disabled={actionLoading}
                aria-busy={actionLoading}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl border border-error/25 bg-error/10 px-4 py-2.5 text-sm font-semibold text-error-ink transition-colors hover:bg-error/15 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span>Reject job</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </dialog>
  )
}
