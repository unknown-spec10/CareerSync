import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ClipboardCheck,
  Clock,
  Copy,
  Cpu,
  Download,
  Info,
  RotateCcw,
  Search,
} from 'lucide-react'
import Tabs, { Tab, TabList, TabPanel } from '../../../shared/components/Tabs'
import Heading from '../../../shared/components/Heading'
import LiveRegion from '../../../shared/components/LiveRegion'
import { DEBOUNCE_DELAYS } from '../../../shared/constants/constants'
import Markdown from './Markdown'
import {
  buildDebriefMarkdown,
  computeOverallPercent,
  findClosestTurnIndex,
  getScoredRubric,
  rubricLabelFor,
} from '../utils/debriefExport'
import { LANGS, LANG_LABEL, MODE_LABEL } from '../utils/interviewConfig'
import { parseWhiteboardScene, summarizeWhiteboardElements } from '../utils/whiteboardScene'
import { downloadBlob } from '../../../shared/utils/downloadBlob'
import { useCopyStatus } from '../../../shared/hooks/useCopyStatus'

const REFERENCE_LANG_SHORT = {
  python: 'Python',
  javascript: 'JavaScript',
  cpp: 'C++',
}

// Debrief report, built from the same primitives as every other app page:
// app-page-title + eyebrow header, surface-card sections, app-btn actions
// in a single header row. No page-local typefaces or button shapes — the
// report reads as part of the product, not a standalone artifact.
const DebriefCodeViewer = lazy(() => import('./DebriefCodeViewer'))
const DebriefWhiteboardViewer = lazy(() => import('./DebriefWhiteboardViewer'))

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

