import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code,
  FileText,
  Mic,
  MicOff,
  PenLine,
  Play,
  User,
  Bot,
  Volume2,
  VolumeX,
} from 'lucide-react'
import Tabs, { Tab, TabList, TabPanel } from '../../../shared/components/Tabs'
import ScrollableRegion from '../../../shared/components/ScrollableRegion'
import ErrorNotice from '../../../shared/components/ErrorNotice'
import { getApiError } from '../../../shared/utils/apiError'
import CopilotPanel from './CopilotPanel'
import InterviewerPanel from './InterviewerPanel'
import ScratchpadPane from './ScratchpadPane'
import Statement from './Statement'

// Monaco is ~4.5 MB. The workspace page chunk is already lazy, but a static
// import here would drag the editor into it for every session, including the
// discussion mode that never shows an editor — so it gets its own chunk,
// requested only when a coding session actually renders it.
const EditorPane = lazy(() => import('./EditorPane'))

const PHASE_LABEL = {
  INTRO: 'Intro',
  CALIBRATION: 'Calibration',
  CORE_TASK: 'Coding',
  STRESS_TEST: 'Follow-up',
  WRAP_UP: 'Wrap-up',
}

const DISCUSSION_PHASE_LABEL = {
  ...PHASE_LABEL,
  CORE_TASK: 'Design',
}

const LANGS = [
  { value: 'python', label: 'Python 3' },
  { value: 'javascript', label: 'JavaScript' },
  { value: 'cpp', label: 'C++' },
]

