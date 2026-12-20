import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AlertCircle, AlertTriangle, ChevronDown, ChevronLeft, ChevronRight, Code, FileText, Mic, MicOff, Pause, PenLine, Play, Shapes, User, Bot, Volume2, VolumeX, WifiOff, X } from 'lucide-react'
import Tabs, { Tab, TabList, TabPanel } from '../../../shared/components/Tabs'
import ScrollableRegion from '../../../shared/components/ScrollableRegion'
import ConfirmDialog from '../../../shared/components/ConfirmDialog'
import LiveRegion from '../../../shared/components/LiveRegion'
import StatusBanner from '../../../shared/components/StatusBanner'
import { getApiError } from '../../../shared/utils/apiError'
import CopilotPanel from './CopilotPanel'
import InterviewerPanel from './InterviewerPanel'
import ScratchpadPane from './ScratchpadPane'
import Statement from './Statement'
import { LANGS, VALID_MODES } from '../utils/interviewConfig'

// Monaco is ~4.5 MB. The workspace page chunk is already lazy, but a static
// import here would drag the editor into it for every session, including the
// discussion mode that never shows an editor — so it gets its own chunk,
// requested only when a coding session actually renders it.
const EditorPane = lazy(() => import('./EditorPane'))
const WhiteboardPane = lazy(() => import('./WhiteboardPane'))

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

const BEHAVIORAL_PHASE_LABEL = {
  INTRO: 'Intro',
  CALIBRATION: 'Story selection',
  CORE_TASK: 'STAR story',
  STRESS_TEST: 'Impact & reflection',
  WRAP_UP: 'Wrap-up',
}

