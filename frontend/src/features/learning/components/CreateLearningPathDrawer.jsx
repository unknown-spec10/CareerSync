import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Briefcase, Loader2, Plus, X } from 'lucide-react'
import api from '../../../shared/api/api'
import { loadCredits } from '../../../shared/api/queries'
import { CACHE_KEYS, invalidate, useCachedQuery } from '../../../shared/hooks/useCachedQuery'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import { getApiError } from '../../../shared/utils/apiError'
import { logApiFailure } from '../../../shared/utils/apiRetry'

const TARGET_ROLES = [
  'Software Engineer',
  'Frontend Developer',
  'Backend Developer',
  'Data Scientist',
  'General',
]

const EXPERIENCE_LEVELS = [
  { value: 'junior', label: 'Junior' },
  { value: 'mid-level', label: 'Mid-Level' },
  { value: 'senior', label: 'Senior' },
]

const ROLE_SKILL_SUGGESTIONS = {
  'Software Engineer': ['Data Structures', 'Algorithms', 'System Design', 'SQL', 'Testing'],
  'Backend Developer': ['System Design', 'SQL', 'Dynamic Programming', 'REST APIs', 'Docker'],
  'Frontend Developer': ['React', 'TypeScript', 'CSS Architecture', 'Web Performance', 'Testing'],
  'Data Scientist': ['SQL', 'Python', 'Machine Learning', 'Statistics', 'Deep Learning'],
  General: ['Problem Solving', 'Communication', 'SQL', 'Git', 'Project Management'],
}

const MAX_FOCUS_SKILLS = 5
const MAX_VISIBLE_MISSING_SKILLS = 3

