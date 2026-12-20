import React from 'react'
import { Link } from 'react-router-dom'
import {
  Briefcase,
  MapPin,
  Clock,
  Award,
  Sparkles,
  CheckCircle,
  Loader2,
  Send,
  Check,
  Bookmark,
  ExternalLink,
  Lock,
  X
} from 'lucide-react'
import { checkSkillMatch, normalizeMatchScore } from '../../../shared/utils/skillMatch'
import JobDescription from './JobDescription'
import Heading from '../../../shared/components/Heading'

// One chip language for the card. Metadata (location, work type, experience,
// CGPA) and skills share the same two tones: a neutral chip, and a "matched"
// chip drawn from the shared success tokens (the same green StatusBadge uses).
const CHIP_BASE =
  'inline-flex items-center gap-1.5 rounded-pill border px-2.5 py-1 text-xs font-medium transition-colors'
const CHIP_ON = 'border-success/25 bg-success/10 text-success-ink'
const CHIP_OFF = 'border-hairline bg-surface-sunken text-ink-muted'
const SKILL_CHIP = 'inline-flex items-center rounded-pill border px-2 py-0.5 text-[10px] font-semibold'

const MATCH_BADGE_BASE =
  'inline-flex items-center rounded-pill border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap'

function getMatchScoreTierClass(score) {
  if (score >= 90) return 'border-success/25 bg-success/10 text-success-ink'
  if (score >= 75) return 'border-primary-500/25 bg-primary-500/10 text-primary-700 dark:text-primary-300'
  return 'border-warning/25 bg-warning/10 text-warning-ink'
}

const TIER_LABELS = {
  intern: 'Intern',
  fresher: 'Fresher',
  early_career: 'Early Career',
  experienced: 'Experienced',
  unknown: 'Role',
}

const STATUS_LABELS = {
  saved: 'Saved',
  in_progress: 'In Progress',
  clicked: 'In Progress',
  applied: 'Applied',
  interviewing: 'Interviewing',
  offered: 'Offer',
  rejected: 'Rejected',
  withdrawn: 'Withdrawn',
}

function isNewJob(job) {
  const raw = job.first_seen_at || job.created_at
  if (!raw) return false
  const seen = new Date(raw).getTime()
  if (!Number.isFinite(seen)) return false
  return Date.now() - seen <= 48 * 60 * 60 * 1000
}

