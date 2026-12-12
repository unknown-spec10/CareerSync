import { useState } from 'react'
import { ChevronDown, Download } from 'lucide-react'

// Editorial debrief layout generated in Stitch ("CareerSync — Interview
// Debrief", screen node_14617389088380473276): narrow column, hairline
// dividers, rubric rows with thin bars, a timeline of key moments, and a
// numbered study plan. Stitch design tokens are mapped onto the app theme
// (bg-surface -> bg-canvas, outline-subtle -> hairline, warning-ink ->
// warning); the generated typefaces are scoped via font-editorial/article/
// numerals in tailwind.config.js.
const RUBRIC_ORDER = ['problem_solving', 'code_quality', 'communication', 'ai_collaboration']
const RUBRIC_LABEL = {
  problem_solving: 'Problem Solving',
  code_quality: 'Code Quality',
  communication: 'Communication',
  ai_collaboration: 'AI Collaboration',
}

function Eyebrow({ children }) {
  return (
    <span className="font-article text-caption uppercase tracking-[0.18em] text-ink-muted">
      {children}
    </span>
  )
}

function SectionHeading({ eyebrow, title, headingId }) {
  return (
    <div className="flex flex-col gap-xs">
      <Eyebrow>{eyebrow}</Eyebrow>
      <h2 id={headingId} className="font-editorial text-3xl text-ink">{title}</h2>
    </div>
  )
}