const makeIdempotencyKey = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `lp-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export default function CreateLearningPathDrawer({ isOpen, onClose, applicantId }) {
  const navigate = useNavigate()
  const [mode, setMode] = useState('manual')
  const [targetRole, setTargetRole] = useState('Backend Developer')
  const [experienceLevel, setExperienceLevel] = useState('mid-level')
  const [focusSkills, setFocusSkills] = useState([])
  const [skillInput, setSkillInput] = useState('')
  const [savedJobs, setSavedJobs] = useState([])
  const [savedJobsLoading, setSavedJobsLoading] = useState(false)
  const [savedJobsError, setSavedJobsError] = useState('')
  const [selectedJobId, setSelectedJobId] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [isCreditError, setIsCreditError] = useState(false)
  const submitInFlightRef = useRef(false)
  const idempotencyKeyRef = useRef(null)

  const { data: credits } = useCachedQuery(CACHE_KEYS.credits, loadCredits, {
    enabled: Boolean(isOpen),
  })

  // Reset transient error/input state and idempotency key whenever the drawer closes or reopens.
  useEffect(() => {
    setSubmitError('')
    setIsCreditError(false)
    setSkillInput('')
    idempotencyKeyRef.current = null
  }, [isOpen])

  // Close on Escape unless a generation request is in flight.
  useEffect(() => {
    if (!isOpen) return undefined
    const handleKeyDown = (event) => {
      if (event.key === 'Escape' && !submitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isOpen, submitting, onClose])

  // Load saved jobs on demand when the student switches to the Saved Job tab.
  useEffect(() => {
    if (!isOpen || mode !== 'job' || !applicantId) return undefined
    let alive = true
    setSavedJobsLoading(true)
    setSavedJobsError('')
    api
      .get(`/api/recommendations/${applicantId}`, {
        params: { saved_only: true, purpose: 'browse' },
      })
      .then((res) => {
        if (!alive) return
        const payload = res.data || {}
        const combined = [
          ...(Array.isArray(payload.recommended) ? payload.recommended : []),
          ...(Array.isArray(payload.more_matches) ? payload.more_matches : []),
        ]
        const seen = new Set()
        const unique = []
        for (const item of combined) {
          const job = item?.job || {}
          const jobId = job.id ?? item?.job_id
          if (!jobId || seen.has(jobId)) continue
          seen.add(jobId)
          const rawMissing = Array.isArray(item?.missing_skills) ? item.missing_skills : []
          unique.push({
            id: jobId,
            title: job.title || item?.title || `Job #${jobId}`,
            company: job.company || item?.company_name || item?.company || '',
            missingSkills: rawMissing.filter((skill) => typeof skill === 'string' && skill.trim()),
          })
        }
        setSavedJobs(unique)
        const selectableJobs = unique.filter((j) => j.missingSkills.length > 0)
        setSelectedJobId((prev) => {
          const next =
            prev && selectableJobs.some((j) => j.id === prev)
              ? prev
              : selectableJobs[0]?.id ?? null
          if (next !== prev) {
            idempotencyKeyRef.current = null
          }
          return next
        })
      })
      .catch((err) => {
        if (!alive) return
        logApiFailure('Failed to load saved jobs for learning path drawer:', err)
        setSavedJobsError(getApiError(err, 'Could not load your saved jobs.'))
      })
      .finally(() => {
        if (alive) setSavedJobsLoading(false)
      })

    return () => {
      alive = false
    }
  }, [isOpen, mode, applicantId])

  if (!isOpen) return null

  const pathCost = typeof credits?.costs?.learning_path === 'number' ? credits.costs.learning_path : 10
  const availableCredits = typeof credits?.current_credits === 'number' ? credits.current_credits : null
  const dailyLimit = typeof credits?.limits?.max_daily_credits === 'number' ? credits.limits.max_daily_credits : null
  const dailyUsed = typeof credits?.usage_today?.credits === 'number' ? credits.usage_today.credits : 0
  const remainingDaily = dailyLimit !== null ? Math.max(0, dailyLimit - dailyUsed) : null

  const addSkill = (rawSkill) => {
    const cleaned = String(rawSkill || '').replace(/\s+/g, ' ').trim()
    if (!cleaned) return
    if (focusSkills.length >= MAX_FOCUS_SKILLS) return
    if (focusSkills.some((s) => s.toLowerCase() === cleaned.toLowerCase())) {
      setSkillInput('')
      return
    }
    setFocusSkills((prev) => [...prev, cleaned])
    setSkillInput('')
    setSubmitError('')
    setIsCreditError(false)
    idempotencyKeyRef.current = null
  }

  const removeSkill = (skillToRemove) => {
    setFocusSkills((prev) => prev.filter((s) => s !== skillToRemove))
    setSubmitError('')
    setIsCreditError(false)
    idempotencyKeyRef.current = null
  }

  const handleSkillKeyDown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      addSkill(skillInput)
    }
  }

  const selectedJob = savedJobs.find((j) => j.id === selectedJobId) || null

  const handleSubmit = async () => {
    if (submitInFlightRef.current) return
    setSubmitError('')
    setIsCreditError(false)

    let requestBody
    if (mode === 'job') {
      if (!selectedJob) {
        setSubmitError('Select a saved job to build a skill-gap learning path.')
        return
      }
      if (selectedJob.missingSkills.length === 0) {
        setSubmitError('You already match all required skills for this job.')
        return
      }
      requestBody = { job_id: Number(selectedJob.id) }
    } else {
      const pendingSkill = skillInput.replace(/\s+/g, ' ').trim()
      const finalSkills =
        pendingSkill &&
        focusSkills.length < MAX_FOCUS_SKILLS &&
        !focusSkills.some((s) => s.toLowerCase() === pendingSkill.toLowerCase())
          ? [...focusSkills, pendingSkill]
          : focusSkills

      if (finalSkills.length === 0) {
        setSubmitError('Add at least 1 focus skill (up to 5) before generating your roadmap.')
        return
      }
      if (pendingSkill && finalSkills.length > focusSkills.length) {
        setFocusSkills(finalSkills)
        setSkillInput('')
      }
      requestBody = {
        target_role: targetRole,
        experience_level: experienceLevel,
        focus_skills: finalSkills,
      }
    }

    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = makeIdempotencyKey()
    }
    requestBody = { ...requestBody, idempotency_key: idempotencyKeyRef.current }

    submitInFlightRef.current = true
    setSubmitting(true)
    try {
      const { data } = await api.post('/api/learning-paths/generate', requestBody)
      idempotencyKeyRef.current = null
      invalidate(CACHE_KEYS.credits)
      onClose()
      if (data?.path_id) {
        navigate(`/dashboard/learning-path/${data.path_id}`)
      }
    } catch (err) {
      logApiFailure('Failed to generate standalone learning path:', err)
      const status = err?.response?.status ?? null
      setIsCreditError(status === 402)
      setSubmitError(getApiError(err, 'Could not generate your learning path right now.'))
    } finally {
      submitInFlightRef.current = false
      setSubmitting(false)
    }
  }

  const suggestions = (ROLE_SKILL_SUGGESTIONS[targetRole] || []).filter(
    (s) => !focusSkills.some((selected) => selected.toLowerCase() === s.toLowerCase())
  )

  const canSubmit =
    !submitting &&
    (mode === 'job'
      ? Boolean(selectedJob && selectedJob.missingSkills.length > 0)
      : focusSkills.length > 0 || Boolean(skillInput.trim()))

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-learning-path-title"
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-[1px]"
      onClick={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          onClose()
        }
      }}
    >
      <aside className="flex h-full w-[440px] max-w-full flex-col justify-between bg-surface-raised shadow-2xl">
        {/* Drawer Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-hairline px-6 py-5">
          <h2 id="create-learning-path-title" className="font-display text-title text-ink">
            Create Learning Path
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close drawer"
            className="rounded-card p-1.5 text-ink-subtle transition-colors hov-surface hover:text-ink disabled:opacity-50"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
          {/* Segmented Mode Control */}
          <div
            role="tablist"
            aria-label="Creation Mode"
            className="grid grid-cols-2 gap-1 rounded-panel bg-surface-sunken p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'manual'}
              onClick={() => {
                setMode('manual')
                setSubmitError('')
                setIsCreditError(false)
                idempotencyKeyRef.current = null
              }}
              className={`rounded-card px-3 py-2 text-caption font-semibold transition-all ${
                mode === 'manual'
                  ? 'bg-surface-raised text-ink shadow-sm'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              Role &amp; Skills
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'job'}
              onClick={() => {
                setMode('job')
                setSubmitError('')
                setIsCreditError(false)
                idempotencyKeyRef.current = null
              }}
              className={`rounded-card px-3 py-2 text-caption font-semibold transition-all ${
                mode === 'job'
                  ? 'bg-surface-raised text-ink shadow-sm'
                  : 'text-ink-muted hover:text-ink'
              }`}
            >
              From a Saved Job
            </button>
          </div>

          {mode === 'manual' ? (
            <>
              {/* Target Role */}
              <div>
                <p className="mb-2.5 block text-caption font-semibold text-ink">Target Role</p>
                <div className="flex flex-wrap gap-2" role="group" aria-label="Target Role">
                  {TARGET_ROLES.map((role) => {
                    const selected = targetRole === role
                    return (
                      <button
                        key={role}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => {
                          setTargetRole(role)
                          setSubmitError('')
                          setIsCreditError(false)
                          idempotencyKeyRef.current = null
                        }}
                        className={`rounded-pill px-3.5 py-1.5 text-caption font-semibold transition-colors ${
                          selected
                            ? 'bg-primary-600 text-white shadow-sm dark:bg-primary-500'
                            : 'border border-hairline bg-surface-raised text-ink-muted hover:border-hairline-strong hover:text-ink'
                        }`}
                      >
                        {role}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Experience Level */}
              <div>
                <p className="mb-2.5 block text-caption font-semibold text-ink">Experience Level</p>
                <div className="grid grid-cols-3 gap-2" role="group" aria-label="Experience Level">
                  {EXPERIENCE_LEVELS.map((level) => {
                    const selected = experienceLevel === level.value
                    return (
                      <button
                        key={level.value}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => {
                          setExperienceLevel(level.value)
                          setSubmitError('')
                          setIsCreditError(false)
                          idempotencyKeyRef.current = null
                        }}
                        className={`rounded-card border px-3 py-2 text-caption font-semibold transition-colors ${
                          selected
                            ? 'border-primary-600 bg-primary-50 text-primary-700 dark:border-primary-400 dark:bg-primary-500/15 dark:text-primary-300'
                            : 'border-hairline bg-surface-raised text-ink-muted hover:border-hairline-strong hover:text-ink'
                        }`}
                      >
                        {level.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Focus Skills */}
              <div>
                <label
                  htmlFor="focus-skill-input"
                  className="mb-2.5 block text-caption font-semibold text-ink"
                >
                  Focus Skills <span className="font-normal text-ink-muted">(up to {MAX_FOCUS_SKILLS})</span>
                </label>

                {focusSkills.length > 0 && (
                  <div className="mb-3 flex flex-wrap gap-2">
                    {focusSkills.map((skill) => (
                      <span
                        key={skill}
                        className="inline-flex items-center gap-1.5 rounded-pill border border-hairline bg-surface-sunken px-3 py-1 text-caption font-medium text-ink"
                      >
                        {skill}
                        <button
                          type="button"
                          onClick={() => removeSkill(skill)}
                          aria-label={`Remove ${skill}`}
                          className="leading-none text-ink-subtle hover:text-ink"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex gap-2">
                  <input
                    id="focus-skill-input"
                    type="text"
                    value={skillInput}
                    onChange={(e) => {
                      setSkillInput(e.target.value)
                      idempotencyKeyRef.current = null
                    }}
                    onKeyDown={handleSkillKeyDown}
                    disabled={focusSkills.length >= MAX_FOCUS_SKILLS}
                    placeholder={
                      focusSkills.length >= MAX_FOCUS_SKILLS
                        ? 'Maximum 5 skills selected'
                        : 'Add a skill...'
                    }
                    aria-label="Add a skill"
                    className="app-input-sm flex-1"
                  />
                  <button
                    type="button"
                    onClick={() => addSkill(skillInput)}
                    disabled={!skillInput.trim() || focusSkills.length >= MAX_FOCUS_SKILLS}
                    aria-label="Add skill"
                    className="app-btn-secondary app-btn-sm inline-flex items-center gap-1 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    Add
                  </button>
                </div>

                {suggestions.length > 0 && focusSkills.length < MAX_FOCUS_SKILLS && (
                  <div className="mt-3">
                    <p className="mb-1.5 text-micro font-medium text-ink-subtle">Suggested for {targetRole}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {suggestions.map((skill) => (
                        <button
                          key={skill}
                          type="button"
                          onClick={() => addSkill(skill)}
                          className="rounded-pill border border-dashed border-hairline-strong px-2.5 py-1 text-micro font-medium text-ink-muted transition-colors hover:border-primary-500 hover:text-primary-700 dark:hover:text-primary-300"
                        >
                          + {skill}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            /* Saved Job Mode */
            <div className="space-y-3">
              <p className="text-caption text-ink-muted">
                Choose a saved job to automatically turn its missing required skills into a targeted study plan.
              </p>
              {savedJobsLoading ? (
                <div className="flex items-center justify-center py-8 text-ink-muted">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                  <span className="text-caption">Loading saved jobs...</span>
                </div>
              ) : savedJobsError ? (
                <ErrorNotice message={savedJobsError} />
              ) : savedJobs.length === 0 ? (
                <div className="rounded-card border border-dashed border-hairline p-6 text-center">
                  <Briefcase className="mx-auto mb-2.5 h-8 w-8 text-ink-subtle" aria-hidden="true" />
                  <p className="mb-1 text-caption font-semibold text-ink">No saved jobs yet</p>
                  <p className="mb-4 text-micro text-ink-muted">
                    Save a job listing first, or build a path from any job&apos;s detail page.
                  </p>
                  <Link
                    to="/jobs"
                    onClick={onClose}
                    className="app-btn-secondary app-btn-sm inline-flex items-center"
                  >
                    Browse Recommended Jobs
                  </Link>
                </div>
              ) : (
                <div className="space-y-2.5" role="radiogroup" aria-label="Saved jobs">
                  {savedJobs.map((job) => {
                    const isMatched = job.missingSkills.length === 0
                    const selected = !isMatched && selectedJobId === job.id
                    const visibleMissing = job.missingSkills.slice(0, MAX_VISIBLE_MISSING_SKILLS)
                    const remainingMissing = Math.max(
                      0,
                      job.missingSkills.length - visibleMissing.length
                    )
                    return (
                      <button
                        key={job.id}
                        type="button"
                        role="radio"
                        disabled={isMatched}
                        aria-disabled={isMatched}
                        aria-checked={selected}
                        onClick={() => {
                          if (isMatched) return
                          setSelectedJobId(job.id)
                          setSubmitError('')
                          setIsCreditError(false)
                          idempotencyKeyRef.current = null
                        }}
                        className={`w-full rounded-card border p-3.5 text-left transition-colors ${
                          isMatched
                            ? 'cursor-not-allowed border-hairline bg-surface-sunken/70 opacity-75'
                            : selected
                              ? 'border-2 border-primary-600 bg-primary-50/70 dark:border-primary-400 dark:bg-primary-500/10'
                              : 'border-hairline bg-surface-raised hover:border-hairline-strong'
                        }`}
                      >
                        <p
                          className={`text-caption font-semibold ${
                            isMatched ? 'text-ink-muted' : 'text-ink'
                          }`}
                        >
                          {job.title}
                        </p>
                        {job.company && (
                          <p
                            className={`mt-0.5 text-micro ${
                              isMatched ? 'text-ink-subtle' : 'text-ink-muted'
                            }`}
                          >
                            {job.company}
                          </p>
                        )}
                        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                          {isMatched ? (
                            <span className="inline-flex items-center rounded-pill border border-success/25 bg-success/10 px-2.5 py-0.5 text-micro font-medium text-success-ink">
                              All required skills matched
                            </span>
                          ) : (
                            <>
                              {visibleMissing.map((skill) => (
                                <span
                                  key={skill}
                                  className={`rounded-pill border border-hairline px-2.5 py-0.5 text-micro font-medium text-ink-muted ${
                                    selected ? 'bg-surface-raised' : 'bg-surface-sunken'
                                  }`}
                                >
                                  {skill}
                                </span>
                              ))}
                              {remainingMissing > 0 && (
                                <span
                                  className={`rounded-pill border border-hairline px-2.5 py-0.5 text-micro font-medium text-ink-subtle ${
                                    selected ? 'bg-surface-raised' : 'bg-surface-sunken'
                                  }`}
                                >
                                  +{remainingMissing} more
                                </span>
                              )}
                            </>
                          )}
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {submitError && (
            <ErrorNotice
              message={submitError}
              action={isCreditError ? { to: '/dashboard/upgrade', label: 'See plans' } : undefined}
            />
          )}
        </div>

        {/* Sticky Drawer Footer */}
        <div className="shrink-0 border-t border-hairline bg-surface-raised px-6 py-4">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 text-caption text-ink-muted">
              <p className="whitespace-nowrap tabular-nums">
                Cost: <span className="font-semibold text-ink">{pathCost} credits</span>
                {availableCredits !== null && ` · ${availableCredits} available`}
              </p>
              {remainingDaily !== null && (
                <p className="mt-0.5 whitespace-nowrap text-micro tabular-nums text-ink-subtle">
                  {remainingDaily === 0
                    ? 'Daily limit reached'
                    : `${remainingDaily} daily credits left`}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!canSubmit}
              aria-busy={submitting}
              className="app-btn-primary inline-flex shrink-0 items-center gap-2 whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  <span>Generating...</span>
                </>
              ) : (
                <span>Generate Learning Path</span>
              )}
            </button>
          </div>
        </div>
      </aside>
    </div>
  )
}
