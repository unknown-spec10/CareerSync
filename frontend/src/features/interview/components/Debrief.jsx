import { useState } from 'react'
import { ChevronDown, Download, RefreshCw } from 'lucide-react'

const RUBRIC_ORDER = ['problem_solving', 'code_quality', 'communication', 'ai_collaboration']
const RUBRIC_LABEL = {
  problem_solving: 'Problem Solving',
  code_quality: 'Code Quality',
  communication: 'Communication',
  ai_collaboration: 'AI Collaboration',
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
    URL.revokeObjectURL(url)
  }

  const rubric = debrief.rubric ?? {}

  return (
    <main className="min-h-screen overflow-y-auto bg-canvas py-section-sm px-lg">
      <div className="max-w-5xl mx-auto flex flex-col gap-section-xs pb-section-sm">
        <header className="flex flex-col md:flex-row md:items-center justify-between gap-lg pb-lg border-b border-hairline">
          <div className="flex flex-col gap-xs max-w-prose">
            <span className="font-body text-caption text-ink-muted uppercase tracking-wider">
              Post-Interview Debrief
            </span>
            <h1 className="font-display text-display-xl text-ink">{title}</h1>
            <p className="font-body text-body text-ink-muted text-pretty">
              {debrief.executive_summary}
            </p>
          </div>
          <div className="flex items-center gap-sm shrink-0 flex-wrap">
            <button
              type="button"
              onClick={download}
              className="inline-flex items-center justify-center gap-xs px-md py-sm rounded bg-surface-raised border border-hairline text-ink font-body text-body hover:bg-surface-overlay transition-colors"
            >
              <Download size={16} aria-hidden="true" />
              <span>Download Report</span>
            </button>
            {footerActions}
            <button
              type="button"
              onClick={onNewMock}
              className="inline-flex items-center justify-center gap-xs px-md py-sm rounded bg-primary text-white font-body text-body hover:opacity-90 transition-opacity"
            >
              <RefreshCw size={16} aria-hidden="true" />
              <span>Start New Mock</span>
            </button>
          </div>
        </header>

        <section className="flex flex-col gap-md">
          <h2 className="font-display text-title-lg text-ink">Rubric Breakdown</h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-lg items-stretch">
            {RUBRIC_ORDER.map((key) => {
              const item = rubric[key]
              if (!item) return null
              const isAI = key === 'ai_collaboration'
              return (
                <article
                  key={key}
                  className={`h-full bg-surface-raised border rounded-lg p-lg flex flex-col justify-between gap-md ${
                    isAI ? 'border-interactive-purple/30' : 'border-hairline'
                  }`}
                >
                  <div className="flex items-center justify-between gap-sm">
                    <h3 className="font-display text-title text-ink">{RUBRIC_LABEL[key]}</h3>
                    <span className={`font-mono text-title tabular-nums ${isAI ? 'text-interactive-purple' : 'text-ink'}`}>
                      {item.score.toFixed(1)} / {item.max}
                    </span>
                  </div>
                  <p className="font-body text-body text-ink-muted text-pretty">{item.summary}</p>
                </article>
              )
            })}
          </div>
        </section>

        {debrief.key_moments && debrief.key_moments.length > 0 && (
          <section className="flex flex-col gap-md">
            <h2 className="font-display text-title-lg text-ink">Key Moments Timeline</h2>
            <div className="flex flex-col gap-sm">
              {debrief.key_moments.map((m) => {
                const open = openMoment === m.id
                return (
                  <div key={m.id} className="bg-surface-raised border border-hairline rounded-lg overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setOpenMoment(open ? null : m.id)}
                      className="w-full p-lg flex items-center justify-between gap-md text-left hover:bg-canvas transition-colors"
                    >
                      <div className="flex items-center gap-md">
                        <span className="font-mono text-caption text-primary tabular-nums shrink-0">{m.timestamp}</span>
                        <span className="font-body text-body text-ink">{m.headline}</span>
                      </div>
                      <ChevronDown
                        size={18}
                        className="text-ink-muted shrink-0 transition-transform"
                        style={{ transform: open ? 'rotate(180deg)' : '' }}
                        aria-hidden="true"
                      />
                    </button>
                    {open && (
                      <div className="px-lg pb-lg border-t border-hairline pt-md flex flex-col gap-sm">
                        {m.code_diff && (
                          <pre className="font-mono text-caption text-ink bg-canvas border border-hairline rounded p-md overflow-x-auto leading-relaxed">
                            {m.code_diff}
                          </pre>
                        )}
                        {m.note && <p className="font-body text-body text-ink-muted">{m.note}</p>}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        )}

        {debrief.study_plan && debrief.study_plan.length > 0 && (
          <section className="bg-surface-raised border border-hairline rounded-lg p-xl flex flex-col gap-md">
            <h2 className="font-display text-title-lg text-ink">Actionable Study Plan</h2>
            <ul className="list-disc list-inside font-body text-body text-ink-muted flex flex-col gap-sm">
              {debrief.study_plan.map((item, i) => (
                <li key={i}>
                  <span className="text-ink font-medium">{item.title}:</span> {item.detail}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </main>
  )
}
