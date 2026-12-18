import { useId } from 'react'
import { AlertTriangle, Award, CheckCircle, FileText, Pencil, Sparkles } from 'lucide-react'
import CircularGauge from '../../../shared/components/CircularGauge'
import ProgressBar from '../../../shared/components/ProgressBar'
import Heading from '../../../shared/components/Heading'
import { getSuggestionTarget } from '../utils/resumeTemplates'

const BREAKDOWN_LABELS = {
  keyword_match: 'Keyword Match (35%)',
  completeness: 'Section Completeness (20%)',
  experience_depth: 'Experience Depth (20%)',
  formatting: 'Formatting (15%)',
  contact_info: 'Contact Info (10%)',
}

const scoreColor = (value) => (value >= 80 ? '#10b981' : value >= 60 ? '#f59e0b' : '#ef4444')
const scoreRating = (value) => (value >= 80 ? 'EXCELLENT' : value >= 60 ? 'AVERAGE' : 'NEEDS FIXES')

/**
 * ATS grader. Renders nothing until there is a scorecard, but a failure is
 * always shown inline with a Retry: a 404 means "nothing parsed to grade yet"
 * and the user needs to read that instead of facing an empty panel.
 */
export default function ScorecardSection({
  scorecard,
  loading,
  error,
  selectedJobId,
  onSelectJob,
  recommendations,
  onRetry,
  headingRef,
  onEditSuggestion,
  onExportTailoredPdf,
}) {
  const breakdownIdPrefix = useId()
  const totalRating = scorecard ? scoreRating(scorecard.total) : ''

  return (
    <>
      {error && !scorecard && !loading && (
        <div role="alert" className="mb-8 flex flex-col gap-3 rounded-card border border-warning/25 bg-warning/10 p-4 text-caption text-warning-ink sm:flex-row sm:items-center sm:justify-between">
          <span className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </span>
          <button
            type="button"
            onClick={onRetry}
            className="app-btn-secondary app-btn-sm shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {scorecard && (
        <div className="mb-8 p-6 rounded-panel border border-hairline">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 mb-6 pb-4 border-b border-hairline min-w-0">
            <div>
              <Heading
                level={3}
                ref={headingRef}
                tabIndex={-1}
                className="text-title text-ink flex items-center gap-2 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
              >
                <Award className="w-5 h-5 text-warning-ink" aria-hidden="true" />
                ATS Resume Grader
              </Heading>
              <p className="text-caption text-ink-muted mt-1">Checks your resume&apos;s keywords, structure, and ATS readability.</p>
            </div>
            {/* Selector. The option labels are long job titles, so the select
                must not size itself to its widest option — that is what made
                the whole profile page scroll sideways. */}
            <div className="flex min-w-0 items-center gap-2">
              <label htmlFor="scoring-mode" className="app-label shrink-0">Scoring Mode:</label>
              <select
                id="scoring-mode"
                value={selectedJobId}
                onChange={(e) => onSelectJob(e.target.value)}
                className="app-input w-auto min-w-0 max-w-[22rem] pr-8"
              >
                <option value="">General Scan (Market Demand)</option>
                {recommendations.map((rec) => (
                  <option key={rec.id} value={rec.job?.id || rec.job_id}>
                    Job Specific: {rec.job?.title || rec.title} ({rec.job?.company || rec.company})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {loading ? (
            <div className="flex items-center justify-center py-12">
              <div
                className="w-8 h-8 border-3 border-primary-500 border-t-transparent rounded-pill animate-spin"
                aria-hidden="true"
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
              {/* Left: Dial Column */}
              <div className="lg:col-span-4 flex flex-col items-center text-center">
                <CircularGauge
                  role="meter"
                  value={scorecard.total}
                  min={0}
                  max={100}
                  label="Overall ATS resume score"
                  valueText={`${scorecard.total}%, ${totalRating}`}
                  strokeColor={scoreColor(scorecard.total)}
                >
                  <span className="text-title-lg text-ink font-mono">
                    {scorecard.total}%
                  </span>
                  <span className="text-overline text-ink-subtle uppercase mt-0.5">
                    {totalRating}
                  </span>
                </CircularGauge>
                <p className="text-caption text-ink-muted mt-4 leading-normal max-w-[200px]">
                  Matched against <strong className="text-ink">{scorecard.target_job_title || 'General Market Demand'}</strong>
                </p>
              </div>

              {/* Right: Breakdown & Suggs Column */}
              <div className="lg:col-span-8 space-y-4">
                {/* Progress bars */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-3">
                  {Object.entries(scorecard.breakdown || {}).map(([key, val]) => {
                    const labelId = `${breakdownIdPrefix}-${key}`
                    return (
                      <div key={key}>
                        <div className="flex justify-between text-caption font-semibold mb-1">
                          <span id={labelId} className="text-ink-muted">{BREAKDOWN_LABELS[key] || key}</span>
                          <span className="font-mono text-ink">{val}%</span>
                        </div>
                        <ProgressBar
                          role="meter"
                          value={val}
                          min={0}
                          max={100}
                          labelledBy={labelId}
                          className="w-full bg-surface-raised rounded-pill h-1.5 overflow-hidden"
                          barClassName="h-full rounded-pill transition-all duration-500"
                          barStyle={{ backgroundColor: scoreColor(val) }}
                        />
                      </div>
                    )
                  })}
                </div>

                {/* Top Actionable Suggestions */}
                {scorecard.suggestions && scorecard.suggestions.length > 0 && (
                  <div className="mt-4 pt-4 border-t border-hairline">
                    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                      <Heading level={4} className="app-label flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-primary-500 dark:text-primary-400" aria-hidden="true" />
                        Improvement Checklist
                      </Heading>
                      {onExportTailoredPdf && (
                        <button
                          type="button"
                          onClick={onExportTailoredPdf}
                          className="app-btn-secondary app-btn-sm inline-flex items-center gap-1.5"
                        >
                          <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Tailor &amp; Export PDF</span>
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                      {scorecard.suggestions.map((sugg, idx) => {
                        const isPositive = sugg.toLowerCase().includes('excellent') || sugg.toLowerCase().includes('great job')
                        const target = isPositive ? null : getSuggestionTarget(sugg)
                        return (
                          <div
                            key={`sugg-${sugg.slice(0, 30)}-${idx}`}
                            className={`flex flex-col justify-between gap-2 p-2.5 rounded-card text-caption ${
                              isPositive
                                ? 'bg-success/10 text-success-ink border border-success/25'
                                : 'bg-warning/10 text-warning-ink border border-warning/25'
                            }`}
                          >
                            <div className="flex items-start gap-2">
                              {isPositive ? (
                                <CheckCircle className="w-4 h-4 text-success-ink flex-shrink-0 mt-0.5" aria-hidden="true" />
                              ) : (
                                <AlertTriangle className="w-4 h-4 text-warning-ink flex-shrink-0 mt-0.5" aria-hidden="true" />
                              )}
                              <span className="leading-tight">{sugg}</span>
                            </div>
                            {!isPositive && target && onEditSuggestion && (
                              <div className="flex justify-end">
                                <button
                                  type="button"
                                  onClick={() => onEditSuggestion(target.anchor)}
                                  className="inline-flex items-center gap-1 rounded-pill border border-warning/35 bg-surface-raised px-2.5 py-0.5 text-[11px] font-semibold text-ink transition-colors hover:border-primary-500 hover:text-primary-600 dark:hover:text-primary-400"
                                >
                                  <Pencil className="h-3 w-3" aria-hidden="true" />
                                  <span>{target.actionLabel}</span>
                                </button>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </>
  )
}
