import { useState } from 'react'
import { ChevronDown, Download } from 'lucide-react'

// Stylized debrief panel (Stitch project "CareerSync — Interview Debrief",
// screen node_14617389088380473276, per the supplied dark reference): a
// bordered panel with pill actions, serif title + arc score, segmented
// rubric bars, a pill-timestamp timeline, and numbered study-plan cards.
// Colors come from app theme tokens (canvas/surface/primary/error), so the
// light theme follows the identical design; only the title uses the
// scoped editorial serif.
const RUBRIC_ORDER = ['problem_solving', 'code_quality', 'communication', 'ai_collaboration']
const RUBRIC_LABEL = {
  problem_solving: 'Problem Solving',
  code_quality: 'Code Quality',
  communication: 'Communication',
  ai_collaboration: 'AI Collaboration',
}

function SectionLabel({ index, title, headingId }) {
  return (
    <h2
      id={headingId}
      className="font-mono text-caption tracking-[0.2em] uppercase text-ink-muted"
    >
      <span className="text-ink-subtle">{index}</span>
      {' / '}
      {title}
    </h2>
  )
}

// Segmented score bar (5 segments, fractional fill on the partial segment),
// as in the reference design. The weakest rubric fills in the error colour.
function SegmentedBar({ percent, weakest, label }) {
  return (
    <div
      className="flex items-center gap-1 w-40 sm:w-48"
      role="progressbar"
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
    >
      {Array.from({ length: 5 }, (_, i) => {
        const fill = Math.min(1, Math.max(0, percent / 20 - i))
        return (
          <span
            key={i}
            aria-hidden="true"
            className="h-1.5 flex-1 rounded-full bg-hairline overflow-hidden"
          >
            <span
              className={`block h-full rounded-full ${weakest ? 'bg-error' : 'bg-primary'}`}
              style={{ width: `${fill * 100}%` }}
            />
          </span>
        )
      })}
    </div>
  )
}