function mmss(sec) {
  return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`
}

const noopSubscribe = () => () => {}

const InterviewClock = memo(function InterviewClock({
  subscribeClock,
  getRemainingSec,
  fallbackRemainingSec,
  paused = false,
}) {
  const subscribe = subscribeClock || noopSubscribe
  const getSnapshot = useCallback(
    () => (subscribeClock && getRemainingSec ? getRemainingSec() : fallbackRemainingSec),
    [subscribeClock, getRemainingSec, fallbackRemainingSec]
  )
  const remainingSec = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const warn = typeof remainingSec === 'number' && remainingSec <= 300
  const isLowTime = typeof remainingSec === 'number' && remainingSec > 0 && remainingSec <= 300
  const wasLowTimeRef = useRef(false)
  const [lowTimeAnnouncement, setLowTimeAnnouncement] = useState('')

  useEffect(() => {
    if (isLowTime && !wasLowTimeRef.current) {
      setLowTimeAnnouncement('5 minutes remaining in the interview.')
    } else if (!isLowTime && typeof remainingSec === 'number' && remainingSec > 300) {
      setLowTimeAnnouncement('')
    }
    wasLowTimeRef.current = isLowTime
  }, [isLowTime, remainingSec])

  return (
    <>
      <LiveRegion message={lowTimeAnnouncement} politeness="assertive" />
      {paused ? (
        <div
          role="status"
          className="inline-flex items-center gap-xs rounded-md border border-warning/40 bg-warning/10 px-2.5 py-0.5"
        >
          <span className="font-mono text-body font-medium tabular-nums text-warning-ink">
            {mmss(remainingSec)}
          </span>
          <span className="font-body text-caption font-medium text-warning-ink">Paused</span>
        </div>
      ) : warn ? (
        <div className="inline-flex items-center gap-xs rounded-md border border-warning/40 bg-warning/10 px-2.5 py-0.5">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warning-ink" aria-hidden="true" />
          <span className="font-mono text-body font-medium tabular-nums text-warning-ink">
            {mmss(remainingSec)}
          </span>
          <span className="font-body text-caption font-medium text-warning-ink">Low time</span>
        </div>
      ) : (
        <div className="flex items-center gap-xs">
          <span className="font-mono text-title tabular-nums transition-colors text-ink">
            {mmss(remainingSec)}
          </span>
        </div>
      )}
    </>
  )
})

const RemainingTimeValue = memo(function RemainingTimeValue({
  subscribeClock,
  getRemainingSec,
  fallbackRemainingSec,
}) {
  const subscribe = subscribeClock || noopSubscribe
  const getSnapshot = useCallback(
    () => (subscribeClock && getRemainingSec ? getRemainingSec() : fallbackRemainingSec),
    [subscribeClock, getRemainingSec, fallbackRemainingSec]
  )
  const remainingSec = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return <span className="font-mono text-body font-medium text-ink tabular-nums ml-1">{mmss(remainingSec)}</span>
})

const CodeWorkspaceInput = memo(function CodeWorkspaceInput({
  mode = 'coding',
  language,
  subscribeCode,
  getCode,
  fallbackCode,
  onCodeChange,
  disabled = false,
}) {
  const nonCoding = mode !== 'coding'
  const subscribe = subscribeCode || noopSubscribe
  const codeKey = nonCoding ? 'notes' : language
  const getSnapshot = useCallback(
    () => (subscribeCode && getCode ? getCode(codeKey) : fallbackCode),
    [subscribeCode, getCode, codeKey, fallbackCode]
  )
  const code = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  if (nonCoding) {
    return <ScratchpadPane code={code} onChange={onCodeChange} disabled={disabled} mode={mode} />
  }

  return (
    <Suspense
      fallback={
        <div className="flex flex-1 items-center justify-center font-mono text-caption text-ink-muted">
          loading editor…
        </div>
      }
    >
      <EditorPane language={language} code={code} onChange={onCodeChange} readOnly={disabled} />
    </Suspense>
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
        aria-label={`${ratioText}, ${resetLabel}`}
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

function InterviewWorkspaceSkeleton({ blurred = false, mode = null }) {
  const pulse = blurred ? '' : 'animate-pulse'
  const knownMode = typeof mode === 'string' && VALID_MODES.has(mode) ? mode : null
  const isDiscussion = knownMode === 'discussion'
  const isBehavioral = knownMode === 'behavioral'
  const isCoding = knownMode === 'coding'
  const isNonCoding = isDiscussion || isBehavioral
  return (
    <div
      aria-hidden="true"
      className={`flex-1 min-h-0 flex flex-col overflow-hidden ${
        blurred ? 'opacity-50 blur-sm pointer-events-none select-none' : ''
      }`}
    >
      <div className="h-12 shrink-0 bg-surface-raised border-b border-hairline px-md flex items-center justify-between gap-sm">
        <div className="flex items-center gap-sm min-w-0">
          <div className={`h-5 w-48 max-w-[40vw] rounded bg-hairline/80 ${pulse}`} />
          <div className={`hidden lg:block h-6 w-24 rounded-pill bg-surface-sunken ${pulse}`} />
          <div className="h-7 px-sm rounded-full bg-canvas border border-hairline flex items-center justify-center">
            <span className="font-mono text-caption text-ink-muted tabular-nums">00:00</span>
          </div>
        </div>
        <div className="flex items-center gap-xs shrink-0">
          <div className={`w-8 h-8 rounded bg-surface-sunken border border-hairline ${pulse}`} />
          <div className={`w-8 h-8 rounded bg-surface-sunken border border-hairline ${pulse}`} />
          <div className="h-8 px-sm xl:px-md rounded bg-surface-raised border border-hairline flex items-center font-body text-caption text-ink-muted">
            Pause
          </div>
          <div className="h-8 px-sm xl:px-md rounded bg-surface-raised border border-hairline flex items-center font-body text-caption text-ink-muted">
            End Interview
          </div>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-hidden flex">
        <section
          className="flex flex-col border-r border-hairline min-h-0 overflow-hidden bg-canvas"
          style={{ flexBasis: `${DEFAULT_MAIN_PCT}%` }}
        >
          <div className="h-10 shrink-0 bg-surface-raised border-b border-hairline px-sm flex items-center gap-md">
            <span className="h-full px-xs border-b-2 border-primary flex items-center font-body text-body text-ink">
              Problem Statement
            </span>
            {isCoding && (
              <span className="h-full px-xs border-b-2 border-transparent flex items-center font-body text-body text-ink-muted">
                Code Editor
              </span>
            )}
            {isNonCoding && (
              <span className="h-full px-xs border-b-2 border-transparent flex items-center font-body text-body text-ink-muted">
                Scratchpad
              </span>
            )}
            {isDiscussion && (
              <span className="h-full px-xs border-b-2 border-transparent flex items-center font-body text-body text-ink-muted">
                Whiteboard
              </span>
            )}
            {!knownMode && (
              <span className="h-full px-xs border-b-2 border-transparent flex items-center">
                <span className={`h-4 w-24 rounded bg-surface-sunken ${pulse}`} />
              </span>
            )}
          </div>
          <div className="flex-1 min-h-0 p-lg flex flex-col gap-lg overflow-hidden">
            <div className="flex flex-col gap-sm">
              <div className={`h-6 w-2/3 rounded bg-hairline/80 ${pulse}`} />
              <div className={`h-4 w-full rounded bg-surface-sunken ${pulse}`} />
              <div className={`h-4 w-11/12 rounded bg-surface-sunken ${pulse}`} />
              <div className={`h-4 w-4/5 rounded bg-surface-sunken ${pulse}`} />
            </div>
            <div className="p-md rounded-lg border border-hairline bg-surface-raised flex flex-col gap-sm">
              <div className={`h-4 w-32 rounded bg-hairline/80 ${pulse}`} />
              <div className={`h-4 w-3/4 rounded bg-surface-sunken ${pulse}`} />
              <div className={`h-4 w-1/2 rounded bg-surface-sunken ${pulse}`} />
            </div>
            <div className="flex-1 min-h-0 p-md rounded-lg border border-hairline bg-surface-raised flex flex-col gap-sm">
              <div className={`h-4 w-1/3 rounded bg-surface-sunken ${pulse}`} />
              <div className={`h-4 w-1/2 rounded bg-surface-sunken ${pulse}`} />
              <div className={`h-4 w-2/5 rounded bg-surface-sunken ${pulse}`} />
            </div>
          </div>
        </section>

        <aside className="flex-1 flex flex-col min-h-0 overflow-hidden bg-surface-raised min-w-0">
          <div className={`h-10 shrink-0 border-b border-hairline px-sm grid ${isNonCoding ? 'grid-cols-1' : 'grid-cols-2'}`}>
            <span className="h-full border-b-2 border-primary flex items-center justify-center font-body text-body text-ink">
              Interviewer
            </span>
            {isCoding && (
              <span className="h-full border-b-2 border-transparent flex items-center justify-center font-body text-body text-ink-muted">
                AI Assistant
              </span>
            )}
            {!knownMode && (
              <span className="h-full border-b-2 border-transparent flex items-center justify-center">
                <span className={`h-4 w-24 rounded bg-surface-sunken ${pulse}`} />
              </span>
            )}
          </div>
          <div className="flex-1 min-h-0 p-md flex flex-col gap-md overflow-hidden">
            <div className="flex items-start gap-sm">
              <div className={`w-8 h-8 rounded-full bg-hairline/80 shrink-0 ${pulse}`} />
              <div className="flex-1 rounded-lg bg-canvas border border-hairline p-md flex flex-col gap-xs">
                <div className={`h-3.5 w-full rounded bg-surface-sunken ${pulse}`} />
                <div className={`h-3.5 w-5/6 rounded bg-surface-sunken ${pulse}`} />
              </div>
            </div>
            <div className="flex items-start gap-sm justify-end">
              <div className="w-4/5 rounded-lg bg-surface-sunken p-md flex flex-col gap-xs">
                <div className={`h-3.5 w-full rounded bg-hairline/80 ${pulse}`} />
                <div className={`h-3.5 w-2/3 rounded bg-hairline/80 ${pulse}`} />
              </div>
            </div>
            <div className="mt-auto h-11 w-full rounded-lg bg-canvas border border-hairline" />
          </div>
        </aside>
      </div>
    </div>
  )
}

export default function Interview({
  iv,
  onEnded,
  hydrationState,
  unavailableReason = 'missing',
  otherActiveSession = null,
  retrying = false,
  onRetry,
  onBackToLobby,
  onResumeOtherSession,
}) {
  const [leftTab, setLeftTab] = useState('editor')
  const [rightPane, setRightPane] = useState('editor')
  const [split, setSplit] = useState(false)
  const [splitPct, setSplitPct] = useState(DEFAULT_SPLIT_PCT)
  const [mainPct, setMainPct] = useState(DEFAULT_MAIN_PCT)
  const [sidebarTab, setSidebarTab] = useState('interviewer')
  const [drawerTab, setDrawerTab] = useState('cases')
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [showEndModal, setShowEndModal] = useState(false)
  const [ending, setEnding] = useState(false)
  const [endError, setEndError] = useState('')
  const [pausedBannerDismissed, setPausedBannerDismissed] = useState(false)
  const wrapUpOpenedRef = useRef(false)
  const workspaceContainerRef = useRef(null)
  const pauseDialogRef = useRef(null)
  const resumeButtonRef = useRef(null)
  const pauseToggleButtonRef = useRef(null)
  const wasPausedRef = useRef(false)

  const effectiveState = hydrationState || (iv.session ? 'ready' : 'unavailable')
  const isReadyWorkspace = effectiveState === 'ready' && Boolean(iv.session)
  const hasSession = Boolean(iv.session)
  const isPaused = Boolean(iv.paused)
  const isWrapUp = Boolean(iv.wrapUp)
  const isLocked = Boolean(iv.interactionLocked ?? (isPaused || isWrapUp || iv.ended))

  useEffect(() => {
    if (isWrapUp && !wrapUpOpenedRef.current) {
      wrapUpOpenedRef.current = true
      setShowEndModal(true)
    } else if (!isWrapUp) {
      wrapUpOpenedRef.current = false
    }
  }, [isWrapUp])

  useEffect(() => {
    if (!isPaused) setPausedBannerDismissed(false)
  }, [isPaused])

  useEffect(() => {
    if (!isReadyWorkspace) return
    const el = workspaceContainerRef.current
    if (!el) return
    el.inert = isPaused
    if (isPaused) {
      el.setAttribute('inert', '')
    } else {
      el.removeAttribute('inert')
    }
  }, [isReadyWorkspace, hasSession, isPaused])

  useEffect(() => {
    if (!isReadyWorkspace || !hasSession) return
    if (isPaused) {
      wasPausedRef.current = true
      if (!showEndModal) {
        resumeButtonRef.current?.focus()
      }
      return
    }
    if (wasPausedRef.current) {
      wasPausedRef.current = false
      pauseToggleButtonRef.current?.focus()
    }
  }, [isReadyWorkspace, hasSession, isPaused, showEndModal])

  const handlePauseDialogKeyDown = useCallback((e) => {
    if (e.key !== 'Tab') return
    const dialog = pauseDialogRef.current
    if (!dialog) return
    const focusable = Array.from(
      dialog.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    )
    if (focusable.length === 0) {
      e.preventDefault()
      return
    }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (e.shiftKey) {
      if (document.activeElement === first || !dialog.contains(document.activeElement)) {
        e.preventDefault()
        last.focus()
      }
    } else if (document.activeElement === last || !dialog.contains(document.activeElement)) {
      e.preventDefault()
      first.focus()
    }
  }, [])

  const handleCloseEndModal = useCallback(() => {
    if (ending) return
    setShowEndModal(false)
    setEndError('')
  }, [ending])

  const onConfirmEnd = async () => {
    if (ending) return
    setEnding(true)
    setEndError('')
    try {
      const endedSessionId = await iv.endInterview()
      setShowEndModal(false)
      setEndError('')
      onEnded?.(endedSessionId)
    } catch (err) {
      setEndError(
        getApiError(err, 'Could not end the interview. Check your connection and try again.')
      )
    } finally {
      setEnding(false)
    }
  }

  const isLoading = effectiveState === 'loading'
  const isError = effectiveState === 'error'
  const isAbandoned = unavailableReason === 'abandoned'
  const hasOtherActive = Boolean(otherActiveSession?.session_id)

  const fallbackDraft = iv.subscribeDraft ? '' : iv.draft
  const interviewerIv = useMemo(
    () => ({
      presence: iv.presence,
      transcript: iv.transcript,
      voiceStatus: iv.voiceStatus,
      listening: iv.listening,
      paused: iv.paused,
      wrapUp: iv.wrapUp,
      ended: iv.ended,
      interactionLocked: iv.interactionLocked,
      lockReason: iv.lockReason,
      micOn: iv.micOn,
      activity: iv.activity,
      notice: iv.notice,
      queuedCount: iv.queuedCount,
      interim: iv.interim,
      toggleMic: iv.toggleMic,
      send: iv.send,
      subscribeDraft: iv.subscribeDraft,
      getDraft: iv.getDraft,
      setDraft: iv.setDraft,
      draft: fallbackDraft,
      subscribeTurnStream: iv.subscribeTurnStream,
      getTurnStreamSnapshot: iv.getTurnStreamSnapshot,
    }),
    [
      iv.presence,
      iv.transcript,
      iv.voiceStatus,
      iv.listening,
      iv.paused,
      iv.wrapUp,
      iv.ended,
      iv.interactionLocked,
      iv.lockReason,
      iv.micOn,
      iv.activity,
      iv.notice,
      iv.queuedCount,
      iv.interim,
      iv.toggleMic,
      iv.send,
      iv.subscribeDraft,
      iv.getDraft,
      iv.setDraft,
      fallbackDraft,
      iv.subscribeTurnStream,
      iv.getTurnStreamSnapshot,
    ]
  )

  const fallbackCopilotDraft = iv.subscribeCopilotDraft ? '' : iv.copilotDraft
  const copilotIv = useMemo(
    () => ({
      copilot: iv.copilot,
      copilotBusy: iv.copilotBusy,
      copilotNotice: iv.copilotNotice,
      setCopilotNotice: iv.setCopilotNotice,
      paused: iv.paused,
      wrapUp: iv.wrapUp,
      ended: iv.ended,
      interactionLocked: iv.interactionLocked,
      lockReason: iv.lockReason,
      activity: iv.activity,
      copySnippet: iv.copySnippet,
      askCopilot: iv.askCopilot,
      subscribeCopilotDraft: iv.subscribeCopilotDraft,
      getCopilotDraft: iv.getCopilotDraft,
      setCopilotDraft: iv.setCopilotDraft,
      copilotDraft: fallbackCopilotDraft,
      subscribeCopilotStream: iv.subscribeCopilotStream,
      getCopilotStreamSnapshot: iv.getCopilotStreamSnapshot,
    }),
    [
      iv.copilot,
      iv.copilotBusy,
      iv.copilotNotice,
      iv.setCopilotNotice,
      iv.paused,
      iv.wrapUp,
      iv.ended,
      iv.interactionLocked,
      iv.lockReason,
      iv.activity,
      iv.copySnippet,
      iv.askCopilot,
      iv.subscribeCopilotDraft,
      iv.getCopilotDraft,
      iv.setCopilotDraft,
      fallbackCopilotDraft,
      iv.subscribeCopilotStream,
      iv.getCopilotStreamSnapshot,
    ]
  )

  if (!isReadyWorkspace) {
    const rawSkeletonMode = iv.session
      ? iv.session.mode || iv.session.problem?.mode || iv.mode
      : null
    const skeletonMode =
      typeof rawSkeletonMode === 'string' && VALID_MODES.has(rawSkeletonMode)
        ? rawSkeletonMode
        : null
    return (
      <div
        className="h-full overflow-hidden flex flex-col bg-canvas relative"
        aria-busy={isLoading || retrying ? 'true' : undefined}
      >
        <div aria-live="polite" className="sr-only">
          {iv.announcement}
        </div>
        {isLoading && (
          <span role="status" className="sr-only">
            Loading interview workspace…
          </span>
        )}

        <InterviewWorkspaceSkeleton blurred={!isLoading} mode={skeletonMode} />

        {isError && (
          <div
            role="region"
            aria-labelledby="recovery-card-title"
            className="absolute inset-0 z-20 flex items-center justify-center p-lg bg-canvas/40"
          >
            <div
              role="alert"
              className="w-full max-w-lg rounded-xl border border-hairline bg-surface-raised p-xl shadow-soft-lg flex flex-col gap-lg"
            >
              <div className="flex items-start gap-md">
                <div className="w-10 h-10 rounded-lg bg-warning/15 text-warning-ink flex items-center justify-center shrink-0">
                  <WifiOff size={20} aria-hidden="true" />
                </div>
                <div className="flex flex-col gap-xs">
                  <h1 id="recovery-card-title" className="font-display text-title text-ink">
                    Couldn't reconnect to your interview
                  </h1>
                  <p className="font-body text-body text-ink-muted text-pretty">
                    We ran into a temporary connection issue while loading your session. Your 10-credit session and saved work are safe.
                  </p>
                </div>
              </div>

              <div className="rounded-lg border border-hairline bg-canvas px-md py-sm flex flex-wrap items-center justify-between gap-md">
                <div className="flex items-center gap-sm">
                  <span aria-hidden="true" className="w-2 h-2 rounded-full bg-warning shrink-0" />
                  <span className="font-body text-caption text-ink-muted">
                    Session status: <span className="text-ink font-medium">Connection interrupted</span>
                  </span>
                </div>
                <div className="flex items-center gap-sm">
                  <span aria-hidden="true" className="w-2 h-2 rounded-full bg-primary shrink-0" />
                  <span className="font-body text-caption text-ink-muted">
                    Saved work: <span className="text-ink font-medium">Protected</span>
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-end gap-sm pt-xs">
                <button
                  type="button"
                  onClick={() => onBackToLobby?.()}
                  className="px-md py-sm rounded-lg bg-surface-raised border border-hairline text-ink font-body text-body hover:bg-surface-overlay transition-colors"
                >
                  Back to lobby
                </button>
                <button
                  type="button"
                  disabled={retrying}
                  onClick={() => onRetry?.()}
                  className="px-md py-sm rounded-lg bg-primary text-white font-body text-body hover:opacity-90 transition-opacity disabled:opacity-60"
                >
                  {retrying ? 'Reconnecting…' : 'Retry connection'}
                </button>
              </div>
            </div>
          </div>
        )}

        {!isLoading && !isError && (
          <div
            role="region"
            aria-labelledby="unavailable-card-title"
            className="absolute inset-0 z-20 flex items-center justify-center p-lg bg-canvas/40"
          >
            <div className="w-full max-w-lg rounded-xl border border-hairline bg-surface-raised p-xl shadow-soft-lg flex flex-col gap-lg">
              <div className="flex items-start gap-md">
                <div className="w-10 h-10 rounded-lg bg-surface-overlay text-ink-muted flex items-center justify-center shrink-0">
                  <AlertCircle size={20} aria-hidden="true" />
                </div>
                <div className="flex flex-col gap-xs">
                  <h1 id="unavailable-card-title" className="font-display text-title text-ink">
                    {isAbandoned ? 'This interview session has ended' : 'Interview session unavailable'}
                  </h1>
                  <p className="font-body text-body text-ink-muted text-pretty">
                    {isAbandoned
                      ? 'This interview was ended before evaluation and can no longer be resumed. Return to the lobby to start a new session.'
                      : "We couldn't find an active interview at this link. It may have ended or belong to another account."}
                  </p>
                </div>
              </div>

              {hasOtherActive && (
                <div className="rounded-lg border border-hairline bg-canvas px-md py-sm flex items-center justify-between gap-md">
                  <span className="font-body text-caption text-ink-muted truncate">
                    Active session in progress:{' '}
                    <span className="text-ink font-medium">
                      {otherActiveSession.problem?.title || 'Live interview'}
                    </span>
                  </span>
                </div>
              )}

              <div className="flex items-center justify-end gap-sm pt-xs">
                <button
                  type="button"
                  onClick={() => onBackToLobby?.()}
                  className={
                    hasOtherActive
                      ? 'px-md py-sm rounded-lg bg-surface-raised border border-hairline text-ink font-body text-body hover:bg-surface-overlay transition-colors'
                      : 'px-md py-sm rounded-lg bg-primary text-white font-body text-body hover:opacity-90 transition-opacity'
                  }
                >
                  Back to lobby
                </button>
                {hasOtherActive && (
                  <button
                    type="button"
                    onClick={() => onResumeOtherSession?.(otherActiveSession.session_id)}
                    className="px-md py-sm rounded-lg bg-primary text-white font-body text-body hover:opacity-90 transition-opacity"
                  >
                    Resume active interview
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    )
  }

  const discussion = iv.mode === 'discussion'
  const behavioral = iv.mode === 'behavioral'
  const isCoding = !discussion && !behavioral
  const nonCoding = !isCoding
  const phaseLabel = (
    discussion ? DISCUSSION_PHASE_LABEL : behavioral ? BEHAVIORAL_PHASE_LABEL : PHASE_LABEL
  )[iv.phase]
  const roleTitle = iv.session.role?.title || ''
  const workspaceTabs = discussion ? ['problem', 'editor', 'whiteboard'] : ['problem', 'editor']
  const effectiveLeftTab = !discussion && leftTab === 'whiteboard' ? 'editor' : leftTab
  const effectiveRightPane = discussion ? rightPane : 'editor'
  const showProblem = effectiveLeftTab === 'problem' || split
  const showEditor = effectiveLeftTab === 'editor' || (split && effectiveRightPane === 'editor')
  const showWhiteboard = discussion && (effectiveLeftTab === 'whiteboard' || (split && effectiveRightPane === 'whiteboard'))
  const cases = iv.runResult?.cases ?? []
  const voiceStatus = iv.voiceStatus || (iv.listening ? 'recording' : 'idle')
  const voiceBusy = voiceStatus === 'starting' || voiceStatus === 'transcribing'
  const pauseBusy = Boolean(iv.pauseBusy)
  const micDisabled = voiceBusy || isLocked
  const micToggleLabel =
    isPaused
      ? 'Microphone paused'
      : isWrapUp
        ? 'Interview complete'
        : voiceStatus === 'starting'
          ? 'Requesting mic…'
          : voiceStatus === 'transcribing'
            ? 'Transcribing…'
            : 'Toggle microphone'
  const saveIndicator =
    iv.saveStatus === 'saving'
      ? 'Saving…'
      : iv.saveStatus === 'saved'
        ? 'Saved just now'
        : iv.saveStatus === 'error'
          ? 'Save failed — retrying'
          : ''
  const durationMinutes = Math.max(1, Math.round((iv.session.duration_sec || 2700) / 60))
  const languageLabel = LANGS.find((l) => l.value === iv.language)?.label || iv.language
  const savedWorkSummary = discussion
    ? 'scratchpad notes and whiteboard'
    : behavioral
      ? 'story notes'
      : `${languageLabel} code`

  return (
    // h-full, not h-screen: this renders inside DashboardLayout's padded,
    // scrollable <main> below its header — h-screen overflows and clips
    // the workspace header (found by real run).
    <div className="h-full overflow-hidden flex flex-col bg-canvas">
      {/* Central polite live region (content changes, never inserted). */}
      <div aria-live="polite" className="sr-only">
        {iv.announcement}
      </div>
      <span role="status" className="sr-only">
        {voiceBusy ? micToggleLabel : ''}
      </span>

      <header className="h-12 shrink-0 bg-surface-raised border-b border-hairline px-md flex items-center justify-between gap-sm">
        <div className="flex items-center gap-sm min-w-0">
          <span className="font-display text-title text-ink truncate">{iv.session.problem.title}</span>
          <span className="hidden lg:inline-flex shrink-0 items-center rounded-pill border border-hairline bg-canvas px-sm py-0.5 font-body text-caption text-ink-muted">
            {discussion ? 'System design' : behavioral ? 'Behavioral (STAR)' : 'Coding'}
            {roleTitle ? ` · ${roleTitle}` : ''}
          </span>
          <span
            role="status"
            className="hidden md:inline-flex items-center px-sm py-0.5 rounded-full bg-canvas border border-hairline text-ink-muted font-body text-caption shrink-0"
          >
            Phase: {phaseLabel}
          </span>
        </div>
        <div className="flex items-center gap-sm shrink-0">
          <InterviewClock
            subscribeClock={iv.subscribeClock}
            getRemainingSec={iv.getRemainingSec}
            fallbackRemainingSec={iv.remainingSec}
            paused={isPaused}
          />
          {saveIndicator && (
            <span className="hidden sm:inline font-body text-caption text-ink-muted whitespace-nowrap">
              {saveIndicator}
            </span>
          )}
        </div>
        <div className="flex items-center gap-xs shrink-0">
          <button
            type="button"
            aria-label={micToggleLabel}
            title={micToggleLabel}
            disabled={isLocked}
            aria-pressed={!micDisabled && iv.micOn}
            aria-busy={voiceBusy}
            aria-disabled={micDisabled}
            onClick={() => {
              if (micDisabled) return
              iv.toggleMic()
            }}
            className="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-raised border border-hairline text-ink hover:bg-surface-overlay transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-surface-raised aria-disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:hover:bg-surface-raised"
          >
            {!micDisabled && iv.micOn ? <Mic size={18} aria-hidden="true" /> : <MicOff size={18} aria-hidden="true" />}
          </button>
          <button
            type="button"
            aria-label="Toggle speaker"
            aria-pressed={iv.speakerOn}
            onClick={iv.toggleSpeaker}
            className="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-raised border border-hairline text-ink hover:bg-surface-overlay transition-colors"
          >
            {iv.speakerOn ? <Volume2 size={18} aria-hidden="true" /> : <VolumeX size={18} aria-hidden="true" />}
          </button>
          {!isWrapUp && (
            isPaused ? (
              <button
                ref={pauseToggleButtonRef}
                type="button"
                disabled={pauseBusy}
                onClick={() => void iv.resumeSession?.()}
                className="inline-flex items-center justify-center gap-xs px-sm xl:px-md py-xs rounded bg-primary text-white font-body text-body hover:opacity-90 transition-opacity disabled:opacity-60 whitespace-nowrap"
              >
                <span>{pauseBusy ? 'Resuming…' : 'Resume'}</span>
              </button>
            ) : (
              <button
                ref={pauseToggleButtonRef}
                type="button"
                disabled={pauseBusy}
                onClick={() => void iv.pauseSession?.()}
                className="inline-flex items-center justify-center gap-xs px-sm xl:px-md py-xs rounded bg-surface-raised border border-hairline text-ink font-body text-body hover:bg-surface-overlay transition-colors disabled:opacity-60 whitespace-nowrap"
              >
                <Pause size={14} aria-hidden="true" />
                <span>{pauseBusy ? 'Pausing…' : 'Pause'}</span>
              </button>
            )
          )}
          <button
            type="button"
            onClick={() => setShowEndModal(true)}
            className="inline-flex items-center justify-center gap-xs px-sm xl:px-md py-xs rounded bg-error/10 border border-error/25 text-error-ink font-body text-body hover:bg-error/20 transition-colors whitespace-nowrap"
          >
            <span>End Interview</span>
          </button>
        </div>
      </header>

      {iv.pauseError && (
        <StatusBanner
          tone="warning"
          unstyled
          className="shrink-0 border-b border-warning/40 bg-warning/10 px-md py-2 flex items-center justify-between gap-sm font-body text-caption text-warning-ink"
        >
          <div className="flex items-center gap-sm min-w-0">
            <AlertTriangle size={16} className="shrink-0 text-warning-ink" aria-hidden="true" />
            <span className="font-medium text-pretty">{iv.pauseError}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss session error"
            onClick={() => iv.setPauseError?.('')}
            className="shrink-0 inline-flex items-center justify-center w-6 h-6 rounded text-warning-ink hover:bg-warning/20 transition-colors"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </StatusBanner>
      )}

      {isPaused && !iv.pauseError && !pausedBannerDismissed && (
        <StatusBanner
          tone="warning"
          role="status"
          unstyled
          className="shrink-0 border-b border-warning/40 bg-warning/10 px-md py-2 flex items-center justify-between gap-sm font-body text-caption text-warning-ink"
        >
          <div className="flex items-center gap-sm min-w-0">
            <AlertTriangle size={16} className="shrink-0 text-warning-ink" aria-hidden="true" />
            <span className="font-medium text-pretty">
              Session paused — workspace controls are locked until you resume.
            </span>
          </div>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={() => setPausedBannerDismissed(true)}
            className="shrink-0 inline-flex items-center justify-center w-6 h-6 rounded text-warning-ink hover:bg-warning/20 transition-colors"
          >
            <X size={14} aria-hidden="true" />
          </button>
        </StatusBanner>
      )}

      {isWrapUp && !showEndModal && (
        <StatusBanner
          tone="info"
          role="status"
          unstyled
          className="shrink-0 border-b border-warning/40 bg-warning/10 px-md py-2 flex items-center justify-between gap-sm font-body text-caption text-ink"
        >
          <div className="flex items-center gap-sm min-w-0">
            <AlertTriangle size={16} className="shrink-0 text-warning-ink" aria-hidden="true" />
            <span className="font-medium text-pretty">
              {iv.wrapUpReason === 'time_expired'
                ? 'Interview time is up — workspace controls are locked while you review your work.'
                : 'Interview complete — workspace controls are locked while you review your work.'}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setShowEndModal(true)}
            className="shrink-0 inline-flex items-center justify-center px-sm py-1 rounded bg-primary text-white font-body text-caption font-semibold hover:opacity-90 transition-opacity whitespace-nowrap"
          >
            Submit for Evaluation
          </button>
        </StatusBanner>
      )}

      <div className="flex-1 min-h-0 overflow-hidden flex relative">
        <div
          ref={workspaceContainerRef}
          aria-hidden={isPaused || undefined}
          className={`flex-1 min-h-0 flex overflow-hidden ${isPaused ? 'blur-[2px] opacity-85 pointer-events-none select-none' : ''}`}
        >
        <section
          className="flex flex-col border-r border-hairline min-h-0 overflow-hidden bg-canvas"
          style={{ flexBasis: `${mainPct}%` }}
        >
          <Tabs
            value={split ? null : effectiveLeftTab}
            focusableValue={effectiveLeftTab}
            idPrefix="interview-workspace"
            onChange={(tab) => {
              setLeftTab(tab)
              if (tab === 'editor' || tab === 'whiteboard') {
                setRightPane(tab)
              }
              setSplit(false)
              iv.activity()
            }}
          >
            <div className="h-10 shrink-0 bg-surface-raised border-b border-hairline px-sm flex items-center justify-between gap-sm">
              <TabList
                aria-label={
                  discussion
                    ? 'System design workspace tabs'
                    : behavioral
                      ? 'Behavioral workspace tabs'
                      : 'Coding workspace tabs'
                }
                className="flex items-center h-full gap-xs min-w-0"
              >
                {workspaceTabs.map((tab) => (
                  <Tab
                    key={tab}
                    value={tab}
                    selected={effectiveLeftTab === tab && !split}
                    className={`h-full min-w-0 px-sm border-b-2 flex items-center gap-xs font-body text-body whitespace-nowrap transition-colors ${
                      effectiveLeftTab === tab && !split ? 'border-primary text-ink' : 'border-transparent text-ink-muted hover:text-ink'
                    }`}
                  >
                    {tab === 'problem' ? (
                      <FileText size={16} className="shrink-0" aria-hidden="true" />
                    ) : tab === 'whiteboard' ? (
                      <Shapes size={16} className="shrink-0" aria-hidden="true" />
                    ) : nonCoding ? (
                      <PenLine size={16} className="shrink-0" aria-hidden="true" />
                    ) : (
                      <Code size={16} className="shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">
                      {tab === 'problem'
                        ? 'Problem Statement'
                        : tab === 'whiteboard'
                          ? 'Whiteboard'
                          : nonCoding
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
                    label={nonCoding ? 'Resize problem and scratchpad panes' : 'Resize problem and editor panes'}
                    value={splitPct}
                    min={20}
                    max={80}
                    defaultValue={DEFAULT_SPLIT_PCT}
                    decreaseLabel="Narrow problem pane"
                    resetLabel={nonCoding ? 'Reset problem and scratchpad split' : 'Reset problem and editor split'}
                    increaseLabel="Widen problem pane"
                    onValue={(v) => {
                      setSplitPct(v)
                      iv.activity()
                    }}
                  />
                )}
                {isCoding && (
                  <select
                    aria-label="Programming language"
                    value={iv.language}
                    disabled={isLocked}
                    onChange={(e) => iv.selectLanguage(e.target.value)}
                    className="rounded bg-surface-raised border border-control-border px-sm py-0.5 font-mono text-caption text-ink hover:border-control-border-hover focus-visible:border-primary disabled:opacity-60 disabled:cursor-not-allowed"
                  >
                    {LANGS.map((l) => (
                      <option key={l.value} value={l.value}>{l.label}</option>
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
                  label={nonCoding ? 'Scenario brief' : 'Problem brief'}
                  className="flex-1 min-w-0 min-h-0 overflow-y-auto p-xl bg-canvas"
                  onScroll={iv.activity}
                >
                  <Statement
                    text={iv.session.problem.statement}
                    label={nonCoding ? 'Scenario brief' : 'Problem brief'}
                  />
                </ScrollableRegion>
              </TabPanel>
              {split && (
                <PaneDivider
                  label={nonCoding ? 'Resize problem and scratchpad panes' : 'Resize problem and editor panes'}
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
                <CodeWorkspaceInput
                  mode={iv.mode || 'coding'}
                  language={iv.language}
                  subscribeCode={iv.subscribeCode}
                  getCode={iv.getCode}
                  fallbackCode={
                    iv.subscribeCode
                      ? ''
                      : nonCoding
                        ? iv.codeByLang?.notes || ''
                        : iv.codeByLang?.[iv.language] ?? ''
                  }
                  onCodeChange={iv.onCodeChange}
                  disabled={isLocked}
                />
              </TabPanel>
              {discussion && (
                <TabPanel
                  value="whiteboard"
                  active={showWhiteboard}
                  className="flex-1 min-w-0 min-h-0 flex flex-col bg-canvas"
                >
                  <Suspense
                    fallback={
                      <div className="flex flex-1 items-center justify-center font-mono text-caption text-ink-muted">
                        loading whiteboard…
                      </div>
                    }
                  >
                    <WhiteboardPane
                      key={iv.session.session_id}
                      sceneJson={iv.getWhiteboardScene ? '' : iv.whiteboardScene || ''}
                      getSceneJson={iv.getWhiteboardScene}
                      registerFlush={iv.registerWhiteboardFlush}
                      onChange={iv.onWhiteboardChange}
                      disabled={isLocked}
                    />
                  </Suspense>
                </TabPanel>
              )}
            </div>
          </Tabs>

          {isCoding && iv.executionEnabled && (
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
                  <TabList aria-label="Execution drawer tabs" className="flex items-center h-full gap-xs">
                    {['cases', 'console'].map((tab) => (
                      <Tab
                        key={tab}
                        value={tab}
                        controls={drawerOpen ? undefined : null}
                        className={`h-full px-md border-b-2 font-body text-body transition-colors ${
                          drawerTab === tab ? 'border-primary text-ink' : 'border-transparent text-ink-muted hover:text-ink'
                        }`}
                      >
                        <span>{tab === 'cases' ? 'Test Cases' : 'Console Output'}</span>
                      </Tab>
                    ))}
                  </TabList>
                  <div className="flex items-center gap-sm">
                    {iv.runResult && (
                      <span className="font-mono text-caption text-ink-muted tabular-nums">{iv.runResult.exec_time_ms}ms</span>
                    )}
                    <button
                      type="button"
                      onClick={() => void iv.runCode()}
                      disabled={iv.running || isLocked}
                      className="inline-flex items-center justify-center gap-xs px-md py-xs rounded bg-primary text-white font-body text-body hover:opacity-90 transition-opacity disabled:opacity-60 disabled:cursor-not-allowed"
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
                        style={{ transform: drawerOpen ? '' : 'rotate(180deg)' }}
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
                            <span className="font-mono text-caption text-ink-muted">Run your code to see test results.</span>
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
                            {cases.filter((c) => !c.passed && c.error).map((c) => `${c.name}: ${c.error}`).join('\n')}
                          </pre>
                        )}
                      </TabPanel>
                      <TabPanel value="console">
                        <pre className="font-mono text-caption text-ink-muted bg-canvas border border-hairline rounded p-md overflow-x-auto leading-relaxed whitespace-pre-wrap">
                          {iv.runResult?.console_output || 'Console output from your last run appears here.'}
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
            value={nonCoding ? 'interviewer' : sidebarTab}
            idPrefix="interview-sidebar"
            onChange={(tab) => {
              setSidebarTab(tab)
              iv.activity()
            }}
          >
            <div className="h-10 shrink-0 border-b border-hairline px-sm flex items-center justify-between gap-sm">
              <TabList aria-label="Sidebar mode" className={`flex-1 min-w-0 h-full grid ${nonCoding ? 'grid-cols-1' : 'grid-cols-2'}`}>
                {[
                  ['interviewer', 'Interviewer', User],
                  ...(nonCoding ? [] : [['assistant', 'AI Assistant', Bot]]),
                ].map(([tab, label, Icon]) => (
                  <Tab
                    key={tab}
                    value={tab}
                    className={`h-full min-w-0 px-xs border-b-2 flex items-center justify-center gap-xs font-body text-body transition-colors ${
                      (nonCoding ? 'interviewer' : sidebarTab) === tab ? 'border-primary text-ink' : 'border-transparent text-ink-muted hover:text-ink'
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
              active={sidebarTab === 'interviewer' || nonCoding}
              className="flex-1 flex flex-col min-h-0 overflow-hidden"
            >
              <InterviewerPanel iv={interviewerIv} />
            </TabPanel>
            {isCoding && (
              <TabPanel
                value="assistant"
                active={sidebarTab === 'assistant'}
                className="flex-1 flex flex-col min-h-0 overflow-hidden"
              >
                <CopilotPanel iv={copilotIv} />
              </TabPanel>
            )}
          </Tabs>
        </aside>
        </div>

        {isPaused && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-canvas/50 p-lg">
            <div
              ref={pauseDialogRef}
              role="dialog"
              aria-modal="true"
              aria-labelledby="paused-overlay-title"
              onKeyDown={handlePauseDialogKeyDown}
              className="w-full max-w-md rounded-xl border border-hairline bg-surface-raised p-xl shadow-soft-lg"
            >
              <h2 id="paused-overlay-title" className="font-display text-title-lg text-ink mb-sm">
                Interview paused
              </h2>
              <p className="font-body text-body text-ink-muted mb-lg text-pretty">
                Your {durationMinutes}-minute clock and microphone are paused. Your latest {savedWorkSummary}{' '}
                {iv.saveStatus === 'error' ? 'is backed up locally in this browser.' : 'was saved just now.'}
              </p>
              <div className="mb-lg flex items-center justify-between rounded-lg border border-hairline bg-canvas px-md py-sm">
                <div className="font-body text-caption text-ink-muted">
                  Time remaining:
                  <RemainingTimeValue
                    subscribeClock={iv.subscribeClock}
                    getRemainingSec={iv.getRemainingSec}
                    fallbackRemainingSec={iv.remainingSec}
                  />
                </div>
                <div className="font-body text-caption text-ink-muted">
                  Session status: <span className="font-semibold text-warning-ink ml-1">Paused</span>
                </div>
              </div>
              <div className="flex items-center justify-end gap-sm">
                <button
                  type="button"
                  disabled={pauseBusy}
                  onClick={() => setShowEndModal(true)}
                  className="px-md py-sm rounded-lg bg-surface-raised border border-hairline text-ink font-body text-body hover:bg-surface-overlay transition-colors disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface-raised"
                >
                  End &amp; Evaluate
                </button>
                <button
                  ref={resumeButtonRef}
                  type="button"
                  disabled={pauseBusy}
                  onClick={() => void iv.resumeSession?.()}
                  className="px-md py-sm rounded-lg bg-primary text-white font-body text-body hover:opacity-90 transition-opacity disabled:opacity-60 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-offset-2 focus:ring-offset-surface-raised"
                >
                  {pauseBusy ? 'Resuming…' : 'Resume interview'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        isOpen={showEndModal}
        onClose={handleCloseEndModal}
        onConfirm={() => void onConfirmEnd()}
        title={isWrapUp ? 'Interview complete' : 'End interview early?'}
        message={
          isWrapUp
            ? iv.wrapUpReason === 'time_expired'
              ? `Time is up. Submit your ${discussion ? 'scratchpad notes, whiteboard,' : behavioral ? 'story notes' : 'code'} and transcript to generate your debrief and rubric scores.`
              : `The interviewer has wrapped up this session. Submit your ${discussion ? 'scratchpad notes, whiteboard,' : behavioral ? 'story notes' : 'code'} and transcript to generate your debrief and rubric scores.`
            : `Your transcript will be evaluated. ${discussion ? 'Your scratchpad notes and whiteboard go with it.' : behavioral ? 'Your story notes go with it.' : 'Your current code and transcript will be evaluated.'}`
        }
        error={endError}
        destructive={!isWrapUp}
        loading={ending}
        cancelLabel="Cancel"
        confirmLabel={ending ? 'Ending…' : endError ? 'Retry End & Evaluate' : 'End & Evaluate'}
      />
    </div>
  )
}