export default function Debrief({
  title,
  debrief,
  onNewMock,
  onRetry,
  topActions,
  mode = 'coding',
  role = null,
}) {
  const [activeTab, setActiveTab] = useState('overview')
  const [openMoment, setOpenMoment] = useState(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [highlightedTurn, setHighlightedTurn] = useState(null)
  const turnRefs = useRef({})
  const transcriptHeadingRef = useRef(null)
  const pendingScrollRef = useRef(null)
  const whiteboardSummaryId = useId()
  const comparisonWhiteboardSummaryId = useId()

  const isDiscussion = mode === 'discussion'
  const isBehavioral = mode === 'behavioral'
  const isNonCoding = isDiscussion || isBehavioral
  const referenceSolution =
    !isBehavioral && debrief.reference_solution && typeof debrief.reference_solution === 'object'
      ? debrief.reference_solution
      : null
  const referenceCodeMap = useMemo(
    () =>
      referenceSolution?.code && typeof referenceSolution.code === 'object'
        ? referenceSolution.code
        : {},
    [referenceSolution]
  )
  const availableRefLangs = useMemo(
    () => LANGS.filter((l) => typeof referenceCodeMap[l.value] === 'string' && referenceCodeMap[l.value].trim()),
    [referenceCodeMap]
  )
  const defaultRefLang = useMemo(() => {
    if (availableRefLangs.some((l) => l.value === debrief.language)) {
      return debrief.language
    }
    return availableRefLangs[0]?.value || 'python'
  }, [availableRefLangs, debrief.language])

  const finalCode = typeof debrief.final_code === 'string' ? debrief.final_code : ''
  const hasFinalCode = Boolean(finalCode.trim())
  const whiteboardScene =
    isDiscussion && typeof debrief.whiteboard?.scene_json === 'string'
      ? debrief.whiteboard.scene_json
      : ''
  const persistedWhiteboardSummary =
    isDiscussion && typeof debrief.whiteboard?.summary === 'string'
      ? debrief.whiteboard.summary.trim()
      : ''
  const { hasWhiteboard, whiteboardSummary } = useMemo(() => {
    if (!isDiscussion) return { hasWhiteboard: false, whiteboardSummary: '' }
    const parsed = parseWhiteboardScene(whiteboardScene)
    if (!parsed) return { hasWhiteboard: false, whiteboardSummary: '' }
    const summary = persistedWhiteboardSummary || summarizeWhiteboardElements(parsed.elements)
    return { hasWhiteboard: true, whiteboardSummary: summary }
  }, [isDiscussion, whiteboardScene, persistedWhiteboardSummary])

  const hasCandidateDesign = hasFinalCode || hasWhiteboard
  const [refLang, setRefLang] = useState(defaultRefLang)
  const [compareMode, setCompareMode] = useState(hasCandidateDesign ? 'split' : 'reference')
  const [designArtifact, setDesignArtifact] = useState('diagram')
  const [summaryOpen, setSummaryOpen] = useState(false)

  useEffect(() => {
    setRefLang(defaultRefLang)
  }, [defaultRefLang, debrief.session_id])

  useEffect(() => {
    setCompareMode(hasCandidateDesign ? 'split' : 'reference')
  }, [debrief.session_id, hasCandidateDesign])

  useEffect(() => {
    setDesignArtifact('diagram')
    setSummaryOpen(false)
  }, [debrief.session_id])

  const transcript = useMemo(
    () => (Array.isArray(debrief.transcript) ? debrief.transcript : []),
    [debrief.transcript]
  )
  const copilotLog = useMemo(
    () => (Array.isArray(debrief.copilot_log) ? debrief.copilot_log : []),
    [debrief.copilot_log]
  )

  const keyMomentTurnIndices = useMemo(() => {
    const indices = new Set()
    const moments = Array.isArray(debrief.key_moments) ? debrief.key_moments : []
    for (const m of moments) {
      const idx = findClosestTurnIndex(transcript, m.timestamp)
      if (idx >= 0) indices.add(idx)
    }
    return indices
  }, [debrief.key_moments, transcript])

  const filteredTurns = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return transcript
      .map((turn, index) => ({ turn, index }))
      .filter(({ turn }) => {
        if (!q) return true
        const speaker = turn.role === 'interviewer' ? 'interviewer' : 'you'
        return (
          (turn.text || '').toLowerCase().includes(q) ||
          (turn.ts || '').toLowerCase().includes(q) ||
          speaker.includes(q)
        )
      })
  }, [searchQuery, transcript])

  const trimmedSearch = searchQuery.trim()
  const transcriptCountLabel = trimmedSearch
    ? `${filteredTurns.length} matching`
    : `${transcript.length} ${transcript.length === 1 ? 'turn' : 'turns'}`
  const transcriptLiveMessage = trimmedSearch
    ? filteredTurns.length === 0
      ? `No transcript turns match "${trimmedSearch}".`
      : `${filteredTurns.length} ${filteredTurns.length === 1 ? 'turn' : 'turns'} matching "${trimmedSearch}".`
    : `${transcript.length} ${transcript.length === 1 ? 'turn' : 'turns'} in transcript.`

  useEffect(() => {
    if (activeTab !== 'transcript' || pendingScrollRef.current === null) return
    const targetIdx = pendingScrollRef.current
    pendingScrollRef.current = null
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const el = turnRefs.current[targetIdx]
    if (el) {
      el.scrollIntoView?.({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'center',
      })
      el.focus?.({ preventScroll: true })
      return
    }
    transcriptHeadingRef.current?.focus?.({ preventScroll: true })
  }, [activeTab, highlightedTurn])

  const jumpToTimestamp = (timestamp) => {
    const idx = findClosestTurnIndex(transcript, timestamp)
    if (idx < 0) return
    setSearchQuery('')
    setHighlightedTurn(idx)
    pendingScrollRef.current = idx
    setActiveTab('transcript')
  }

  const download = () => {
    const markdown = buildDebriefMarkdown({ title, debrief, mode, role })
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
    downloadBlob(blob, `careersync-debrief-${debrief.session_id}.md`)
  }

  const finalCodeCopy = useCopyStatus({
    copiedMessage: isNonCoding ? 'Notes copied to clipboard.' : 'Submitted code copied to clipboard.',
    failedMessage: 'Copy failed. Select and copy the text manually.',
  })
  const referenceCopy = useCopyStatus({
    copiedMessage: isDiscussion
      ? 'Model guide copied to clipboard.'
      : 'Reference solution copied to clipboard.',
    failedMessage: 'Copy failed. Select and copy the text manually.',
  })

  const copyFinalCode = async () => {
    if (!finalCode) return
    referenceCopy.reset()
    await finalCodeCopy.copy(finalCode)
  }

  const activeReferenceCode = referenceCodeMap[refLang] || ''
  const copyReference = async () => {
    const textToCopy = isDiscussion
      ? referenceSolution?.guide_markdown || ''
      : activeReferenceCode
    if (!textToCopy) return
    finalCodeCopy.reset()
    await referenceCopy.copy(textToCopy)
  }

  const copyLiveMessage = finalCodeCopy.liveMessage || referenceCopy.liveMessage

  const scored = getScoredRubric(debrief.rubric ?? {}, mode)
  const overallPercent = computeOverallPercent(scored)
  const weakestKey = scored.reduce(
    (weakest, entry) => (
      !weakest || entry.item.score / entry.item.max < weakest.item.score / weakest.item.max
        ? entry
        : weakest
    ),
    null,
  )?.key

  const tabs = [
    { id: 'overview', label: 'Overview' },
    { id: 'transcript', label: 'Transcript' },
    { id: 'code', label: isBehavioral ? 'Story notes' : isDiscussion ? 'Design notes' : 'Submitted code' },
    ...(referenceSolution
      ? [{ id: 'reference', label: isDiscussion ? 'Model architecture' : 'Reference solution' }]
      : []),
    ...(!isNonCoding || copilotLog.length > 0
      ? [{ id: 'copilot', label: 'AI Assistant' }]
      : []),
  ]

  const isWideSplit =
    activeTab === 'reference' && compareMode === 'split' && (!isDiscussion || hasCandidateDesign)
  const showArtifactSwitcher = hasWhiteboard && hasFinalCode
  const activeDesignArtifact =
    hasWhiteboard && (!hasFinalCode || designArtifact === 'diagram') ? 'diagram' : 'notes'

  return (
    <div className="min-h-screen bg-canvas text-ink font-body py-12 px-4">
      <div className={`${isWideSplit ? 'max-w-6xl' : 'max-w-4xl'} mx-auto transition-[max-width]`}>
        <header className="mb-8">
          <div className="flex flex-wrap items-start justify-between gap-6">
            <div className="min-w-0 flex-1">
              <p className="eyebrow mb-2">Interview debrief</p>
              <h1 className="app-page-title flex items-center gap-3">
                <ClipboardCheck
                  className="shrink-0 text-primary-600 dark:text-primary-400"
                  size={32}
                  aria-hidden="true"
                />
                <span>{title}</span>
              </h1>
              <p className="app-page-subtitle">{debrief.executive_summary}</p>
              <p className="mt-2 text-caption text-ink-muted">
                {role?.title ? `${role.title}${role.company ? ` · ${role.company}` : ''} — ` : ''}
                {MODE_LABEL[mode] ?? MODE_LABEL.coding}
              </p>
            </div>
            {overallPercent !== null && (
              <div className="shrink-0 rounded-card border border-hairline bg-surface-raised px-5 py-3.5 text-right">
                <span className="block font-display text-title-lg text-primary-600 dark:text-primary-400 tabular-nums">
                  {overallPercent}%
                </span>
                <span className="text-caption text-ink-muted">Overall score</span>
              </div>
            )}
          </div>
          <div className="mt-6 flex flex-wrap gap-3">
            <button type="button" onClick={download} className="app-btn-secondary app-btn-sm">
              <Download size={16} aria-hidden="true" />
              <span>Download report</span>
            </button>
            {onRetry && (
              <button type="button" onClick={onRetry} className="app-btn-secondary app-btn-sm">
                <RotateCcw size={16} aria-hidden="true" />
                <span>Retry this problem</span>
              </button>
            )}
            {topActions}
            <button type="button" onClick={onNewMock} className="app-btn-secondary app-btn-sm">
              <span>Start new mock</span>
            </button>
          </div>
        </header>

        <Tabs value={activeTab} onChange={setActiveTab} idPrefix="debrief">
          <div className="mb-6 border-b border-hairline">
            <TabList aria-label="Debrief sections" className="flex items-center gap-8">
              {tabs.map((tab) => {
                const selected = activeTab === tab.id
                return (
                  <Tab
                    key={tab.id}
                    value={tab.id}
                    className={`-mb-px border-b-2 pb-3 text-caption font-semibold transition-colors ${
                      selected
                        ? 'border-primary-600 text-primary-600 dark:border-primary-400 dark:text-primary-400'
                        : 'border-transparent text-ink-muted hover:text-ink'
                    }`}
                  >
                    {tab.label}
                  </Tab>
                )
              })}
            </TabList>
          </div>

          <TabPanel value="overview">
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
                              {rubricLabelFor(key)}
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
                            label={`${rubricLabelFor(key)} score ${item.score} out of ${item.max}`}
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
                        <div className="flex items-start gap-3">
                          {transcript.length > 0 ? (
                            <button
                              type="button"
                              onClick={() => jumpToTimestamp(m.timestamp)}
                              aria-label={`Jump to transcript at ${m.timestamp}`}
                              title={`Jump to transcript at ${m.timestamp}`}
                              className="mt-0.5 shrink-0 rounded px-1.5 py-0.5 font-mono text-caption text-primary-600 dark:text-primary-400 tabular-nums hover:bg-primary-500/10 hover:underline transition-colors"
                            >
                              <time>{m.timestamp}</time>
                            </button>
                          ) : (
                            <time className="mt-0.5 shrink-0 font-mono text-caption text-primary-600 dark:text-primary-400 tabular-nums">
                              {m.timestamp}
                            </time>
                          )}
                          <button
                            type="button"
                            aria-expanded={open}
                            onClick={() => setOpenMoment(open ? null : m.id)}
                            className="flex flex-1 items-start gap-3 text-left group min-w-0"
                          >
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
                        </div>
                        {open && (m.code_diff || m.note) && (
                          <div className="mt-4 flex flex-col gap-3">
                            {m.code_diff && (
                              <pre className="overflow-x-auto rounded-card border border-hairline bg-surface-raised px-4 py-3">
                                <code className="font-mono text-caption text-ink">{m.code_diff}</code>
                              </pre>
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
          </TabPanel>

          <TabPanel
            value="transcript"
            className="surface-card p-6 md:p-8 mb-8"
          >
            <div className="mb-6 flex flex-col gap-4 border-b border-hairline pb-5 sm:flex-row sm:items-center sm:justify-between">
              <h2
                ref={transcriptHeadingRef}
                tabIndex={-1}
                className="app-section-title rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
              >
                Session transcript
              </h2>
              <div className="flex flex-wrap items-center gap-3">
                <div className="relative">
                  <Search
                    size={16}
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-muted"
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    placeholder="Filter transcript..."
                    aria-label="Filter transcript"
                    className="app-input-sm w-56 pl-9"
                  />
                </div>
                <span className="text-caption text-ink-muted tabular-nums">
                  {transcriptCountLabel}
                </span>
                <LiveRegion message={transcriptLiveMessage} debounceMs={DEBOUNCE_DELAYS.INPUT} />
              </div>
            </div>

            {transcript.length === 0 ? (
              <p className="text-body text-ink-muted">No transcript was recorded for this session.</p>
            ) : filteredTurns.length === 0 ? (
              <p className="text-body text-ink-muted">No transcript turns match your search.</p>
            ) : (
              <div className="flex flex-col gap-4">
                {filteredTurns.map(({ turn, index }) => {
                  const isInterviewer = turn.role === 'interviewer'
                  const isHighlighted = highlightedTurn === index
                  const isKeyMoment = isHighlighted || keyMomentTurnIndices.has(index)
                  return (
                    <div
                      key={`${turn.ts || '00:00'}-${index}`}
                      data-highlighted={isHighlighted ? 'true' : undefined}
                      className={`flex ${isInterviewer ? 'justify-start' : 'justify-end'}`}
                    >
                      <div
                        ref={(node) => {
                          if (node) {
                            turnRefs.current[index] = node
                          } else {
                            delete turnRefs.current[index]
                          }
                        }}
                        tabIndex={-1}
                        className={`w-full max-w-2xl rounded-card border border-hairline bg-surface-sunken p-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas ${
                          isKeyMoment
                            ? 'border-l-4 border-l-primary-600 dark:border-l-primary-400'
                            : ''
                        }`}
                      >
                        <div className="mb-2 flex items-center justify-between gap-4">
                          <div className="flex items-center gap-2">
                            <span className="text-caption font-semibold text-ink">
                              {isInterviewer ? 'Interviewer' : 'You'}
                            </span>
                            {isKeyMoment && (
                              <span className="rounded-pill bg-primary-500/10 px-2 py-0.5 text-caption font-medium text-primary-600 dark:text-primary-400">
                                Key moment
                              </span>
                            )}
                          </div>
                          <time
                            className={`font-mono text-caption tabular-nums ${
                              isKeyMoment
                                ? 'text-primary-600 dark:text-primary-400'
                                : 'text-ink-muted'
                            }`}
                          >
                            {turn.ts || '00:00'}
                          </time>
                        </div>
                        <div className="text-body text-ink">
                          <Markdown text={turn.text || ''} />
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </TabPanel>

          <TabPanel
            value="code"
            className="surface-card p-6 md:p-8 mb-8"
          >
            <div className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-hairline pb-5">
              <div className="flex flex-wrap items-center gap-3">
                <h2 className="app-section-title">
                  {isBehavioral ? 'Story notes' : isDiscussion ? 'Design notes' : 'Submitted code'}
                </h2>
                {!isNonCoding && debrief.language && (
                  <span className="rounded-pill border border-hairline bg-surface-sunken px-2.5 py-0.5 font-mono text-caption text-ink-muted">
                    {LANG_LABEL[debrief.language] || debrief.language}
                  </span>
                )}
              </div>
              {finalCode.trim() && (
                <button
                  type="button"
                  onClick={() => void copyFinalCode()}
                  className="app-btn-secondary app-btn-sm"
                >
                  {finalCodeCopy.copied ? (
                    <Check size={15} aria-hidden="true" />
                  ) : (
                    <Copy size={15} aria-hidden="true" />
                  )}
                  <span>
                    {finalCodeCopy.failed
                      ? 'Copy failed'
                      : finalCodeCopy.copied
                        ? 'Copied'
                        : isNonCoding
                          ? 'Copy notes'
                          : 'Copy code'}
                  </span>
                </button>
              )}
            </div>

            {isNonCoding ? (
              <div className="flex flex-col gap-6">
                {hasWhiteboard && (
                  <div className="flex flex-col gap-3">
                    <h3 className="text-overline uppercase tracking-[0.12em] text-ink-subtle">
                      Architecture diagram
                    </h3>
                    <Suspense
                      fallback={
                        <div className="flex h-[440px] items-center justify-center rounded-card border border-hairline bg-surface-sunken font-mono text-caption text-ink-muted">
                          Loading architecture diagram…
                        </div>
                      }
                    >
                      <DebriefWhiteboardViewer
                        sceneJson={whiteboardScene}
                        describedById={whiteboardSummary ? whiteboardSummaryId : undefined}
                      />
                    </Suspense>
                    {whiteboardSummary && (
                      <div className="rounded-card border border-hairline bg-surface-sunken p-4">
                        <p className="mb-1.5 text-overline uppercase tracking-[0.12em] text-ink-subtle">
                          Diagram text summary
                        </p>
                        <p
                          id={whiteboardSummaryId}
                          className="whitespace-pre-wrap break-words text-caption leading-relaxed text-ink"
                        >
                          {whiteboardSummary}
                        </p>
                      </div>
                    )}
                  </div>
                )}
                {finalCode.trim() ? (
                  <div className="flex flex-col gap-3">
                    {hasWhiteboard && (
                      <h3 className="text-overline uppercase tracking-[0.12em] text-ink-subtle">
                        Scratchpad notes
                      </h3>
                    )}
                    <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-card border border-hairline bg-surface-sunken p-4 font-mono text-body leading-relaxed text-ink">
                      {finalCode}
                    </pre>
                  </div>
                ) : (
                  <p className="text-body text-ink-muted">
                    {isBehavioral
                      ? 'No story notes were saved for this session.'
                      : 'No design notes were saved for this session.'}
                  </p>
                )}
              </div>
            ) : !finalCode.trim() ? (
              <p className="text-body text-ink-muted">
                No submitted code was saved for this session.
              </p>
            ) : (
              <Suspense
                fallback={
                  <div className="flex h-[440px] items-center justify-center rounded-card border border-hairline bg-surface-sunken font-mono text-caption text-ink-muted">
                    Loading code viewer…
                  </div>
                }
              >
                <DebriefCodeViewer
                  language={debrief.language || 'python'}
                  code={finalCode}
                  ariaLabel={`Submitted code (${
                    REFERENCE_LANG_SHORT[debrief.language] ||
                    LANG_LABEL[debrief.language] ||
                    debrief.language ||
                    'Python'
                  }), read-only`}
                />
              </Suspense>
            )}
          </TabPanel>

          {referenceSolution && (
            <TabPanel value="reference" className="surface-card p-6 md:p-8 mb-8 space-y-5">
            <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
              <h2 className="app-section-title">
                {isDiscussion ? 'Model architecture' : 'Reference solution'}
              </h2>
              <div className="flex flex-wrap items-center gap-3">
                {!isDiscussion && availableRefLangs.length > 0 && (
                  <div
                    role="group"
                    aria-label="Reference language"
                    className="inline-flex items-center rounded-card border border-hairline bg-surface-sunken p-1"
                  >
                    {availableRefLangs.map((lang) => {
                      const active = refLang === lang.value
                      return (
                        <button
                          key={lang.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setRefLang(lang.value)}
                          className={`rounded px-3 py-1 text-caption font-medium transition-colors ${
                            active
                              ? 'bg-primary-600 text-white dark:bg-primary-500'
                              : 'text-ink-muted hover:text-ink'
                          }`}
                        >
                          {REFERENCE_LANG_SHORT[lang.value] || lang.label}
                        </button>
                      )
                    })}
                  </div>
                )}

                {(!isDiscussion || hasCandidateDesign) && (
                  <div
                    role="group"
                    aria-label="Comparison view"
                    className="inline-flex items-center rounded-card border border-hairline bg-surface-sunken p-1"
                  >
                    <button
                      type="button"
                      aria-pressed={compareMode === 'split'}
                      onClick={() => setCompareMode('split')}
                      className={`rounded px-3 py-1 text-caption font-medium transition-colors ${
                        compareMode === 'split'
                          ? 'bg-surface-raised text-ink shadow-sm'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      Side-by-side
                    </button>
                    <button
                      type="button"
                      aria-pressed={compareMode === 'reference'}
                      onClick={() => setCompareMode('reference')}
                      className={`rounded px-3 py-1 text-caption font-medium transition-colors ${
                        compareMode === 'reference'
                          ? 'bg-surface-raised text-ink shadow-sm'
                          : 'text-ink-muted hover:text-ink'
                      }`}
                    >
                      {isDiscussion ? 'Guide only' : 'Reference only'}
                    </button>
                  </div>
                )}

                {((isDiscussion && referenceSolution.guide_markdown) || activeReferenceCode) && (
                  <button
                    type="button"
                    onClick={() => void copyReference()}
                    className="app-btn-secondary app-btn-sm"
                  >
                    {referenceCopy.copied ? (
                      <Check size={15} aria-hidden="true" />
                    ) : (
                      <Copy size={15} aria-hidden="true" />
                    )}
                    <span>
                      {referenceCopy.failed
                        ? 'Copy failed'
                        : referenceCopy.copied
                          ? 'Copied'
                          : isDiscussion
                            ? 'Copy guide'
                            : 'Copy reference'}
                    </span>
                  </button>
                )}
              </div>
            </div>

            {(referenceSolution.time_complexity ||
              referenceSolution.space_complexity ||
              referenceSolution.summary) && (
              <div className="rounded-card border border-hairline bg-surface-sunken px-4 py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                {!isDiscussion &&
                  (referenceSolution.time_complexity || referenceSolution.space_complexity) && (
                    <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                      {referenceSolution.time_complexity && (
                        <span className="inline-flex items-center gap-1.5 rounded-pill border border-hairline bg-surface-raised px-3 py-1 text-caption font-medium text-primary-600 dark:text-primary-400 tabular-nums">
                          <Clock size={14} aria-hidden="true" />
                          <span>Time: {referenceSolution.time_complexity}</span>
                        </span>
                      )}
                      {referenceSolution.space_complexity && (
                        <span className="inline-flex items-center gap-1.5 rounded-pill border border-hairline bg-surface-raised px-3 py-1 text-caption font-medium text-primary-600 dark:text-primary-400 tabular-nums">
                          <Cpu size={14} aria-hidden="true" />
                          <span>Space: {referenceSolution.space_complexity}</span>
                        </span>
                      )}
                    </div>
                  )}
                {referenceSolution.summary && (
                  <div className="text-caption text-ink-muted text-pretty">
                    <Markdown text={referenceSolution.summary} />
                  </div>
                )}
              </div>
            )}

            {isDiscussion ? (
              <div
                className={`grid items-start gap-6 ${
                  compareMode === 'split' && hasCandidateDesign
                    ? 'grid-cols-1 lg:grid-cols-2'
                    : 'grid-cols-1'
                }`}
              >
                {compareMode === 'split' && hasCandidateDesign && (
                  <div className="lg:sticky lg:top-6 flex flex-col gap-3 rounded-card border border-hairline bg-surface-sunken p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-overline uppercase tracking-[0.12em] text-ink-subtle">
                        {hasWhiteboard ? 'Your design' : 'Your scratchpad notes'}
                      </h3>
                      {showArtifactSwitcher && (
                        <div
                          role="group"
                          aria-label="Design artifact"
                          className="inline-flex items-center rounded-card border border-hairline bg-canvas p-1"
                        >
                          <button
                            type="button"
                            aria-pressed={activeDesignArtifact === 'diagram'}
                            onClick={() => setDesignArtifact('diagram')}
                            className={`rounded px-3 py-1 text-caption font-medium transition-colors ${
                              activeDesignArtifact === 'diagram'
                                ? 'bg-surface-raised text-ink shadow-sm'
                                : 'text-ink-muted hover:text-ink'
                            }`}
                          >
                            Diagram
                          </button>
                          <button
                            type="button"
                            aria-pressed={activeDesignArtifact === 'notes'}
                            onClick={() => setDesignArtifact('notes')}
                            className={`rounded px-3 py-1 text-caption font-medium transition-colors ${
                              activeDesignArtifact === 'notes'
                                ? 'bg-surface-raised text-ink shadow-sm'
                                : 'text-ink-muted hover:text-ink'
                            }`}
                          >
                            Notes
                          </button>
                        </div>
                      )}
                    </div>

                    {activeDesignArtifact === 'diagram' ? (
                      <>
                        <Suspense
                          fallback={
                            <div className="flex h-[380px] items-center justify-center rounded-card border border-hairline bg-canvas font-mono text-caption text-ink-muted">
                              Loading architecture diagram…
                            </div>
                          }
                        >
                          <DebriefWhiteboardViewer
                            sceneJson={whiteboardScene}
                            describedById={
                              whiteboardSummary ? comparisonWhiteboardSummaryId : undefined
                            }
                            className="relative h-[380px] w-full overflow-hidden rounded-card border border-hairline bg-canvas"
                          />
                        </Suspense>
                        {whiteboardSummary && (
                          <div className="border-t border-hairline pt-2.5">
                            <button
                              type="button"
                              aria-expanded={summaryOpen}
                              aria-controls={comparisonWhiteboardSummaryId}
                              onClick={() => setSummaryOpen((prev) => !prev)}
                              className="flex w-full items-center justify-between gap-2 py-1 text-left text-caption font-medium text-ink transition-colors hover:text-primary-600 dark:hover:text-primary-400"
                            >
                              <span>Diagram text summary</span>
                              <ChevronDown
                                size={16}
                                aria-hidden="true"
                                className={`shrink-0 text-ink-muted transition-transform ${
                                  summaryOpen ? 'rotate-180' : ''
                                }`}
                              />
                            </button>
                            <div className={summaryOpen ? 'pt-2' : 'hidden'}>
                              <p
                                id={comparisonWhiteboardSummaryId}
                                className="whitespace-pre-wrap break-words text-caption leading-relaxed text-ink-muted"
                              >
                                {whiteboardSummary}
                              </p>
                            </div>
                          </div>
                        )}
                      </>
                    ) : (
                      <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-caption leading-relaxed text-ink">
                        {finalCode}
                      </pre>
                    )}
                  </div>
                )}
                <div className="rounded-card border border-hairline bg-surface-raised p-5 text-body text-ink">
                  <Markdown text={referenceSolution.guide_markdown || ''} headingOffset={1} />
                </div>
              </div>
            ) : (
              <>
                <div
                  className={`grid gap-5 ${
                    compareMode === 'split' ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'
                  }`}
                >
                  {compareMode === 'split' && (
                    <div className="flex flex-col overflow-hidden rounded-card border border-hairline bg-surface-sunken">
                      <div className="flex items-center justify-between gap-2 border-b border-hairline bg-surface-raised px-4 py-2.5">
                        <Heading level={3} className="text-caption font-semibold text-ink">
                          Your submission (
                          {REFERENCE_LANG_SHORT[debrief.language] ||
                            LANG_LABEL[debrief.language] ||
                            debrief.language ||
                            'Python'}
                          )
                        </Heading>
                      </div>
                      {finalCode.trim() ? (
                        <Suspense
                          fallback={
                            <div className="flex h-[420px] items-center justify-center font-mono text-caption text-ink-muted">
                              Loading code viewer…
                            </div>
                          }
                        >
                          <DebriefCodeViewer
                            language={debrief.language || 'python'}
                            code={finalCode}
                            ariaLabel={`Your submission (${
                              REFERENCE_LANG_SHORT[debrief.language] ||
                              LANG_LABEL[debrief.language] ||
                              debrief.language ||
                              'Python'
                            }), read-only`}
                            className="h-[420px] w-full overflow-hidden bg-canvas"
                          />
                        </Suspense>
                      ) : (
                        <div className="flex h-[420px] items-center justify-center p-6 text-center text-caption text-ink-muted">
                          No submitted code was saved for this session.
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex flex-col overflow-hidden rounded-card border border-hairline bg-surface-sunken">
                    <div className="flex items-center justify-between gap-2 border-b border-hairline bg-surface-raised px-4 py-2.5">
                      <Heading level={3} className="text-caption font-semibold text-ink">
                        Optimal reference ({REFERENCE_LANG_SHORT[refLang] || refLang})
                      </Heading>
                      {referenceSolution.time_complexity && (
                        <span className="font-mono text-caption text-primary-600 dark:text-primary-400">
                          {referenceSolution.time_complexity}
                        </span>
                      )}
                    </div>
                    <Suspense
                      fallback={
                        <div className="flex h-[420px] items-center justify-center font-mono text-caption text-ink-muted">
                          Loading code viewer…
                        </div>
                      }
                    >
                      <DebriefCodeViewer
                        language={refLang}
                        code={activeReferenceCode}
                        ariaLabel={`Optimal reference (${REFERENCE_LANG_SHORT[refLang] || LANG_LABEL[refLang] || refLang}), read-only`}
                        className="h-[420px] w-full overflow-hidden bg-canvas"
                      />
                    </Suspense>
                  </div>
                </div>

                {referenceSolution.edge_cases && (
                  <div className="flex items-start gap-2.5 border-t border-hairline pt-4 text-caption text-ink-muted">
                    <Info
                      size={16}
                      className="mt-0.5 shrink-0 text-primary-600 dark:text-primary-400"
                      aria-hidden="true"
                    />
                    <p className="text-pretty">
                      <strong className="font-semibold text-ink">Key edge cases: </strong>
                      {referenceSolution.edge_cases}
                    </p>
                  </div>
                )}

                {referenceSolution.guide_markdown && (
                  <div className="border-t border-hairline pt-5 text-body text-ink">
                    <Markdown text={referenceSolution.guide_markdown} headingOffset={1} />
                  </div>
                )}
              </>
            )}
            </TabPanel>
          )}

          <TabPanel
            value="copilot"
            className="surface-card p-6 md:p-8 mb-8"
          >
            <div className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-hairline pb-5">
              <h2 className="app-section-title">AI Assistant history</h2>
              <span className="text-caption text-ink-muted tabular-nums">
                {copilotLog.length} {copilotLog.length === 1 ? 'exchange' : 'exchanges'}
              </span>
            </div>

            {copilotLog.length === 0 ? (
              <p className="text-body text-ink-muted">
                No AI Assistant prompts were sent during this session.
              </p>
            ) : (
              <ol className="flex flex-col gap-4">
                {copilotLog.map((entry, index) => (
                  <li
                    key={`${entry.ts || '00:00'}-${index}`}
                    className="rounded-card border border-hairline bg-surface-sunken p-4 md:p-5 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-caption font-semibold text-ink">Prompt #{index + 1}</span>
                        {entry.snippet_copied && (
                          <span className="rounded-pill border border-warning/30 bg-warning/10 px-2.5 py-0.5 text-caption font-medium text-warning-ink">
                            Copied snippet
                          </span>
                        )}
                      </div>
                      <time className="font-mono text-caption tabular-nums text-ink-muted">
                        {entry.ts || '00:00'}
                      </time>
                    </div>

                    <div className="rounded-card border border-hairline bg-surface-raised p-3.5">
                      <p className="mb-1 text-overline uppercase text-ink-subtle">You</p>
                      <p className="text-body text-ink text-pretty">{entry.prompt}</p>
                    </div>

                    <div className="rounded-card border border-interactive-purple/30 bg-surface-raised p-3.5">
                      <p className="mb-1 text-overline uppercase text-interactive-purple">AI Assistant</p>
                      {entry.response ? (
                        <div className="text-body text-ink">
                          <Markdown text={entry.response} />
                        </div>
                      ) : (
                        <p className="text-caption italic text-ink-subtle">
                          Reply text was not recorded for this prompt.
                        </p>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </TabPanel>
        </Tabs>
        <LiveRegion message={copyLiveMessage} />
      </div>
    </div>
  )
}