export default function Debrief({ title, debrief, onNewMock, footerActions, topActions }) {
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

  const pillClass =
    'inline-flex items-center justify-center gap-xs px-3 py-1.5 rounded-full border border-hairline font-body text-caption text-ink-muted transition-colors hover:text-ink hover:border-hairline-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface-raised'

  return (
    <main className="min-h-screen bg-canvas text-ink antialiased px-md sm:px-xl py-lg sm:py-xl overflow-y-auto">
      <div className="mx-auto w-full max-w-[880px] rounded-2xl border border-hairline bg-surface-raised shadow-soft-sm px-md sm:px-xl pt-lg pb-xl flex flex-col gap-10">
        <header className="flex flex-wrap items-center justify-between gap-md pb-lg border-b border-hairline">
          <span className="inline-flex items-center gap-xs font-display text-title font-bold tracking-tight text-ink">
            <span aria-hidden="true" className="w-2 h-2 rounded-full bg-primary" />
            CareerSync
          </span>
          <nav aria-label="Report utilities" className="flex flex-wrap items-center gap-sm">
            <button type="button" onClick={download} className={pillClass}>
              <Download size={14} aria-hidden="true" />
              <span>Download report</span>
            </button>
            {topActions}
            <button
              type="button"
              onClick={onNewMock}
              className={`${pillClass} border-primary text-primary hover:text-primary`}
            >
              <span>Start new mock</span>
            </button>
          </nav>
        </header>

        <section aria-labelledby="debrief-title" className="flex flex-col gap-lg">
          <div className="flex flex-wrap items-end justify-between gap-xl">
            <div className="flex flex-col gap-md">
              <span className="inline-flex items-center gap-xs font-mono text-caption tracking-[0.2em] uppercase text-primary">
                <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-primary" />
                [ Post-Interview Debrief ]
              </span>
              <h1 id="debrief-title" className="font-editorial text-5xl md:text-6xl font-semibold text-ink text-balance">
                {title}
              </h1>
            </div>
            {overallPercent !== null && (
              <div className="flex items-center gap-sm">
                <svg
                  aria-hidden="true"
                  width="30"
                  height="72"
                  viewBox="0 0 32 72"
                  className="shrink-0"
                >
                  <path
                    d="M30 6 A30 30 0 1 0 30 66"
                    fill="none"
                    stroke="var(--color-primary)"
                    strokeWidth="3"
                    strokeLinecap="round"
                  />
                </svg>
                <div className="flex flex-col gap-xs">
                  <span className="font-display text-5xl md:text-6xl font-extrabold text-ink tabular-nums leading-none">
                    {overallPercent}%
                  </span>
                  <span className="font-body text-caption uppercase tracking-[0.18em] text-ink-muted">
                    Overall score
                  </span>
                </div>
              </div>
            )}
          </div>
          <p className="rounded-lg border border-hairline border-l-2 border-l-primary bg-surface-sunken px-md py-sm font-body text-body leading-relaxed text-ink-muted text-pretty">
            {debrief.executive_summary}
          </p>
        </section>

        {scored.length > 0 && (
          <section aria-labelledby="rubric-heading" className="flex flex-col gap-md">
            <SectionLabel index="01" title="Rubric breakdown" headingId="rubric-heading" />
            <ul className="flex flex-col gap-sm">
              {scored.map(({ key, item }) => {
                const percent = Math.round((item.score / item.max) * 100)
                const isWeakest = key === weakestKey
                return (
                  <li
                    key={key}
                    className="rounded-lg border border-hairline bg-canvas px-md py-md grid grid-cols-1 md:grid-cols-[1fr_auto] items-center gap-md"
                  >
                    <div className="flex flex-col gap-xs min-w-0">
                      <div className="flex flex-wrap items-baseline gap-sm">
                        <span className="font-body text-body font-semibold text-ink">
                          {RUBRIC_LABEL[key]}
                        </span>
                        {isWeakest && (
                          <span className="font-mono text-caption tracking-wider text-error">
                            [ Weakest area ]
                          </span>
                        )}
                      </div>
                      <p className="font-body text-caption leading-relaxed text-ink-muted text-pretty">
                        {item.summary}
                      </p>
                    </div>
                    <div className="flex items-center gap-md">
                      <SegmentedBar
                        percent={percent}
                        weakest={isWeakest}
                        label={`${RUBRIC_LABEL[key]} score ${item.score} out of ${item.max}`}
                      />
                      <span
                        className={`font-body text-body font-semibold tabular-nums whitespace-nowrap ${
                          isWeakest ? 'text-error' : 'text-ink'
                        }`}
                      >
                        {item.score.toFixed(1)}
                        <span className="text-ink-muted font-normal"> / {item.max}</span>
                      </span>
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        )}

        {debrief.key_moments && debrief.key_moments.length > 0 && (
          <section aria-labelledby="moments-heading" className="flex flex-col gap-lg">
            <SectionLabel index="02" title="Key moments" headingId="moments-heading" />
            <ol className="relative border-l border-hairline ml-7 flex flex-col gap-lg">
              {debrief.key_moments.map((m) => {
                const open = openMoment === m.id
                return (
                  <li key={m.id} className="relative pl-xl">
                    <span
                      aria-hidden="true"
                      className="absolute -left-7 top-0 -translate-x-1/2 z-10"
                    >
                      <time className="inline-block rounded-full bg-primary px-2 py-0.5 font-mono text-caption text-white tabular-nums whitespace-nowrap">
                        {m.timestamp}
                      </time>
                    </span>
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setOpenMoment(open ? null : m.id)}
                      className="w-full flex items-start gap-md text-left group"
                    >
                      <span className="flex flex-col gap-xs min-w-0">
                        <span className="font-body text-body font-semibold text-ink group-hover:text-primary transition-colors">
                          {m.headline}
                        </span>
                        {m.note && (
                          <span className="font-body text-caption leading-relaxed text-ink-muted line-clamp-2">
                            {m.note}
                          </span>
                        )}
                      </span>
                      <ChevronDown
                        size={16}
                        className="text-ink-muted shrink-0 ml-auto mt-1 transition-transform"
                        style={{ transform: open ? 'rotate(180deg)' : '' }}
                        aria-hidden="true"
                      />
                    </button>
                    {open && (m.code_diff || m.note) && (
                      <div
                        className={`mt-sm flex flex-col gap-sm rounded-lg border px-md py-sm ${
                          m.code_diff
                            ? 'border-primary/40 bg-primary/5'
                            : 'border-hairline bg-surface-sunken'
                        }`}
                      >
                        {m.code_diff && (
                          <pre className="bg-surface-raised border border-hairline rounded-lg px-md py-sm overflow-x-auto">
                            <code className="font-mono text-caption text-ink">{m.code_diff}</code>
                          </pre>
                        )}
                        {m.note && (
                          <p className="font-body text-caption leading-relaxed text-ink-muted text-pretty">{m.note}</p>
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
          <section aria-labelledby="study-heading" className="flex flex-col gap-md">
            <SectionLabel index="03" title="Recommended study plan" headingId="study-heading" />
            <ol className="flex flex-col gap-sm">
              {debrief.study_plan.map((item, i) => (
                <li
                  key={i}
                  className="rounded-lg border border-hairline bg-canvas px-md py-md flex gap-md"
                >
                  <span className="font-mono text-caption text-ink-muted tabular-nums pt-1">
                    {String(i + 1).padStart(2, '0')}
                  </span>
                  <div className="flex flex-col gap-xs min-w-0">
                    <span className="font-body text-body font-semibold text-ink">{item.title}</span>
                    <span className="font-body text-caption leading-relaxed text-ink-muted text-pretty">
                      {item.detail}
                    </span>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        )}

        {footerActions && (
          <section aria-label="Next actions" className="flex flex-wrap items-center gap-lg">
            {footerActions}
          </section>
        )}
      </div>
    </main>
  )
}
