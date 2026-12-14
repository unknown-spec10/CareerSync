import { useState } from 'react'
import { ChevronDown, ClipboardCheck, Download } from 'lucide-react'
import ScrollableRegion from '../../../shared/components/ScrollableRegion'

// Debrief report, built from the same primitives as every other app page:
// app-page-title + eyebrow header, surface-card sections, app-btn actions
// in a single header row. No page-local typefaces or button shapes — the
// report reads as part of the product, not a standalone artifact.
const RUBRIC_ORDER = {
  coding: ['problem_solving', 'code_quality', 'communication', 'ai_collaboration'],
  discussion: ['problem_framing', 'architecture_depth', 'tradeoffs_edge_cases', 'communication'],
}
const RUBRIC_LABEL = {
  problem_solving: 'Problem Solving',
  code_quality: 'Code Quality',
  communication: 'Communication',
  ai_collaboration: 'AI Collaboration',
  problem_framing: 'Problem Framing',
  architecture_depth: 'Architecture & Domain Depth',
  tradeoffs_edge_cases: 'Trade-offs & Edge Cases',
}
const MODE_LABEL = { coding: 'Coding interview', discussion: 'System design & discussion' }

// Older payloads and future keys still get a readable heading rather than a
// blank card.
function labelFor(key) {
  return RUBRIC_LABEL[key]
    || String(key).replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase())
}

function ScoreBar({ percent, weakest, label }) {
  return (
    <div
      className="h-2 w-40 rounded-full bg-hairline overflow-hidden"
      role="progressbar"
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
    >
      <div
        className={`h-full rounded-full ${weakest ? 'bg-error' : 'bg-primary-600 dark:bg-primary-500'}`}
        style={{ width: `${percent}%` }}
      />
    </div>
  )
}

