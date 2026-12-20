import { useEffect, useRef, useState } from 'react'
import {
  Search,
  FilterX,
  Check,
  BookmarkPlus,
  Bookmark,
  Bell,
  BellOff,
  Trash2,
  ChevronDown,
  ChevronUp,
} from 'lucide-react'
import FormField from '../../../shared/components/FormField'
import Tabs, { Tab, TabList } from '../../../shared/components/Tabs'
import { usePopover } from '../../../shared/hooks/usePopover'
import { useStickyScrollPadding } from '../../../shared/hooks/useStickyScrollPadding'

export const TIER_OPTIONS = [
  { value: 'intern', label: 'Intern' },
  { value: 'fresher', label: 'Fresher' },
  { value: 'early_career', label: 'Early Career' },
  { value: 'experienced', label: 'Experienced' },
]

export const TIER_LABELS = Object.fromEntries([
  ...TIER_OPTIONS.map(({ value, label }) => [value, label]),
  ['unknown', 'Unspecified'],
])

export function formatSearchCriteria(search) {
  const parts = []
  if (search.q) parts.push(`"${search.q}"`)
  if (search.location) parts.push(search.location)
  if (search.work_type) parts.push(search.work_type)
  const tiers = Array.isArray(search.experience_tiers)
    ? search.experience_tiers
        .map((tier) => TIER_LABELS[tier] || tier)
        .filter(Boolean)
    : []
  if (tiers.length > 0) parts.push(tiers.join(', '))
  if (search.company_name) parts.push(search.company_name)
  if (parts.length === 0) return 'All open roles'
  return parts.join(' · ')
}

