import { useRef, useState } from 'react'
import {
  Search,
  FilterX,
  Check,
  ChevronDown,
  ChevronUp,
} from 'lucide-react'
import FormField from '../../../shared/components/FormField'
import { useStickyScrollPadding } from '../../../shared/hooks/useStickyScrollPadding'

// Sticky two-row filter toolbar for the jobs listing.
// Top row: optional All Matches / Saved tabs (Recommended mode), keyword search
// (title/company/description/skills union), location, work type, sort, and
// reset icon-button with active-filter count badge.
// Bottom row: expandable eligibility strip (Max Experience, Max CGPA, and
// Hide Applied pill toggle for students).
export default function FilterBar({
  filters,
  updateFilter,
  resetFilters,
  activeFilterCount,
  showApplicantFeatures,
  viewMode = 'recommended',
  savedCount = 0,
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
  const showRelevanceSort = showApplicantFeatures && viewMode === 'recommended'
  const showSavedTabs = showApplicantFeatures && viewMode === 'recommended'
  const toolbarRef = useRef(null)

  useStickyScrollPadding(toolbarRef, { edge: 'top' })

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
        {/* Top Row: Primary Search, Saved Tabs & Sort */}
        <div
          className={`grid grid-cols-2 gap-2 lg:items-end ${
            showSavedTabs
              ? 'lg:grid-cols-[auto_minmax(0,1fr)_8rem_9rem_10rem_auto]'
              : 'lg:grid-cols-[minmax(0,1fr)_8rem_9rem_10rem_auto]'
          }`}
        >
          {showSavedTabs && (
            <div
              role="tablist"
              aria-label="Filter saved recommendations"
              className="col-span-2 inline-flex items-center p-1 rounded-card bg-surface-sunken border border-hairline shrink-0 lg:col-span-1 justify-self-start"
            >
              <button
                type="button"
                role="tab"
                aria-selected={!isSavedTab}
                onClick={() => updateFilter('saved_only', false)}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
                  !isSavedTab
                    ? 'bg-primary-600 text-white shadow-soft-xs'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                All Matches
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={isSavedTab}
                onClick={() => updateFilter('saved_only', true)}
                className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
                  isSavedTab
                    ? 'bg-primary-600 text-white shadow-soft-xs'
                    : 'text-ink-muted hover:text-ink'
                }`}
              >
                Saved ({savedCount})
              </button>
            </div>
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
            className="app-input-sm w-full"
          >
            {showRelevanceSort && (
              <option value="relevance">Sort: Relevance</option>
            )}
            <option value="recent">Sort: Recent</option>
            <option value="title">Sort: A-Z</option>
          </FormField>

          {/* Reset: icon-button, always visible; disabled with no active
              filters. The count badge is the compact active-filter indication. */}
          <button
            type="button"
            onClick={resetFilters}
            disabled={activeFilterCount === 0}
            title={activeFilterCount > 0 ? `Reset ${activeFilterCount} active filter${activeFilterCount === 1 ? '' : 's'}` : 'No active filters'}
            aria-label="Reset filters"
            className="relative col-span-1 inline-flex h-9 w-9 items-center justify-center justify-self-end rounded-card border border-hairline bg-surface-raised text-ink-muted hover:bg-surface-sunken hover:text-ink transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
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
      </div>
    </div>
  )
}