const JobCard = React.memo(({
  job,
  rec,
  candidateCity,
  candidateSkills,
  isApplied,
  isApplying,
  isSaved = false,
  isTriageBusy = false,
  canApply = true,
  showApplicantFeatures,
  jobsSearch = '',
  onApply,
  onOpenDetails,
  onToggleSave,
  onDismiss,
  headingLevel = 2,
}) => {
  const handleOpenDetails = () => {
    onOpenDetails(job)
  }

  const rawScore = rec?.normalizedScore ?? rec?.match_score ?? rec?.score ?? job?.match_score
  const normalizedScore =
    typeof rawScore === 'number' && Number.isFinite(rawScore)
      ? normalizeMatchScore(rawScore)
      : null
  const matchScore = normalizedScore !== null ? Math.round(normalizedScore) : null
  const showTopMatch = Boolean(showApplicantFeatures && rec && !rec.is_fallback)
  const showTriageActions = Boolean(showApplicantFeatures && (onToggleSave || onDismiss))
  const isExternal = job.source_type === 'external'
  const locationLabel = job.locations?.[0] || job.location_city || 'Remote'
  const tierLabel = TIER_LABELS[String(job.experience_tier || 'unknown').toLowerCase()]
  const statusLabel = STATUS_LABELS[String(job.user_status || '').toLowerCase()]
  const newBadge = isNewJob(job)

  return (
    <div
      className="app-reveal surface-card surface-card-interactive p-6 flex flex-col h-full relative overflow-hidden group"
    >
      <div className="mb-3">
        <div className="flex items-center justify-between gap-2 mb-2.5">
          <div className="w-10 h-10 bg-primary-50 border border-primary-100 dark:border-primary-500/30 dark:bg-primary-500/10 rounded-card flex items-center justify-center shrink-0 shadow-soft-xs">
            <Briefcase className="w-5 h-5 text-primary-700 dark:text-primary-300" />
          </div>
          {(showTopMatch || matchScore !== null || showTriageActions) && (
            <div className="flex items-center gap-1.5 shrink-0">
              {showTopMatch && (
                <span
                  data-testid="top-match-badge"
                  className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-pill border border-success/25 bg-success/10 text-success-ink text-xs font-semibold whitespace-nowrap shrink-0"
                >
                  <Sparkles className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span>Top Match</span>
                </span>
              )}
              {matchScore !== null && (
                <span className={`${MATCH_BADGE_BASE} ${getMatchScoreTierClass(matchScore)}`}>
                  {matchScore}% Match
                </span>
              )}
              {showTriageActions && onToggleSave && (
                <button
                  type="button"
                  onClick={() => onToggleSave(job.id)}
                  disabled={isTriageBusy}
                  aria-label={isSaved ? 'Remove from saved jobs' : 'Save job'}
                  aria-pressed={isSaved}
                  title={isSaved ? 'Remove from saved jobs' : 'Save job'}
                  className={`p-1.5 rounded-card transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                    isSaved
                      ? 'text-primary-600 dark:text-primary-400 bg-primary-50 dark:bg-primary-500/10 hover:bg-primary-100 dark:hover:bg-primary-500/20'
                      : 'text-ink-muted hover:text-primary-600 dark:hover:text-primary-400 hover:bg-surface-sunken'
                  }`}
                >
                  <Bookmark
                    className="w-4 h-4"
                    fill={isSaved ? 'currentColor' : 'none'}
                    aria-hidden="true"
                  />
                </button>
              )}
              {showTriageActions && onDismiss && (
                <button
                  type="button"
                  onClick={() => onDismiss(job.id)}
                  disabled={isTriageBusy}
                  aria-label="Dismiss recommendation"
                  title="Not interested"
                  className="p-1.5 rounded-card text-ink-muted hover:text-ink hover:bg-surface-sunken transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>
        <div className="min-w-0">
          <Heading level={headingLevel} className="font-display text-title leading-tight mb-1 text-ink line-clamp-2">
            <Link
              to={`/job/${job.id}${jobsSearch}`}
              state={{ jobsSearch }}
              className="hover:text-primary-600 dark:hover:text-primary-400 hover:underline underline-offset-2 transition-colors focus-visible:rounded-sm"
            >
              {job.title}
            </Link>
          </Heading>
          <p className="text-caption font-semibold text-ink-muted truncate">{job.company}</p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {isExternal && (
              <span className="rounded-pill border border-primary-500/25 bg-primary-500/10 px-2 py-0.5 text-[10px] font-semibold text-primary-700 dark:text-primary-300">
                External
              </span>
            )}
            {tierLabel && (
              <span className="rounded-pill border border-hairline bg-surface-sunken px-2 py-0.5 text-[10px] font-semibold text-ink-muted">
                {tierLabel}
              </span>
            )}
            {newBadge && (
              <span className="rounded-pill border border-success/25 bg-success/10 px-2 py-0.5 text-[10px] font-semibold text-success-ink">
                New
              </span>
            )}
            {statusLabel && !(isApplied && !isExternal) && (
              <span className="rounded-pill border border-primary-500/25 bg-primary-500/10 px-2 py-0.5 text-[10px] font-semibold text-primary-700 dark:text-primary-300">
                {statusLabel}
              </span>
            )}
          </div>
        </div>
      </div>

      {(() => {
        const userCity = (candidateCity || '').toLowerCase().trim()
        const jobCity = (job.location_city || job.locations?.[0] || '').toLowerCase().trim()
        const workType = (job.work_type || '').toLowerCase().trim()
        const isCityMatched = userCity && jobCity && (userCity.includes(jobCity) || jobCity.includes(userCity))

        const isRemoteWorkType = workType === 'remote'
        const isRemoteLocation = (!jobCity || jobCity === 'remote') && !job.location_state
        const isUnifiedRemote = isRemoteLocation && isRemoteWorkType

        const showLocGreen = isCityMatched || isUnifiedRemote
        const showWorkTypeGreen = isRemoteWorkType || workType === 'hybrid'
        const isExpMatched = Boolean(rec?.experience_met)
        const isCgpaMatched = Boolean(rec?.academic_met)

        return (
          <>
            <div className="flex flex-wrap gap-2 mb-3">
              {isUnifiedRemote ? (
                <div className={`${CHIP_BASE} ${CHIP_ON}`}>
                  <MapPin className="w-3.5 h-3.5 text-success-ink" />
                  <span>Remote</span>
                </div>
              ) : (
                <>
                  <div className={`${CHIP_BASE} ${showLocGreen ? CHIP_ON : CHIP_OFF}`}>
                    <MapPin className={`w-3.5 h-3.5 ${showLocGreen ? 'text-success-ink' : 'text-ink-subtle'}`} />
                    <span>{locationLabel}{job.location_state ? `, ${job.location_state}` : ''}</span>
                  </div>
                  <div className={`${CHIP_BASE} capitalize ${showWorkTypeGreen ? CHIP_ON : CHIP_OFF}`}>
                    <Clock className={`w-3.5 h-3.5 ${showWorkTypeGreen ? 'text-success-ink' : 'text-ink-subtle'}`} />
                    <span>{job.work_type || job.workplace_type || 'Full-time'}</span>
                  </div>
                </>
              )}
              {job.min_experience_years !== null && job.min_experience_years !== undefined && (
                <div className={`${CHIP_BASE} ${isExpMatched ? CHIP_ON : CHIP_OFF}`}>
                  <Sparkles className={`w-3.5 h-3.5 ${isExpMatched ? 'text-success-ink' : 'text-ink-subtle'}`} />
                  <span>{job.min_experience_years}+ years</span>
                </div>
              )}
              {job.min_cgpa && (
                <div className={`${CHIP_BASE} ${isCgpaMatched ? CHIP_ON : CHIP_OFF}`}>
                  <Award className={`w-3.5 h-3.5 ${isCgpaMatched ? 'text-success-ink' : 'text-ink-subtle'}`} />
                  <span>CGPA {job.min_cgpa}+</span>
                </div>
              )}
            </div>

            {/* Job Skills Section directly inside the card */}
            {(() => {
              const explicit = Array.isArray(job.required_skills) && job.required_skills.length > 0
              const matched = Array.isArray(rec?.matched_skills) ? rec.matched_skills : []
              const partial = Array.isArray(rec?.partial_skills) ? rec.partial_skills : []
              const fallbackSkills = [...new Set([...matched, ...partial])]
              const skillsToRender = explicit ? job.required_skills.slice(0, 3) : fallbackSkills.slice(0, 3)

              if (!skillsToRender || skillsToRender.length === 0) return null

              return (
                <div className="flex flex-wrap gap-1.5 mb-4">
                  {skillsToRender.map((skill) => {
                    const skillName = typeof skill === 'string' ? skill : skill?.name || skill?.skill || 'Skill'
                    const reqName = skillName.toLowerCase().trim()
                    const isMatched = checkSkillMatch(candidateSkills, reqName) ||
                                      matched.some(m => checkSkillMatch([m], reqName)) ||
                                      partial.some(p => checkSkillMatch([p], reqName))
                    return (
                      <span
                        key={skillName}
                        className={`${SKILL_CHIP} ${isMatched ? CHIP_ON : CHIP_OFF}`}
                      >
                        {isMatched && <Check className="w-2.5 h-2.5 mr-0.5 text-success-ink shrink-0" />}
                        {skillName}
                      </span>
                    )
                  })}
                </div>
              )
            })()}
          </>
        )
      })()}

      {job.description && (
        <div className="text-xs sm:text-sm text-ink-muted leading-relaxed mb-6 bg-surface-sunken rounded-card p-3 border border-hairline">
          <JobDescription preview baseHeadingLevel={Math.min(6, headingLevel + 1)}>
            {job.description}
          </JobDescription>
        </div>
      )}

      {(job.min_salary || job.max_salary) && (
        <div className="mb-4">
          <p className="app-label mb-1">Salary Range</p>
          <p className="text-sm font-bold text-primary-600 dark:text-primary-400">
            {job.min_salary ? `INR ${(job.min_salary / 100000).toFixed(1)}L` : 'Competitive'}
            {job.max_salary ? ` - INR ${(job.max_salary / 100000).toFixed(1)}L` : ''}
          </p>
        </div>
      )}

      <div className={`mt-auto pt-4 border-t border-hairline flex gap-2 w-full ${canApply ? '' : 'items-center justify-between'}`}>
        <button type="button"
          onClick={handleOpenDetails}
          className={`app-btn-secondary app-btn-sm inline-flex items-center justify-center gap-2 active:scale-95 duration-200 ${canApply ? 'flex-1' : 'shrink-0'}`}
        >
          <span>Quick View</span>
        </button>

        {!canApply ? (
          <span className="inline-flex h-9 shrink-0 cursor-default select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-pill border border-hairline bg-surface-sunken px-3 text-xs font-medium text-ink-muted">
            <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Student accounts only</span>
          </span>
        ) : isApplied ? (
          <button type="button"
            disabled
            className="inline-flex h-9 flex-1 cursor-not-allowed items-center justify-center gap-1.5 rounded-card border border-success/25 bg-success/10 px-3 text-xs font-bold text-success-ink"
          >
            <CheckCircle className="w-4 h-4 text-success-ink shrink-0" />
            Applied
          </button>
        ) : (
          <button type="button"
            onClick={() => onApply(job)}
            disabled={isApplying}
            aria-busy={isApplying}
            className="app-btn-primary app-btn-sm inline-flex flex-1 items-center justify-center gap-1.5 active:scale-95 duration-200 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isApplying
              ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
              : isExternal
                ? <ExternalLink className="h-4 w-4 shrink-0" />
                : <Send className="h-4 w-4 shrink-0" />}
            <span>{isExternal ? 'Apply on Company Site' : 'Easy Apply'}</span>
          </button>
        )}
      </div>
    </div>
  )
})
JobCard.displayName = 'JobCard'

export default JobCard