// Sticky filter toolbar for the jobs listing.
// Top row: optional All Matches / Saved tabs (Recommended mode), keyword search
// (title/company/description/skills union), location, work type, sort, and
// trailing actions (saved searches picker, save search, reset icon-button with
// active-filter count badge).
// Secondary rows: expandable eligibility strip (Max Experience, Max CGPA, and
// Hide Applied pill toggle for students) plus experience-tier pills and company
// selector for the unified board.
export default function FilterBar({
  filters,
  updateFilter,
  resetFilters,
  activeFilterCount,
  showApplicantFeatures,
  savedCount = 0,
  facets = null,
  isStudent = false,
  savedSearches = [],
  savedSearchesLimit = 10,
  busySavedSearchIds = null,
  onOpenSaveSearch = null,
  onApplySavedSearch = null,
  onToggleSavedSearchAlerts = null,
  onDeleteSavedSearch = null,
  tabIdPrefix = 'jobs-recommendations',
  resultsPanelId = 'jobs-results-panel',
}) {
  const [eligibilityExpanded, setEligibilityExpanded] = useState(true)
  const maxExperience = filters.max_experience ?? ''
  const maxCgpa = filters.max_cgpa ?? ''
  const hideApplied = Boolean(filters.hide_applied)
  const isSavedTab = Boolean(filters.saved_only)
  const hasEligibilityFilter = Boolean(
    maxExperience !== '' || maxCgpa !== '' || hideApplied
  )
  const showEligibility = eligibilityExpanded || hasEligibilityFilter
  const showRelevanceSort = showApplicantFeatures
  const showSavedTabs = showApplicantFeatures
  const toolbarRef = useRef(null)
  const selectedTiers = Array.isArray(filters.tier) ? filters.tier : []
  const companies = facets?.companies || []

  const toggleTier = (tier) => {
    const next = selectedTiers.includes(tier)
      ? selectedTiers.filter((value) => value !== tier)
      : [...selectedTiers, tier]
    updateFilter('tier', next)
  }

  const [popoverStyle, setPopoverStyle] = useState(undefined)
  const {
    isOpen: savedMenuOpen,
    close: closeSavedMenu,
    supportsPopover,
    triggerRef: savedTriggerRef,
    triggerProps: savedTriggerProps,
    panelProps: savedPanelProps,
  } = usePopover({ label: 'Saved searches' })

  useStickyScrollPadding(toolbarRef, { edge: 'top' })

  // In native `popover="auto"` mode the panel lives in the top layer, where
  // `position: absolute` resolves against the viewport rather than `.relative`.
  // Anchor it under the trigger using fixed coordinates while keeping CSS
  // relative positioning for `!supportsPopover` fallback browsers.
  useEffect(() => {
    if (!supportsPopover || !savedMenuOpen) {
      setPopoverStyle(undefined)
      return undefined
    }

    const updatePosition = () => {
      const trigger = savedTriggerRef.current
      if (!trigger) return
      const rect = trigger.getBoundingClientRect()
      setPopoverStyle({
        position: 'fixed',
        top: `${Math.round(rect.bottom + 8)}px`,
        right: `${Math.max(16, Math.round(window.innerWidth - rect.right))}px`,
        left: 'auto',
        bottom: 'auto',
        margin: 0,
      })
    }

    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [supportsPopover, savedMenuOpen, savedTriggerRef])

  const showSavedSearchControls = Boolean(isStudent && onOpenSaveSearch)
  const atSavedSearchLimit = savedSearches.length >= savedSearchesLimit

  return (
    // Sticky "curtain" wrapper: this outer div is the ONLY sticky element. It
    // docks flush under the header (DashboardLayout keeps the header OUTSIDE
    // the scrollport, a sibling above main.flex-1.overflow-y-auto). main
    // carries top padding (16px mobile / 32px desktop), so plain top-0
    // would dock 32px BELOW the header and leave a strip where scrolled
    // cards stay visible. The negative offset (-top-4 mobile / md:-top-8
    // desktop) exactly cancels that padding: when stuck, the curtain's
    // padded opaque region slides under the header (z-30 covers it) and
    // its visible edge lands flush at the header bottom. Fully opaque page-
    // background fill (bg-canvas) plus top padding mirroring main's own top
    // padding (pt-margin-mobile / md:pt-margin-desktop) and bottom padding:
    // scrolling cards slide UNDER this opaque band and vanish before ever
    // reaching the inner toolbar's rounded edge.
    <div
      ref={toolbarRef}
      data-testid="jobs-filter-toolbar"
      className="sticky -top-4 md:-top-8 z-20 bg-canvas pt-margin-mobile md:pt-margin-desktop pb-lg"
    >
      <div className="surface-card rounded-panel p-3">
        {/* Top Row: Primary Search, Saved Tabs, Sort & Actions */}
        <div
          className={`grid grid-cols-2 gap-2 lg:items-end ${
            showSavedTabs
              ? 'lg:grid-cols-[auto_minmax(0,1fr)_8rem_9.5rem_9.5rem_auto]'
              : 'lg:grid-cols-[minmax(0,1fr)_8rem_9.5rem_9.5rem_auto]'
          }`}
        >
          {showSavedTabs && (
            <Tabs
              value={isSavedTab ? 'saved' : 'all'}
              onChange={(nextTab) => updateFilter('saved_only', nextTab === 'saved')}
              idPrefix={tabIdPrefix}
            >
              <TabList
                aria-label="Filter saved recommendations"
                className="col-span-2 inline-flex items-center p-1 rounded-card bg-surface-sunken border border-hairline shrink-0 lg:col-span-1 justify-self-start"
              >
                <Tab
                  value="all"
                  controls={resultsPanelId}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
                    !isSavedTab
                      ? 'bg-primary-600 text-white shadow-soft-xs'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  All Matches
                </Tab>
                <Tab
                  value="saved"
                  controls={resultsPanelId}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
                    isSavedTab
                      ? 'bg-primary-600 text-white shadow-soft-xs'
                      : 'text-ink-muted hover:text-ink'
                  }`}
                >
                  Saved ({savedCount})
                </Tab>
              </TabList>
            </Tabs>
          )}

          {/* Keyword search: covers titles, companies, descriptions AND skills
              (merged union of the old `q` + `skills` fields). Full width on its
              own row below lg, the flexible track from lg. */}
          <FormField
            label="Keyword search"
            labelClassName="mb-1 block text-xs font-medium text-ink-muted"
            wrapperClassName="col-span-2 min-w-0 lg:col-span-1"
            type="text"
            startIcon={<Search className="w-4 h-4" />}
            placeholder="Keyword, title, company, or skills"
            value={filters.q}
            onChange={(e) => updateFilter('q', e.target.value)}
            className="app-input-sm pl-9 pr-3"
          />

          {/* Location filter */}
          <FormField
            label="Location"
            labelClassName="mb-1 block text-xs font-medium text-ink-muted"
            wrapperClassName="col-span-1 min-w-0"
            type="text"
            placeholder="Location"
            value={filters.location}
            onChange={(e) => updateFilter('location', e.target.value)}
            className="app-input-sm w-full"
          />

          {/* Work Type Selection */}
          <FormField
            as="select"
            label="Work type"
            aria-label="Work type filter"
            labelClassName="mb-1 block text-xs font-medium text-ink-muted"
            wrapperClassName="col-span-1 min-w-0"
            value={filters.work_type}
            onChange={(e) => updateFilter('work_type', e.target.value)}
            className="app-input-sm w-full"
          >
            <option value="">All Work Types</option>
            <option value="remote">Remote</option>
            <option value="on-site">On-site</option>
            <option value="hybrid">Hybrid</option>
          </FormField>

          {/* Sorting */}
          <FormField
            as="select"
            label="Sort"
            aria-label="Sort jobs"
            labelClassName="mb-1 block text-xs font-medium text-ink-muted"
            wrapperClassName="col-span-1 min-w-0"
            value={filters.sort}
            onChange={(e) => updateFilter('sort', e.target.value)}
            className={`app-input-sm w-full ${
              showRelevanceSort && filters.sort === 'relevance'
                ? 'border-primary-500/40 bg-primary-50/70 font-medium text-primary-700 dark:border-primary-500/40 dark:bg-primary-500/15 dark:text-primary-300'
                : ''
            }`}
          >
            {showRelevanceSort && (
              <option value="relevance">Sort: Relevance</option>
            )}
            <option value="recent">Sort: Recent</option>
            <option value="title">Sort: A-Z</option>
          </FormField>

          {/* Trailing actions: Saved searches picker + Save search (students) + Reset */}
          <div className="col-span-1 flex items-center justify-end gap-1.5 self-end">
            {showSavedSearchControls && (
              <>
                <div className="relative">
                  <button
                    type="button"
                    {...savedTriggerProps}
                    aria-label="Saved searches"
                    title="Saved searches"
                    className="inline-flex h-9 items-center gap-1.5 rounded-card border border-hairline bg-surface-raised px-2.5 text-xs font-semibold text-ink-muted hover:bg-surface-sunken hover:text-ink transition-colors whitespace-nowrap"
                  >
                    <Bookmark className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span className="hidden xl:inline">Searches</span>
                    {savedSearches.length > 0 && (
                      <span
                        data-testid="saved-searches-count"
                        className="min-w-[18px] h-[18px] px-1 rounded-pill bg-primary-600/15 text-primary-700 dark:text-primary-300 text-[10px] font-bold inline-flex items-center justify-center"
                      >
                        {savedSearches.length}
                      </span>
                    )}
                    <ChevronDown className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  </button>

                  <div
                    {...savedPanelProps}
                    data-testid="saved-searches-menu"
                    style={popoverStyle}
                    className={`${
                      supportsPopover ? '' : 'absolute right-0 top-full mt-2 z-40 '
                    }w-80 max-w-[calc(100vw-2rem)] rounded-panel border border-hairline bg-surface-overlay shadow-soft-lg p-sm`}
                  >
                    <div className="px-sm py-xs border-b border-hairline mb-xs flex items-center justify-between">
                      <span className="font-body text-caption font-semibold text-ink">
                        Saved Searches ({savedSearches.length}/{savedSearchesLimit})
                      </span>
                    </div>

                    {savedSearches.length === 0 ? (
                      <div className="p-3 text-center text-caption text-ink-muted">
                        No saved searches yet. Save your current filters to reapply them or get alerts.
                      </div>
                    ) : (
                      <div className="space-y-1 max-h-72 overflow-y-auto">
                        {savedSearches.map((item) => {
                          const isBusy = Boolean(busySavedSearchIds?.has(item.id))
                          return (
                            <div
                              key={item.id}
                              className="flex items-center gap-1 rounded-card p-1.5 hov-surface transition-colors"
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  onApplySavedSearch?.(item)
                                  closeSavedMenu({ restoreFocus: true })
                                }}
                                className="flex-1 min-w-0 text-left px-1 py-0.5 rounded-md focus:outline-none"
                              >
                                <span className="block text-caption font-semibold text-ink truncate">
                                  {item.name}
                                </span>
                                <span className="block text-[11px] text-ink-muted truncate">
                                  {formatSearchCriteria(item)}
                                </span>
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                aria-pressed={Boolean(item.alerts_enabled)}
                                aria-label={
                                  item.alerts_enabled
                                    ? `Disable alerts for ${item.name}`
                                    : `Enable alerts for ${item.name}`
                                }
                                title={item.alerts_enabled ? 'Alerts on (click to pause)' : 'Alerts paused (click to enable)'}
                                onClick={() => onToggleSavedSearchAlerts?.(item)}
                                className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-card border border-hairline transition-colors disabled:opacity-50 ${
                                  item.alerts_enabled
                                    ? 'bg-primary-600/10 text-primary-700 dark:text-primary-300'
                                    : 'bg-surface-raised text-ink-subtle hover:text-ink'
                                }`}
                              >
                                {item.alerts_enabled ? (
                                  <Bell className="w-3.5 h-3.5" aria-hidden="true" />
                                ) : (
                                  <BellOff className="w-3.5 h-3.5" aria-hidden="true" />
                                )}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                aria-label={`Delete saved search ${item.name}`}
                                title="Delete saved search"
                                onClick={() => onDeleteSavedSearch?.(item)}
                                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-card border border-hairline bg-surface-raised text-ink-muted hover:text-error-ink hover:bg-error/10 transition-colors disabled:opacity-50"
                              >
                                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={onOpenSaveSearch}
                  disabled={atSavedSearchLimit}
                  aria-label="Save search"
                  title={
                    atSavedSearchLimit
                      ? `Limit of ${savedSearchesLimit} saved searches reached`
                      : 'Save current search & alerts'
                  }
                  className="inline-flex h-9 items-center gap-1.5 rounded-card border border-hairline bg-surface-raised px-2.5 text-xs font-semibold text-ink-muted hover:bg-surface-sunken hover:text-ink transition-colors whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <BookmarkPlus className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span className="hidden xl:inline">Save</span>
                </button>
              </>
            )}

            {/* Reset: icon-button, always visible; disabled with no active
                filters. The count badge is the compact active-filter indication. */}
            <button
              type="button"
              onClick={resetFilters}
              disabled={activeFilterCount === 0}
              title={activeFilterCount > 0 ? `Reset ${activeFilterCount} active filter${activeFilterCount === 1 ? '' : 's'}` : 'No active filters'}
              aria-label="Reset filters"
              className="relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-card border border-hairline bg-surface-raised text-ink-muted hover:bg-surface-sunken hover:text-ink transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <FilterX className="w-4 h-4" />
              {activeFilterCount > 0 && (
                <span
                  data-testid="filter-count-badge"
                  className="absolute -top-1.5 -right-1.5 min-w-[20px] h-5 px-1 rounded-pill bg-primary-600 text-white text-[10px] font-bold inline-flex items-center justify-center"
                >
                  {activeFilterCount}
                </span>
              )}
            </button>
          </div>
        </div>

        {/* Secondary Row: Expandable Eligibility Strip */}
        <div className="mt-3 pt-3 border-t border-hairline">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                aria-expanded={showEligibility}
                onClick={() => setEligibilityExpanded((prev) => !prev)}
                className="inline-flex items-center gap-1 text-caption font-semibold text-ink-muted hover:text-ink transition-colors"
              >
                <span>Eligibility:</span>
                {showEligibility
                  ? <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                  : <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />}
              </button>

              {showEligibility && (
                <>
                  <div className="flex items-center gap-2">
                    <label
                      htmlFor="filter-max-experience"
                      className="text-caption text-ink-muted whitespace-nowrap"
                    >
                      Max Experience
                    </label>
                    <select
                      id="filter-max-experience"
                      aria-label="Max Experience"
                      value={maxExperience}
                      onChange={(e) => updateFilter('max_experience', e.target.value)}
                      className="app-input-sm w-auto min-w-[8.5rem]"
                    >
                      <option value="">Any</option>
                      <option value="0">Fresher (0 yrs)</option>
                      <option value="1">Up to 1 yr</option>
                      <option value="2">Up to 2 yrs</option>
                      <option value="3">Up to 3 yrs</option>
                      <option value="5">Up to 5 yrs</option>
                    </select>
                  </div>

                  <div className="flex items-center gap-2">
                    <label
                      htmlFor="filter-max-cgpa"
                      className="text-caption text-ink-muted whitespace-nowrap"
                    >
                      Max CGPA
                    </label>
                    <select
                      id="filter-max-cgpa"
                      aria-label="Max CGPA"
                      value={maxCgpa}
                      onChange={(e) => updateFilter('max_cgpa', e.target.value)}
                      className="app-input-sm w-auto min-w-[8.5rem]"
                    >
                      <option value="">No cutoff</option>
                      <option value="6.0">6.0 or lower</option>
                      <option value="7.0">7.0 or lower</option>
                      <option value="7.5">7.5 or lower</option>
                      <option value="8.0">8.0 or lower</option>
                      <option value="8.5">8.5 or lower</option>
                    </select>
                  </div>
                </>
              )}
            </div>

            {showEligibility && showApplicantFeatures && (
              <button
                type="button"
                aria-pressed={hideApplied}
                onClick={() => updateFilter('hide_applied', !hideApplied)}
                className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-pill border text-caption font-semibold transition-colors ${
                  hideApplied
                    ? 'bg-primary-50 border-primary-200 text-primary-700 dark:bg-primary-500/15 dark:border-primary-500/35 dark:text-primary-300'
                    : 'bg-surface-sunken border-hairline text-ink-muted hover:text-ink'
                }`}
              >
                <span
                  className={`w-4 h-4 rounded-pill flex items-center justify-center transition-colors ${
                    hideApplied
                      ? 'bg-primary-600 text-white'
                      : 'bg-surface-raised border border-hairline text-transparent'
                  }`}
                >
                  <Check className="w-2.5 h-2.5" aria-hidden="true" />
                </span>
                <span>Hide Applied</span>
              </button>
            )}
          </div>
        </div>

        {/* Unified-board filters: experience-tier pills and company selector.
            Rendered as checkbox labels so the compact toolbar still has only
            button controls for reset and saved-search actions. */}
        <div className="col-span-2 flex flex-wrap items-center gap-2 border-t border-hairline pt-2 lg:col-span-full">
          <span className="text-caption font-semibold text-ink-muted">Experience</span>
          {TIER_OPTIONS.map((option) => {
            const checked = selectedTiers.includes(option.value)
            return (
              <label
                key={option.value}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-pill border px-2.5 py-1 text-xs font-medium transition-colors ${
                  checked
                    ? 'border-primary-500/40 bg-primary-50 text-primary-700 dark:bg-primary-500/10 dark:text-primary-300'
                    : 'border-hairline bg-surface-sunken text-ink-muted hover:text-ink'
                }`}
              >
                <input
                  type="checkbox"
                  className="sr-only"
                  checked={checked}
                  onChange={() => toggleTier(option.value)}
                />
                {option.label}
              </label>
            )
          })}
          {companies.length > 0 && (
            <FormField
              as="select"
              label="Company"
              aria-label="Company filter"
              labelClassName="sr-only"
              wrapperClassName="ml-auto min-w-[9rem]"
              value={filters.company_id || ''}
              onChange={(e) => updateFilter('company_id', e.target.value)}
              className="app-input-sm w-full"
            >
              <option value="">All Companies</option>
              {companies.map((company) => (
                <option key={company.id} value={company.id}>
                  {company.name} ({company.count})
                </option>
              ))}
            </FormField>
          )}
        </div>
      </div>
    </div>
  )
}