export default function Debrief({ title, debrief, onNewMock, topActions, mode = 'coding', role = null }) {
  const [openMoment, setOpenMoment] = useState(null)

  const download = () => {
    const blob = new Blob([JSON.stringify(debrief, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `careersync-debrief-${debrief.session_id}.json`
    a.click()
    // Defer revocation: revoking synchronously can cancel the download in
    // browsers that start it asynchronously.
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  const rubric = debrief.rubric ?? {}
  const order = RUBRIC_ORDER[mode] ?? RUBRIC_ORDER.coding
  // A payload is always in its mode's vocabulary; falling back to whatever
  // keys it actually carries keeps an older debrief readable rather than blank.
  const scored = (order.some((key) => rubric[key]) ? order : Object.keys(rubric))
    .map((key) => ({ key, item: rubric[key] }))
    .filter(({ item }) => item && item.max > 0)
  const overallPercent = scored.length > 0
    ? Math.round((scored.reduce((sum, { item }) => sum + item.score / item.max, 0) / scored.length) * 100)
    : null
  const weakestKey = scored.reduce(
    (weakest, entry) => (
      !weakest || entry.item.score / entry.item.max < weakest.item.score / weakest.item.max
        ? entry
        : weakest
    ),
    null,
  )?.key

  return (
    <div className="min-h-screen bg-canvas text-ink font-body py-12 px-4">
      <div className="max-w-4xl mx-auto">
        <header className="mb-10">
          <div className="flex flex-wrap items-start justify-between gap-6">
            <div>
              <p className="eyebrow mb-2">Interview debrief</p>
              <h1 className="app-page-title flex items-center gap-3">
                <ClipboardCheck
                  className="text-primary-600 dark:text-primary-400"
                  size={32}
                  aria-hidden="true"
                />
                {title}
              </h1>
            </div>
            {overallPercent !== null && (
              <div className="flex flex-col items-end">
                <span className="font-display text-title-lg text-ink tabular-nums">
                  {overallPercent}%
                </span>
                <span className="text-caption text-ink-muted">Overall score</span>
              </div>
            )}
          </div>
              <p className="app-page-subtitle">{debrief.executive_summary}</p>
              <p className="mt-2 text-caption text-ink-muted">
                {role?.title ? `${role.title}${role.company ? ` · ${role.company}` : ''} — ` : ''}
                {MODE_LABEL[mode] ?? MODE_LABEL.coding}
              </p>
          <div className="mt-6 flex flex-wrap gap-3">
            <button type="button" onClick={download} className="app-btn-secondary app-btn-sm">
              <Download size={16} aria-hidden="true" />
              <span>Download report</span>
            </button>
            {topActions}
            <button type="button" onClick={onNewMock} className="app-btn-secondary app-btn-sm">
              <span>Start new mock</span>
            </button>
          </div>
        </header>

        {scored.length > 0 && (
          <section aria-labelledby="rubric-heading" className="surface-card p-6 md:p-8 mb-8">
            <h2 id="rubric-heading" className="app-section-title mb-6">
              Rubric breakdown
            </h2>
            <ul className="flex flex-col gap-4">
              {scored.map(({ key, item }) => {
                const percent = Math.round((item.score / item.max) * 100)
                const isWeakest = key === weakestKey
                return (
                  <li
                    key={key}
                    className="rounded-card border border-hairline bg-surface-sunken p-4 md:p-5 grid grid-cols-1 md:grid-cols-[1fr_auto] items-center gap-4"
                  >
                    <div className="flex flex-col gap-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-body font-semibold text-ink">
                          {labelFor(key)}
                        </span>
                        {isWeakest && (
                          <span className="rounded-pill bg-error/10 px-2.5 py-0.5 text-caption text-error-ink">
                            Weakest area
                          </span>
                        )}
                      </div>
                      <p className="text-caption text-ink-muted text-pretty">{item.summary}</p>
                    </div>
                    <div className="flex items-center gap-4">
                      <ScoreBar
                        percent={percent}
                        weakest={isWeakest}
                        label={`${labelFor(key)} score ${item.score} out of ${item.max}`}
                      />
                      <span
                        className={`text-body font-semibold tabular-nums whitespace-nowrap ${
                          isWeakest ? 'text-error-ink' : 'text-ink'
                        }`}
                      >
                        {item.score.toFixed(1)}
                        <span className="font-normal text-ink-muted"> / {item.max}</span>
                      </span>
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        )}

        {debrief.key_moments && debrief.key_moments.length > 0 && (
          <section aria-labelledby="moments-heading" className="surface-card p-6 md:p-8 mb-8">
            <h2 id="moments-heading" className="app-section-title mb-6">
              Key moments
            </h2>
            <ol className="flex flex-col gap-4">
              {debrief.key_moments.map((m) => {
                const open = openMoment === m.id
                return (
                  <li key={m.id} className="rounded-card border border-hairline bg-surface-sunken p-4 md:p-5">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setOpenMoment(open ? null : m.id)}
                      className="w-full flex items-start gap-3 text-left group"
                    >
                      <time className="mt-0.5 shrink-0 font-mono text-caption text-primary-600 dark:text-primary-400 tabular-nums">
                        {m.timestamp}
                      </time>
                      <span className="flex flex-1 flex-col gap-1 min-w-0">
                        <span className="text-body font-semibold text-ink group-hover:text-primary-600 dark:group-hover:text-primary-400 transition-colors">
                          {m.headline}
                        </span>
                        {m.note && !open && (
                          <span className="text-caption text-ink-muted line-clamp-2">{m.note}</span>
                        )}
                      </span>
                      <ChevronDown
                        size={16}
                        className="text-ink-subtle shrink-0 mt-1 transition-transform"
                        style={{ transform: open ? 'rotate(180deg)' : '' }}
                        aria-hidden="true"
                      />
                    </button>
                    {open && (m.code_diff || m.note) && (
                      <div className="mt-4 flex flex-col gap-3">
                        {m.code_diff && (
                          <ScrollableRegion
                            as="pre"
                            label={`Code diff for ${m.headline}`}
                            className="overflow-x-auto rounded-card border border-hairline bg-surface-raised px-4 py-3"
                          >
                            <code className="font-mono text-caption text-ink">{m.code_diff}</code>
                          </ScrollableRegion>
                        )}
                        {m.note && (
                          <p className="text-caption text-ink-muted text-pretty">{m.note}</p>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ol>
          </section>
        )}

        {debrief.study_plan && debrief.study_plan.length > 0 && (
          <section aria-labelledby="study-heading" className="surface-card p-6 md:p-8 mb-8">
            <h2 id="study-heading" className="app-section-title mb-6">
              Recommended study plan
            </h2>
            <ol className="flex flex-col gap-4">
              {debrief.study_plan.map((item, i) => (
                <li
                  key={i}
                  className="flex items-start gap-4 rounded-card border border-hairline bg-surface-sunken p-4 md:p-5"
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-pill bg-primary-600 text-white text-caption font-semibold dark:bg-primary-500">
                    {i + 1}
                  </span>
                  <div className="flex flex-col gap-1 min-w-0">
                    <span className="text-body font-semibold text-ink">{item.title}</span>
                    <span className="text-caption text-ink-muted text-pretty">{item.detail}</span>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        )}
      </div>
    </div>
  )
}