function mmss(sec) {
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`
}

const noopSubscribe = () => () => {}

const InterviewClock = memo(function InterviewClock({
  subscribeClock,
  getRemainingSec,
  fallbackRemainingSec,
}) {
  const subscribe = subscribeClock || noopSubscribe
  const getSnapshot = useCallback(
    () =>
      subscribeClock && getRemainingSec
        ? getRemainingSec()
        : fallbackRemainingSec,
    [subscribeClock, getRemainingSec, fallbackRemainingSec],
  )
  const remainingSec = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const warn = remainingSec <= 300
  return (
    <div className="flex items-center gap-xs">
      <span
        className={`font-mono text-title tabular-nums transition-colors ${warn ? 'text-warning' : 'text-ink'}`}
      >
        {mmss(remainingSec)}
      </span>
    </div>
  )
})

function PaneDivider({ label, value, min, max, onValue, className = '' }) {
  const ref = useRef(null)
  const onPointerDown = (clientX) => {
    const rect = ref.current?.parentElement?.getBoundingClientRect()
    if (!rect) return
    const pct = ((clientX - rect.left) / rect.width) * 100
    onValue(Math.min(max, Math.max(min, pct)))
  }
  return (
    <div
      ref={ref}
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
      tabIndex={0}
      className={`pane-divider ${className}`}
      onPointerDown={(e) => {
        const move = (ev) => onPointerDown(ev.clientX)
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        e.preventDefault()
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 10 : 2
        if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
          e.preventDefault()
          onValue(Math.max(min, value - step))
        } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
          e.preventDefault()
          onValue(Math.min(max, value + step))
        } else if (e.key === 'Home') {
          e.preventDefault()
          onValue(min)
        } else if (e.key === 'End') {
          e.preventDefault()
          onValue(max)
        }
      }}
    >
      <span aria-hidden="true" className="pane-divider-grip" />
    </div>
  )
}

const DEFAULT_SPLIT_PCT = 38
const DEFAULT_MAIN_PCT = 65

function PaneResizeControls({
  label,
  value,
  min,
  max,
  defaultValue,
  step = 10,
  decreaseLabel,
  resetLabel,
  increaseLabel,
  onValue,
  className = 'inline-flex',
}) {
  const rounded = Math.round(value)
  const atMin = value <= min
  const atMax = value >= max
  const atDefault = rounded === defaultValue
  const ratioText = `${rounded}/${100 - rounded}`
  const defaultRatioText = `${defaultValue}/${100 - defaultValue}`

  return (
    <div
      role="group"
      aria-label={label}
      className={`${className} items-center rounded border border-hairline bg-surface-raised shrink-0`}
    >
      <button
        type="button"
        aria-label={decreaseLabel}
        title={decreaseLabel}
        disabled={atMin}
        onClick={() => onValue(Math.max(min, value - step))}
        className="min-w-7 min-h-7 w-7 h-7 inline-flex items-center justify-center rounded-l border-r border-hairline text-ink-muted hover:text-ink hover:bg-surface-overlay transition-colors focus-visible:relative focus-visible:z-10 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-ink-muted"
      >
        <ChevronLeft size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label={resetLabel}
        title={`${resetLabel} (${defaultRatioText})`}
        disabled={atDefault}
        onClick={() => onValue(defaultValue)}
        className="min-w-7 min-h-7 h-7 px-1.5 inline-flex items-center justify-center border-r border-hairline font-mono text-caption tabular-nums text-ink hover:bg-surface-overlay transition-colors focus-visible:relative focus-visible:z-10 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent"
      >
        {ratioText}
      </button>
      <button
        type="button"
        aria-label={increaseLabel}
        title={increaseLabel}
        disabled={atMax}
        onClick={() => onValue(Math.min(max, value + step))}
        className="min-w-7 min-h-7 w-7 h-7 inline-flex items-center justify-center rounded-r text-ink-muted hover:text-ink hover:bg-surface-overlay transition-colors focus-visible:relative focus-visible:z-10 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-ink-muted"
      >
        <ChevronRight size={14} aria-hidden="true" />
      </button>
    </div>
  )
}

export default function Interview({ iv, onEnded }) {
  const [leftTab, setLeftTab] = useState('editor')
  const [split, setSplit] = useState(false)
  const [splitPct, setSplitPct] = useState(DEFAULT_SPLIT_PCT)
  const [mainPct, setMainPct] = useState(DEFAULT_MAIN_PCT)
  const [sidebarTab, setSidebarTab] = useState('interviewer')
  const [drawerTab, setDrawerTab] = useState('cases')
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [showEndModal, setShowEndModal] = useState(false)
  const [ending, setEnding] = useState(false)
  const [endError, setEndError] = useState('')
  const endDialogRef = useRef(null)

  useEffect(() => {
    if (showEndModal) endDialogRef.current?.showModal()
  }, [showEndModal])

  useEffect(() => {
    const el = endDialogRef.current
    if (!el) return
    const onClose = () => {
      setShowEndModal(false)
      setEndError('')
    }
    el.addEventListener('close', onClose)
    return () => el.removeEventListener('close', onClose)
  }, [])

  const onConfirmEnd = async () => {
    if (ending) return
    setEnding(true)
    setEndError('')
    try {
      await iv.endInterview()
      endDialogRef.current?.close()
      onEnded?.()
    } catch (err) {
      setEndError(
        getApiError(
          err,
          'Could not end the interview. Check your connection and try again.',
        ),
      )
    } finally {
      setEnding(false)
    }
  }

  if (!iv.session) {
    return (
      <div className="h-full flex items-center justify-center font-body text-body text-ink-muted bg-canvas">
        No active session — join from the lobby.
      </div>
    )
  }

  const discussion = iv.mode === 'discussion'
  const phaseLabel = (discussion ? DISCUSSION_PHASE_LABEL : PHASE_LABEL)[
    iv.phase
  ]
  const roleTitle = iv.session.role?.title || ''
  const showProblem = leftTab === 'problem' || split
  const showEditor = leftTab === 'editor' || split
  const cases = iv.runResult?.cases ?? []
  const voiceStatus = iv.voiceStatus || (iv.listening ? 'recording' : 'idle')
  const voiceBusy = voiceStatus === 'starting' || voiceStatus === 'transcribing'
  const micToggleLabel =
    voiceStatus === 'starting'
      ? 'Requesting mic…'
      : voiceStatus === 'transcribing'
        ? 'Transcribing…'
        : 'Toggle microphone'

  return (
    // h-full, not h-screen: this renders inside DashboardLayout's padded,
    // scrollable <main> below its header — h-screen overflows and clips
    // the workspace header (found by real run).
    <div className="h-full overflow-hidden flex flex-col bg-canvas">
      {/* Central polite live region (content changes, never inserted). */}
      <div aria-live="polite" className="sr-only">
        {iv.announcement}
      </div>

      <header className="h-12 shrink-0 bg-surface-raised border-b border-hairline px-lg flex items-center justify-between gap-md">
        <div className="flex items-center gap-md min-w-0">
          <span className="font-display text-title text-ink truncate">
            {iv.session.problem.title}
          </span>
          <span className="inline-flex shrink-0 items-center rounded-pill border border-hairline bg-canvas px-sm py-0.5 font-body text-caption text-ink-muted">
            {discussion ? 'System design' : 'Coding'}
            {roleTitle ? ` · ${roleTitle}` : ''}
          </span>
          <span
            role="status"
            className="inline-flex items-center px-sm py-0.5 rounded-full bg-canvas border border-hairline text-ink-muted font-body text-caption shrink-0"
          >
            Phase: {phaseLabel}
          </span>
        </div>
        <InterviewClock
          subscribeClock={iv.subscribeClock}
          getRemainingSec={iv.getRemainingSec}
          fallbackRemainingSec={iv.remainingSec}
        />
        <div className="flex items-center gap-sm shrink-0">
          <button
            type="button"
            aria-label={micToggleLabel}
            title={micToggleLabel}
            aria-pressed={!voiceBusy && iv.micOn}
            aria-busy={voiceBusy}
            disabled={voiceBusy}
            onClick={iv.toggleMic}
            className="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-raised border border-hairline text-ink hover:bg-surface-overlay transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-surface-raised"
          >
            {!voiceBusy && iv.micOn ? (
              <Mic size={18} aria-hidden="true" />
            ) : (
              <MicOff size={18} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            aria-label="Toggle speaker"
            aria-pressed={iv.speakerOn}
            onClick={iv.toggleSpeaker}
            className="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-raised border border-hairline text-ink hover:bg-surface-overlay transition-colors"
          >
            {iv.speakerOn ? (
              <Volume2 size={18} aria-hidden="true" />
            ) : (
              <VolumeX size={18} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            onClick={() => setShowEndModal(true)}
            className="inline-flex items-center justify-center gap-xs px-md py-xs rounded bg-error/10 border border-error/25 text-error-ink font-body text-body hover:bg-error/20 transition-colors"
          >
            <span>End Interview</span>
          </button>
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-hidden flex">
        <section
          className="flex flex-col border-r border-hairline min-h-0 overflow-hidden bg-canvas"
          style={{ flexBasis: `${mainPct}%` }}
        >
          <Tabs
            value={split ? null : leftTab}
            focusableValue={leftTab}
            idPrefix="interview-workspace"
            onChange={(tab) => {
              setLeftTab(tab)
              setSplit(false)
              iv.activity()
            }}
          >
            <div className="h-10 shrink-0 bg-surface-raised border-b border-hairline px-sm flex items-center justify-between gap-sm">
              <TabList
                aria-label="Coding workspace tabs"
                className="flex items-center h-full gap-xs min-w-0"
              >
                {['problem', 'editor'].map((tab) => (
                  <Tab
                    key={tab}
                    value={tab}
                    selected={leftTab === tab && !split}
                    className={`h-full min-w-0 px-sm border-b-2 flex items-center gap-xs font-body text-body whitespace-nowrap transition-colors ${
                      leftTab === tab && !split
                        ? 'border-primary text-ink'
                        : 'border-transparent text-ink-muted hover:text-ink'
                    }`}
                  >
                    {tab === 'problem' ? (
                      <FileText
                        size={16}
                        className="shrink-0"
                        aria-hidden="true"
                      />
                    ) : discussion ? (
                      <PenLine
                        size={16}
                        className="shrink-0"
                        aria-hidden="true"
                      />
                    ) : (
                      <Code size={16} className="shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">
                      {tab === 'problem'
                        ? 'Problem Statement'
                        : discussion
                          ? 'Scratchpad'
                          : 'Code Editor'}
                    </span>
                  </Tab>
                ))}
              </TabList>
              <div className="flex items-center gap-xs shrink-0">
                <button
                  type="button"
                  aria-pressed={split}
                  onClick={() => {
                    setSplit((s) => !s)
                    iv.activity()
                  }}
                  className={`inline-flex items-center gap-xs px-sm py-0.5 rounded border font-body text-caption transition-colors ${
                    split
                      ? 'bg-primary text-white border-primary'
                      : 'bg-surface-raised border-hairline text-ink-muted hover:text-ink'
                  }`}
                >
                  <span>Split</span>
                </button>
                {split && (
                  <PaneResizeControls
                    label={
                      discussion
                        ? 'Resize problem and scratchpad panes'
                        : 'Resize problem and editor panes'
                    }
                    value={splitPct}
                    min={20}
                    max={80}
                    defaultValue={DEFAULT_SPLIT_PCT}
                    decreaseLabel="Narrow problem pane"
                    resetLabel={
                      discussion
                        ? 'Reset problem and scratchpad split'
                        : 'Reset problem and editor split'
                    }
                    increaseLabel="Widen problem pane"
                    onValue={(v) => {
                      setSplitPct(v)
                      iv.activity()
                    }}
                  />
                )}
                {!discussion && (
                  <select
                    aria-label="Programming language"
                    value={iv.language}
                    onChange={(e) => iv.selectLanguage(e.target.value)}
                    className="rounded bg-surface-raised border border-control-border px-sm py-0.5 font-mono text-caption text-ink hover:border-control-border-hover focus-visible:border-primary"
                  >
                    {LANGS.map((l) => (
                      <option key={l.value} value={l.value}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <div className="flex-1 min-h-0 flex overflow-hidden">
              <TabPanel
                value="problem"
                active={showProblem}
                className={`${split ? '' : 'flex-1'} min-w-0 min-h-0 flex`}
                style={split ? { flexBasis: `${splitPct}%` } : undefined}
              >
                <ScrollableRegion
                  label={discussion ? 'Scenario brief' : 'Problem brief'}
                  className="flex-1 min-w-0 min-h-0 overflow-y-auto p-xl bg-canvas"
                  onScroll={iv.activity}
                >
                  <Statement
                    text={iv.session.problem.statement}
                    label={discussion ? 'Scenario brief' : 'Problem brief'}
                  />
                </ScrollableRegion>
              </TabPanel>
              {split && (
                <PaneDivider
                  label={
                    discussion
                      ? 'Resize problem and scratchpad panes'
                      : 'Resize problem and editor panes'
                  }
                  value={splitPct}
                  min={20}
                  max={80}
                  onValue={(v) => {
                    setSplitPct(v)
                    iv.activity()
                  }}
                />
              )}
              <TabPanel
                value="editor"
                active={showEditor}
                className="flex-1 min-w-0 min-h-0 flex flex-col bg-canvas"
              >
                {discussion ? (
                  <ScratchpadPane
                    code={iv.codeByLang.notes || ''}
                    onChange={iv.onCodeChange}
                  />
                ) : (
                  <Suspense
                    fallback={
                      <div className="flex flex-1 items-center justify-center font-mono text-caption text-ink-muted">
                        loading editor…
                      </div>
                    }
                  >
                    <EditorPane
                      language={iv.language}
                      code={iv.codeByLang[iv.language]}
                      onChange={iv.onCodeChange}
                    />
                  </Suspense>
                )}
              </TabPanel>
            </div>
          </Tabs>

          {!discussion && iv.executionEnabled && (
            <div className="shrink-0 bg-surface-raised border-t border-hairline flex flex-col">
              <Tabs
                value={drawerTab}
                idPrefix="interview-drawer"
                onChange={(tab) => {
                  setDrawerTab(tab)
                  iv.activity()
                }}
              >
                <div className="h-10 px-md border-b border-hairline bg-surface-raised flex items-center justify-between gap-md">
                  <TabList
                    aria-label="Execution drawer tabs"
                    className="flex items-center h-full gap-xs"
                  >
                    {['cases', 'console'].map((tab) => (
                      <Tab
                        key={tab}
                        value={tab}
                        className={`h-full px-md border-b-2 font-body text-body transition-colors ${
                          drawerTab === tab
                            ? 'border-primary text-ink'
                            : 'border-transparent text-ink-muted hover:text-ink'
                        }`}
                      >
                        <span>
                          {tab === 'cases' ? 'Test Cases' : 'Console Output'}
                        </span>
                      </Tab>
                    ))}
                  </TabList>
                  <div className="flex items-center gap-sm">
                    {iv.runResult && (
                      <span className="font-mono text-caption text-ink-muted tabular-nums">
                        {iv.runResult.exec_time_ms}ms
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => void iv.runCode()}
                      disabled={iv.running}
                      className="inline-flex items-center justify-center gap-xs px-md py-xs rounded bg-primary text-white font-body text-body hover:opacity-90 transition-opacity disabled:opacity-60"
                    >
                      <Play size={16} aria-hidden="true" />
                      <span>{iv.running ? 'Running…' : 'Run Code'}</span>
                    </button>
                    <button
                      type="button"
                      aria-label="Collapse or expand output drawer"
                      aria-expanded={drawerOpen}
                      aria-controls="interview-output-drawer"
                      onClick={() => setDrawerOpen((d) => !d)}
                      className="inline-flex items-center justify-center w-7 h-7 rounded text-ink-muted hover:text-ink hover:bg-surface-overlay transition-colors"
                    >
                      <ChevronDown
                        size={18}
                        className="transition-transform"
                        style={{
                          transform: drawerOpen ? '' : 'rotate(180deg)',
                        }}
                        aria-hidden="true"
                      />
                    </button>
                  </div>
                </div>

                <div id="interview-output-drawer">
                  {drawerOpen && (
                    <ScrollableRegion
                      label="Execution output"
                      className="p-md flex flex-col gap-md max-h-44 overflow-y-auto"
                      onScroll={iv.activity}
                    >
                      <TabPanel value="cases" className="flex flex-col gap-md">
                        <div className="flex flex-wrap items-center gap-sm">
                          {cases.length === 0 && (
                            <span className="font-mono text-caption text-ink-muted">
                              Run your code to see test results.
                            </span>
                          )}
                          {cases.map((c) => (
                            <span
                              key={c.name}
                              className={`inline-flex items-center gap-xs px-sm py-xs rounded font-mono text-caption border ${
                                c.passed
                                  ? 'bg-success/10 border-success/30 text-success-ink'
                                  : 'bg-error/10 border-error/30 text-error-ink'
                              }`}
                            >
                              {c.name}: {c.passed ? 'Passed' : 'Failed'}
                            </span>
                          ))}
                        </div>
                        {cases.some((c) => !c.passed && c.error) && (
                          <pre className="font-mono text-caption text-ink-muted bg-canvas border border-hairline rounded p-md overflow-x-auto">
                            {cases
                              .filter((c) => !c.passed && c.error)
                              .map((c) => `${c.name}: ${c.error}`)
                              .join('\n')}
                          </pre>
                        )}
                      </TabPanel>
                      <TabPanel value="console">
                        <pre className="font-mono text-caption text-ink-muted bg-canvas border border-hairline rounded p-md overflow-x-auto leading-relaxed whitespace-pre-wrap">
                          {iv.runResult?.console_output ||
                            'Console output from your last run appears here.'}
                        </pre>
                      </TabPanel>
                    </ScrollableRegion>
                  )}
                </div>
              </Tabs>
            </div>
          )}
        </section>

        <PaneDivider
          label="Resize workspace and sidebar"
          value={mainPct}
          min={40}
          max={85}
          className="hidden lg:block"
          onValue={(v) => {
            setMainPct(v)
            iv.activity()
          }}
        />

        <aside className="flex-1 flex flex-col min-h-0 overflow-hidden bg-surface-raised min-w-0">
          <Tabs
            value={discussion ? 'interviewer' : sidebarTab}
            idPrefix="interview-sidebar"
            onChange={(tab) => {
              setSidebarTab(tab)
              iv.activity()
            }}
          >
            <div className="h-10 shrink-0 border-b border-hairline px-sm flex items-center justify-between gap-sm">
              <TabList
                aria-label="Sidebar mode"
                className={`flex-1 min-w-0 h-full grid ${discussion ? 'grid-cols-1' : 'grid-cols-2'}`}
              >
                {[
                  ['interviewer', 'Interviewer', User],
                  ...(discussion ? [] : [['assistant', 'AI Assistant', Bot]]),
                ].map(([tab, label, Icon]) => (
                  <Tab
                    key={tab}
                    value={tab}
                    className={`h-full min-w-0 px-xs border-b-2 flex items-center justify-center gap-xs font-body text-body transition-colors ${
                      (discussion ? 'interviewer' : sidebarTab) === tab
                        ? 'border-primary text-ink'
                        : 'border-transparent text-ink-muted hover:text-ink'
                    }`}
                  >
                    <Icon size={16} className="shrink-0" aria-hidden="true" />
                    <span className="truncate">{label}</span>
                  </Tab>
                ))}
              </TabList>
              <PaneResizeControls
                label="Resize workspace and sidebar"
                value={mainPct}
                min={40}
                max={85}
                defaultValue={DEFAULT_MAIN_PCT}
                decreaseLabel="Narrow workspace pane"
                resetLabel="Reset workspace and sidebar split"
                increaseLabel="Widen workspace pane"
                className="hidden lg:inline-flex"
                onValue={(v) => {
                  setMainPct(v)
                  iv.activity()
                }}
              />
            </div>
            <TabPanel
              value="interviewer"
              active={sidebarTab === 'interviewer' || discussion}
              className="flex-1 flex flex-col min-h-0 overflow-hidden"
            >
              <InterviewerPanel iv={iv} />
            </TabPanel>
            <TabPanel
              value="assistant"
              active={sidebarTab === 'assistant' && !discussion}
              className="flex-1 flex flex-col min-h-0 overflow-hidden"
            >
              <CopilotPanel iv={iv} />
            </TabPanel>
          </Tabs>
        </aside>
      </div>

      <dialog
        ref={endDialogRef}
        aria-labelledby="end-modal-title"
        onCancel={(e) => {
          if (ending) e.preventDefault()
        }}
        className="rounded-lg border border-hairline bg-surface-raised p-xl shadow-soft-lg w-[min(24rem,calc(100%-2rem))]"
      >
        <div className="flex flex-col gap-lg">
          <div className="flex flex-col gap-xs">
            <h2
              id="end-modal-title"
              className="font-display text-title-lg text-ink"
            >
              End interview early?
            </h2>
            <p className="font-body text-body text-ink-muted text-pretty">
              Your transcript will be evaluated.{' '}
              {discussion
                ? 'Your scratchpad notes go with it.'
                : 'Your current code and transcript will be evaluated.'}
            </p>
          </div>
          {endError && <ErrorNotice message={endError} />}
          <div className="flex items-center justify-end gap-sm">
            <button
              type="button"
              disabled={ending}
              onClick={() => endDialogRef.current?.close()}
              className="px-md py-sm rounded bg-surface-raised border border-hairline text-ink font-body text-body hover:bg-surface-overlay transition-colors disabled:opacity-60"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={ending}
              onClick={() => void onConfirmEnd()}
              className="px-md py-sm rounded bg-error text-white font-body text-body hover:opacity-90 transition-opacity disabled:opacity-60"
            >
              {ending
                ? 'Ending…'
                : endError
                  ? 'Retry End & Evaluate'
                  : 'End & Evaluate'}
            </button>
          </div>
        </div>
      </dialog>
    </div>
  )
}
