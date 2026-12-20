import { useState } from 'react'
import { SlidersHorizontal, X } from 'lucide-react'
import Heading from '../../../shared/components/Heading'
import { normalizeJobPreferences } from '../utils/profileDraft'

const TARGET_ROLE_OPTIONS = [
  'Software Engineer',
  'Backend Developer',
  'Frontend Developer',
  'Data Scientist',
  'General',
]

const WORK_ARRANGEMENT_OPTIONS = [
  { value: 'remote', label: 'Remote' },
  { value: 'hybrid', label: 'Hybrid' },
  { value: 'on-site', label: 'On-site' },
]

const EXPERIENCE_TIER_OPTIONS = [
  { value: 'intern', label: 'Intern' },
  { value: 'fresher', label: 'Fresher' },
  { value: 'early_career', label: 'Early Career' },
  { value: 'experienced', label: 'Experienced' },
]

/**
 * Structured Job Preferences card for `/student/profile#job-preferences`.
 * Controls target roles, preferred locations, work arrangements, experience
 * tiers, optional minimum expected salary, and visa sponsorship needs.
 */
export default function JobPreferencesSection({ preferences, editing = false, onChange }) {
  const [locationInput, setLocationInput] = useState('')
  const prefs = normalizeJobPreferences(preferences)

  const updatePrefs = (patch) => {
    onChange?.({ ...prefs, ...patch })
  }

  const toggleListValue = (key, value) => {
    if (!editing) return
    const current = prefs[key]
    const exists = current.some((item) => item.toLowerCase() === value.toLowerCase())
    const next = exists
      ? current.filter((item) => item.toLowerCase() !== value.toLowerCase())
      : [...current, value]
    updatePrefs({ [key]: next })
  }

  const commitLocationInput = (rawValue = locationInput) => {
    if (!editing) return
    const trimmed = String(rawValue || '').trim()
    if (!trimmed) {
      setLocationInput('')
      return
    }
    if (!prefs.preferred_locations.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) {
      updatePrefs({ preferred_locations: [...prefs.preferred_locations, trimmed] })
    }
    setLocationInput('')
  }

  const handleLocationKeyDown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      commitLocationInput()
    } else if (e.key === 'Backspace' && !locationInput && prefs.preferred_locations.length > 0) {
      e.preventDefault()
      updatePrefs({ preferred_locations: prefs.preferred_locations.slice(0, -1) })
    }
  }

  const handleRemoveLocation = (locToRemove) => {
    if (!editing) return
    updatePrefs({
      preferred_locations: prefs.preferred_locations.filter((loc) => loc !== locToRemove),
    })
  }

  return (
    <section id="job-preferences" className="surface-card p-8">
      <div className="pb-5 mb-6 border-b border-hairline">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-pill bg-primary-500/10 flex items-center justify-center shrink-0">
            <SlidersHorizontal
              className="w-5 h-5 text-primary-600 dark:text-primary-400"
              aria-hidden="true"
            />
          </div>
          <Heading level={2} variant="section">
            Job Preferences
          </Heading>
        </div>
        <p className="text-caption text-ink-muted mt-1.5">
          Shape your job recommendations and keep these settings across resume uploads.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-6">
        {/* Target Roles */}
        <div className="md:col-span-2">
          <p id="pref-target-roles-label" className="app-label block mb-3">
            Target Roles
          </p>
          <div
            role="group"
            aria-labelledby="pref-target-roles-label"
            className="flex flex-wrap gap-2.5"
          >
            {TARGET_ROLE_OPTIONS.map((role) => {
              const selected = prefs.target_roles.some(
                (item) => item.toLowerCase() === role.toLowerCase()
              )
              return (
                <button
                  key={role}
                  type="button"
                  aria-pressed={selected}
                  disabled={!editing}
                  onClick={() => toggleListValue('target_roles', role)}
                  className={`px-4 py-2 rounded-pill text-caption font-medium transition-colors disabled:cursor-default ${
                    selected
                      ? 'bg-primary-600 text-white border border-primary-600 dark:bg-primary-500 dark:border-primary-500'
                      : 'bg-surface-sunken text-ink-muted border border-hairline enabled:hover:border-primary-500/50 enabled:hover:text-ink'
                  }`}
                >
                  {role}
                </button>
              )
            })}
          </div>
        </div>

        {/* Preferred Locations */}
        <div>
          <label htmlFor="pref-location-input" className="app-label block mb-3">
            Preferred Locations
          </label>
          <div
            className={`rounded-md border border-control-border bg-surface-raised p-2.5 flex flex-wrap items-center gap-2 transition-colors ${
              editing
                ? 'focus-within:border-primary-500 focus-within:ring-2 focus-within:ring-primary-500/20'
                : 'bg-surface-sunken/50'
            }`}
          >
            {prefs.preferred_locations.map((loc) => (
              <span
                key={loc}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-pill bg-primary-50 text-primary-700 border border-primary-200 text-caption font-medium dark:bg-primary-500/15 dark:text-primary-300 dark:border-primary-500/30"
              >
                <span>{loc}</span>
                {editing && (
                  <button
                    type="button"
                    aria-label={`Remove ${loc}`}
                    onClick={() => handleRemoveLocation(loc)}
                    className="hover:text-primary-900 dark:hover:text-primary-100 focus:outline-none"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                )}
              </span>
            ))}
            {editing ? (
              <input
                id="pref-location-input"
                type="text"
                value={locationInput}
                onChange={(e) => setLocationInput(e.target.value)}
                onKeyDown={handleLocationKeyDown}
                onBlur={() => {
                  if (locationInput.trim()) commitLocationInput()
                }}
                placeholder="+ Add city"
                className="flex-1 min-w-[110px] border-0 bg-transparent p-1 text-body text-ink placeholder:text-ink-subtle focus:ring-0 focus:outline-none"
              />
            ) : (
              prefs.preferred_locations.length === 0 && (
                <span className="px-1 py-1 text-caption text-ink-muted">
                  No preferred cities set yet
                </span>
              )
            )}
          </div>
        </div>

        {/* Work Arrangement */}
        <div>
          <p id="pref-work-arrangement-label" className="app-label block mb-3">
            Work Arrangement
          </p>
          <div
            role="group"
            aria-labelledby="pref-work-arrangement-label"
            className="inline-flex flex-wrap p-1 rounded-pill bg-surface-sunken border border-hairline gap-1"
          >
            {WORK_ARRANGEMENT_OPTIONS.map(({ value, label }) => {
              const selected = prefs.work_types.includes(value)
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={selected}
                  disabled={!editing}
                  onClick={() => toggleListValue('work_types', value)}
                  className={`px-4 py-1.5 rounded-pill text-caption font-medium transition-colors disabled:cursor-default ${
                    selected
                      ? 'bg-primary-600 text-white dark:bg-primary-500'
                      : 'text-ink-muted enabled:hover:text-ink'
                  }`}
                >
                  {label}
                </button>
              )
            })}
          </div>
        </div>

        {/* Experience Tier */}
        <div>
          <p id="pref-experience-tier-label" className="app-label block mb-3">
            Experience Tier
          </p>
          <div
            role="group"
            aria-labelledby="pref-experience-tier-label"
            className="flex flex-wrap gap-2"
          >
            {EXPERIENCE_TIER_OPTIONS.map(({ value, label }) => {
              const selected = prefs.experience_tiers.includes(value)
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={selected}
                  disabled={!editing}
                  onClick={() => toggleListValue('experience_tiers', value)}
                  className={`px-3.5 py-1.5 rounded-pill text-caption font-medium transition-colors disabled:cursor-default ${
                    selected
                      ? 'bg-primary-600 text-white border border-primary-600 dark:bg-primary-500 dark:border-primary-500'
                      : 'bg-surface-sunken text-ink-muted border border-hairline enabled:hover:border-primary-500/50 enabled:hover:text-ink'
                  }`}
                >
                  {label}
                </button>
              )
            })}
          </div>
        </div>

        {/* Minimum Expected Salary */}
        <div>
          <label htmlFor="pref-min-salary" className="app-label block mb-3">
            Minimum Expected Salary{' '}
            <span className="font-normal text-ink-muted">(Optional)</span>
          </label>
          <input
            id="pref-min-salary"
            type="text"
            value={prefs.min_salary}
            onChange={(e) => updatePrefs({ min_salary: e.target.value })}
            disabled={!editing}
            placeholder="e.g. 12 LPA or $80,000"
            className="app-input"
          />
        </div>

        {/* Visa Sponsorship */}
        <div className="md:col-span-2 pt-1">
          <div className="flex items-center justify-between gap-4 p-4 rounded-card bg-surface-sunken/70 border border-hairline">
            <div>
              <p id="pref-visa-label" className="text-body font-semibold text-ink">
                Require visa sponsorship
              </p>
              <p className="text-caption text-ink-muted mt-0.5">
                Enable if you need employer-sponsored work authorization for roles outside your
                country.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={prefs.visa_sponsorship}
              aria-labelledby="pref-visa-label"
              disabled={!editing}
              onClick={() => updatePrefs({ visa_sponsorship: !prefs.visa_sponsorship })}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-pill border transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-primary-500/30 disabled:cursor-default disabled:opacity-70 ${
                prefs.visa_sponsorship
                  ? 'bg-primary-600 border-primary-600 dark:bg-primary-500 dark:border-primary-500'
                  : 'bg-hairline-strong border-control-border'
              }`}
            >
              <span
                aria-hidden="true"
                className={`pointer-events-none inline-block h-4 w-4 transform rounded-pill bg-surface-raised shadow-soft-xs transition duration-200 ease-in-out ${
                  prefs.visa_sponsorship ? 'translate-x-5' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}
