import { useRef } from 'react'
import {
  Search,
  FilterX
} from 'lucide-react'
import FormField from '../../../shared/components/FormField'
import { useStickyScrollPadding } from '../../../shared/hooks/useStickyScrollPadding'

// Compact single-row filter toolbar for the jobs listing.
// Controlled entirely via props; owns no state.
//
// Layout: a grid, not a wrapping flex row. The old `flex flex-wrap` let the
// flex-1 keyword field absorb the free space and push the reset button onto a
// line of its own — an icon marooned under the search box. A grid cannot do
// that: below lg it is two columns (search spans both, then location+type,
// then sort+reset), and from lg it is one row of five tracks. The reset
// button keeps its own auto-width track and aligns to the end.
// The former Skills field is merged into the keyword input: a keyword
// matches when EITHER the old title/company/description check OR the old
// skills check would have matched (union — see JobsPage.matchesFilters
// and GET /api/jobs `q`), so no separate skills param is sent anymore.
// The Learning Paths link lived here before; it is navigation, not a
// filter, so it now lives in the JobsPage header row next to Refresh.
const TIER_OPTIONS = [
  { value: 'intern', label: 'Intern' },
  { value: 'fresher', label: 'Fresher' },
  { value: 'early_career', label: 'Early Career' },
  { value: 'experienced', label: 'Experienced' },
]

export default function FilterBar({
  filters,
  updateFilter,
  resetFilters,
  activeFilterCount,
  showApplicantFeatures,
  savedCount = 0,
  facets = null,
}) {
  const isSavedTab = Boolean(filters.saved_only)
  const toolbarRef = useRef(null)
  const selectedTiers = Array.isArray(filters.tier) ? filters.tier : []
  const companies = facets?.companies || []

  const toggleTier = (tier) => {
    const next = selectedTiers.includes(tier)
      ? selectedTiers.filter((value) => value !== tier)
      : [...selectedTiers, tier]
    updateFilter('tier', next)
  }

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
    // background fill (bg-background light / dark:bg-inverse-surface, both
    // solid #FAF7F2 / #0a0e14) plus top padding mirroring main's own top
    // padding (p-margin-mobile / md:p-margin-desktop) and bottom padding:
    // scrolling cards slide UNDER this opaque band and vanish before ever
    // reaching the inner toolbar's rounded edge, so no sliced titles/icons
    // peek through between the header and the bar at any scroll position,
    // light or dark mode, at any width. z-20 stays under the header (z-30);
    // modals/toasts (z-50) still float above.
    <div
      ref={toolbarRef}
      data-testid="jobs-filter-toolbar"
      className="sticky -top-4 md:-top-8 z-20 bg-canvas pt-margin-mobile md:pt-margin-desktop pb-lg"
    >
      <div
        className={`surface-card rounded-panel grid grid-cols-2 gap-2 p-3 lg:items-center ${
          showApplicantFeatures
            ? 'lg:grid-cols-[auto_minmax(0,1fr)_8rem_9rem_10rem_auto]'
            : 'lg:grid-cols-[minmax(0,1fr)_8rem_9rem_10rem_auto]'
        }`}
      >
        {showApplicantFeatures && (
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
          {showApplicantFeatures && (
            <option value="relevance">Sort: Relevance</option>
          )}
          <option value="recent">Sort: Recent</option>
          <option value="title">Sort: A-Z</option>
        </FormField>

        {/* Reset: icon-button, always visible; disabled with no active
            filters. The count badge is the compact active-filter indication
            (replaces the old per-filter pills + "Reset Filters" button row). */}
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

        {/* Unified-board filters: experience-tier pills and company selector.
            Rendered as checkbox labels so the compact toolbar still has only the
            reset action as a button. */}
        <div className="col-span-2 flex flex-wrap items-center gap-2 border-t border-hairline pt-2">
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