export default function Debrief({ title, debrief, onNewMock, footerActions }) {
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
  const scored = RUBRIC_ORDER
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

  const quietActionClass =
    'inline-flex items-center justify-center gap-xs py-xs font-article text-body text-ink-muted transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-canvas rounded-sm'

  return (
    <main className="min-h-screen bg-canvas text-ink antialiased">
      <div className="mx-auto w-full max-w-[860px] px-md sm:px-xl flex flex-col">
        <header className="flex items-center justify-between gap-lg pt-xl pb-lg">
          <span className="font-editorial text-2xl tracking-tight text-ink">CareerSync</span>
          <nav aria-label="Report utilities" className="flex items-center gap-lg">
            <button type="button" onClick={download} className={quietActionClass}>
              <Download size={16} aria-hidden="true" />
              <span>Download report</span>
            </button>
            <button type="button" onClick={onNewMock} className={quietActionClass}>
              <span>Start new mock</span>
            </button>
          </nav>
        </header>

        <div className="flex flex-col gap-section pb-section-lg">
          <section aria-labelledby="debrief-title" className="flex flex-col gap-xl pt-lg">
            <div className="grid grid-cols-1 md:grid-cols-[1fr_auto] items-end gap-xl pb-xl border-b border-hairline">
              <div className="flex flex-col gap-md">
                <Eyebrow>Post-Interview Debrief</Eyebrow>
                <h1 id="debrief-title" className="font-editorial text-display-xl text-ink text-balance">
                  {title}
                </h1>
              </div>
              {overallPercent !== null && (
                <div className="flex flex-col items-start md:items-end gap-xs">
                  <span className="font-editorial text-display-xl text-ink tabular-nums">
                    {overallPercent}%
                  </span>
                  <span className="font-article text-body text-ink-muted">Overall score</span>
                </div>
              )}
            </div>
            <p className="font-article text-xl md:text-2xl leading-relaxed text-ink-muted text-pretty max-w-prose">
              {debrief.executive_summary}
            </p>
          </section>

          {scored.length > 0 && (
            <section aria-labelledby="rubric-heading" className="flex flex-col gap-lg">
              <SectionHeading eyebrow="Evaluation" title="Rubric breakdown" headingId="rubric-heading" />
              <ul className="divide-y divide-hairline border-t border-b border-hairline">
                {scored.map(({ key, item }) => {
                  const percent = Math.round((item.score / item.max) * 100)
                  const isWeakest = key === weakestKey
                  return (
                    <li
                      key={key}
                      className="py-lg grid grid-cols-1 md:grid-cols-[220px_1fr_auto] items-center gap-md"
                    >
                      <div className="flex flex-wrap items-baseline gap-sm">
                        <span className="font-article text-body font-medium text-ink">
                          {RUBRIC_LABEL[key]}
                        </span>
                        {isWeakest && (
                          <span className="font-article text-caption uppercase tracking-wider text-warning">
                            Focus area
                          </span>
                        )}
                      </div>
                      <div
                        className="w-full h-1 bg-hairline rounded-full overflow-hidden"
                        role="progressbar"
                        aria-valuenow={percent}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${RUBRIC_LABEL[key]} score ${item.score} out of ${item.max}`}
                      >
                        <div
                          className={`h-full rounded-full ${isWeakest ? 'bg-warning' : 'bg-primary'}`}
                          style={{ width: `${percent}%` }}
                        />
                      </div>
                      <span
                        className={`font-numerals text-body tabular-nums md:text-right ${
                          isWeakest ? 'text-warning' : 'text-ink'
                        }`}
                      >
                        {item.score.toFixed(1)}/{item.max}
                      </span>
                      <p className="md:col-span-3 font-article text-body text-ink-muted text-pretty">
                        {item.summary}
                      </p>
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          {debrief.key_moments && debrief.key_moments.length > 0 && (
            <section aria-labelledby="moments-heading" className="flex flex-col gap-xl">
              <SectionHeading eyebrow="Session log" title="Key moments" headingId="moments-heading" />
              <ol className="relative border-l border-hairline ml-sm flex flex-col gap-xl">
                {debrief.key_moments.map((m) => {
                  const open = openMoment === m.id
                  return (
                    <li key={m.id} className="relative pl-xl flex flex-col gap-sm">
                      <span
                        aria-hidden="true"
                        className={`absolute -left-[5px] top-2 w-2.5 h-2.5 rounded-full ${
                          open ? 'bg-primary' : 'bg-ink-muted/40'
                        }`}
                      />
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => setOpenMoment(open ? null : m.id)}
                        className="w-full flex items-baseline gap-md text-left group"
                      >
                        <time className="font-numerals text-caption text-ink-muted tabular-nums shrink-0">
                          {m.timestamp}
                        </time>
                        <span className="font-article text-body font-medium text-ink group-hover:text-primary transition-colors">
                          {m.headline}
                        </span>
                        <ChevronDown
                          size={16}
                          className="text-ink-muted shrink-0 ml-auto transition-transform"
                          style={{ transform: open ? 'rotate(180deg)' : '' }}
                          aria-hidden="true"
                        />
                      </button>
                      {open && (
                        <div className="flex flex-col gap-sm max-w-prose">
                          {m.code_diff && (
                            <pre className="bg-surface-raised border border-hairline rounded-lg px-md py-sm overflow-x-auto">
                              <code className="font-numerals text-caption text-ink">{m.code_diff}</code>
                            </pre>
                          )}
                          {m.note && (
                            <p className="font-article text-body text-ink-muted text-pretty">{m.note}</p>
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
            <section aria-labelledby="study-heading" className="flex flex-col gap-lg">
              <SectionHeading
                eyebrow="Recommended next steps"
                title="Study plan"
                headingId="study-heading"
              />
              <ol className="divide-y divide-hairline border-t border-b border-hairline">
                {debrief.study_plan.map((item, i) => (
                  <li
                    key={i}
                    className="py-lg grid grid-cols-1 md:grid-cols-[48px_1fr] items-baseline gap-sm"
                  >
                    <span className="font-numerals text-caption text-ink-muted tabular-nums">
                      {String(i + 1).padStart(2, '0')}
                    </span>
                    <div className="flex flex-col gap-xs">
                      <span className="font-article text-body font-medium text-ink">{item.title}</span>
                      <span className="font-article text-body text-ink-muted text-pretty">{item.detail}</span>
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {footerActions && (
            <section aria-label="Next actions" className="pt-md flex flex-wrap items-center gap-xl">
              {footerActions}
            </section>
          )}
        </div>
      </div>
    </main>
  )
}
