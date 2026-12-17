import { memo, useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { Activity, Hand, Loader2, Mic, Send } from 'lucide-react'
import FormField from '../../../shared/components/FormField'
import StatusBanner from '../../../shared/components/StatusBanner'
import Markdown from './Markdown'
import ScrollableRegion from '../../../shared/components/ScrollableRegion'

const STATUS_LABEL = { listening: 'Listening...', thinking: 'Thinking...', speaking: 'Speaking...' }
const noopSubscribe = () => () => {}
const getNullSnapshot = () => null

const StreamingInterviewerTurn = memo(function StreamingInterviewerTurn({
  subscribeTurnStream,
  getTurnStreamSnapshot,
  onStreamUpdate,
}) {
  const subscribe = subscribeTurnStream || noopSubscribe
  const getSnapshot =
    subscribeTurnStream && getTurnStreamSnapshot ? getTurnStreamSnapshot : getNullSnapshot
  const turn = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    if (turn) onStreamUpdate()
  }, [turn, onStreamUpdate])

  if (!turn) return null

  return (
    <div className="flex flex-col gap-xs">
      <div className="flex items-center justify-between gap-sm">
        <span className="font-body text-caption text-ink-muted">Interviewer</span>
        <span className="font-mono text-caption text-ink-muted tabular-nums">{turn.ts}</span>
      </div>
      <div className="bg-surface-raised border border-hairline rounded p-md">
        <Markdown text={turn.text} streaming />
      </div>
    </div>
  )
})

const InterviewerComposer = memo(function InterviewerComposer({
  subscribeDraft,
  getDraft,
  fallbackDraft = '',
  setDraft,
  send,
  activity,
  streaming,
  isLocked = false,
  lockReason = null,
}) {
  const subscribe = subscribeDraft || noopSubscribe
  const getSnapshot = useCallback(
    () => (subscribeDraft && getDraft ? getDraft() : fallbackDraft),
    [subscribeDraft, getDraft, fallbackDraft]
  )
  const draft = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  return (
    <form
      className="flex items-center gap-xs"
      onSubmit={(e) => {
        e.preventDefault()
        if (isLocked) return
        if (send(draft) === true) {
          setDraft('')
        }
      }}
    >
      <FormField
        label="Interview response"
        srOnlyLabel
        wrapperClassName="flex-1"
        type="text"
        value={draft}
        disabled={isLocked}
        onChange={(e) => {
          setDraft(e.target.value)
          activity()
        }}
        placeholder={
          lockReason === 'paused'
            ? 'Input locked while paused'
            : lockReason === 'wrap_up' || isLocked
              ? 'Interview complete — submit for evaluation'
              : streaming
                ? 'Type to queue a reply…'
                : 'Type your response...'
        }
        className="flex-1 rounded bg-canvas border border-control-border px-md py-xs font-body text-body text-ink placeholder:text-ink-subtle/60 hover:border-control-border-hover focus-visible:border-primary disabled:opacity-60 disabled:cursor-not-allowed"
      />
      <button
        type="submit"
        disabled={isLocked}
        aria-label="Send message"
        className="inline-flex items-center justify-center w-8 h-8 rounded bg-surface-raised border border-hairline text-ink hover:bg-surface-overlay transition-colors disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-surface-raised"
      >
        <Send size={16} aria-hidden="true" />
      </button>
    </form>
  )
})

const TranscriptTurn = memo(function TranscriptTurn({ turn }) {
  if (turn.role === 'interviewer') {
    return (
      <div className="flex flex-col gap-xs">
        <div className="flex items-center justify-between gap-sm">
          <span className="font-body text-caption text-ink-muted">Interviewer</span>
          <span className="font-mono text-caption text-ink-muted tabular-nums">{turn.ts}</span>
        </div>
        <div className="bg-surface-raised border border-hairline rounded p-md">
          <Markdown text={turn.text} />
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-xs items-end">
      <div className="flex items-center justify-between gap-sm w-full">
        <span className="font-mono text-caption text-ink-muted tabular-nums">{turn.ts}</span>
        <span className="font-body text-caption text-ink-muted">You</span>
      </div>
      <div className="bg-surface-raised border border-hairline rounded p-md max-w-[90%]">
        <Markdown text={turn.text} />
      </div>
    </div>
  )
})

const InterviewerPanel = memo(function InterviewerPanel({ iv }) {
  const feedRef = useRef(null)
  const scrollRafRef = useRef(null)
  const streaming = iv.presence === 'thinking'

  const scheduleScrollToBottom = useCallback(() => {
    if (scrollRafRef.current != null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      const el = feedRef.current
      if (el) el.scrollTop = el.scrollHeight
    })
  }, [])

  // keep the newest turn in view
  useEffect(() => {
    scheduleScrollToBottom()
  }, [iv.transcript, scheduleScrollToBottom])

  useEffect(() => {
    return () => {
      if (scrollRafRef.current != null) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    }
  }, [])

  const voiceStatus = iv.voiceStatus || (iv.listening ? 'recording' : 'idle')
  const voiceBusy = voiceStatus === 'starting' || voiceStatus === 'transcribing'
  const isLocked = Boolean(iv.interactionLocked ?? (iv.paused || iv.wrapUp || iv.ended))
  const lockReason = iv.lockReason ?? (iv.paused ? 'paused' : iv.wrapUp ? 'wrap_up' : null)
  const hardDisabled = isLocked
  const micDisabled = voiceBusy || hardDisabled

  const micButton =
    lockReason === 'paused'
      ? { label: 'Interview paused', Icon: Mic, spin: false, cls: 'text-ink-muted opacity-70 cursor-not-allowed' }
      : lockReason === 'wrap_up' || isLocked
        ? { label: 'Interview complete', Icon: Mic, spin: false, cls: 'text-ink-muted opacity-70 cursor-not-allowed' }
        : voiceStatus === 'starting'
        ? { label: 'Requesting mic…', Icon: Loader2, spin: true, cls: 'text-ink-muted opacity-70 cursor-not-allowed' }
        : voiceStatus === 'transcribing'
          ? { label: 'Transcribing…', Icon: Loader2, spin: true, cls: 'text-ink-muted opacity-70 cursor-not-allowed' }
          : voiceStatus === 'recording' || iv.listening
            ? { label: 'Listening… tap to stop', Icon: Activity, spin: false, cls: 'border-interactive-purple/60 text-interactive-purple' }
            : iv.presence === 'thinking'
              ? { label: 'Click to Interrupt', Icon: Hand, spin: false, cls: 'border-warning/60 text-warning-ink' }
              : iv.presence === 'speaking'
                ? { label: 'Interrupt', Icon: Hand, spin: false, cls: 'border-warning/60 text-warning-ink' }
                : iv.micOn
                  ? { label: 'Tap to Talk', Icon: Mic, spin: false, cls: 'border-interactive-purple/60 text-interactive-purple' }
                  : { label: 'Enable Mic — or type below', Icon: Mic, spin: false, cls: '' }
  const MicIcon = micButton.Icon

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Compact presence strip — thinking reads as a typing-indicator line
          instead of a tall status bar. Decorative motion is aria-hidden; the
          word label carries the meaning for assistive tech. */}
      <div className="h-10 shrink-0 border-b border-hairline bg-surface-raised flex items-center gap-sm px-lg">
        <span
          aria-hidden="true"
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${
            iv.presence === 'speaking'
              ? 'bg-primary'
              : iv.presence === 'thinking'
                ? 'bg-warning'
                : iv.listening
                  ? 'bg-interactive-purple'
                  : 'bg-ink-subtle'
          }`}
        />
        <span role="status" className="font-body text-caption text-ink-muted">{STATUS_LABEL[iv.presence]}</span>
        {iv.presence === 'thinking' && (
          <span className="ml-auto inline-flex items-center gap-[3px]" aria-hidden="true">
            <span className="w-1 h-1 rounded-full bg-primary typing-dot" />
            <span className="w-1 h-1 rounded-full bg-primary typing-dot" />
            <span className="w-1 h-1 rounded-full bg-primary typing-dot" />
          </span>
        )}
        {iv.presence === 'speaking' && (
          <span className="ml-auto inline-flex items-center gap-[3px] h-4" aria-hidden="true">
            <span className="w-0.5 h-2 bg-primary rounded-full wave-bar" />
            <span className="w-0.5 h-3.5 bg-primary rounded-full wave-bar" />
            <span className="w-0.5 h-2.5 bg-primary rounded-full wave-bar" />
            <span className="w-0.5 h-4 bg-primary rounded-full wave-bar" />
            <span className="w-0.5 h-2 bg-primary rounded-full wave-bar" />
          </span>
        )}
      </div>

      {/* Transcript feed — passive (not a live region): token deltas would
          spam assistive tech; completed replies are announced centrally or
          spoken via synthesis instead. */}
      <ScrollableRegion
        ref={feedRef}
        label="Interviewer transcript"
        onScroll={iv.activity}
        className="flex-1 min-h-0 overflow-y-auto p-lg flex flex-col gap-md"
      >
        {iv.notice && (
          <StatusBanner
            tone="warning"
            unstyled
            className="border border-warning/40 bg-warning/10 rounded p-md font-body text-body text-ink text-pretty"
          >
            {iv.notice}
          </StatusBanner>
        )}
        {iv.transcript.map((turn) => (
          <TranscriptTurn key={turn.id} turn={turn} />
        ))}
        <StreamingInterviewerTurn
          subscribeTurnStream={iv.subscribeTurnStream}
          getTurnStreamSnapshot={iv.getTurnStreamSnapshot}
          onStreamUpdate={scheduleScrollToBottom}
        />
      </ScrollableRegion>

      {/* Input footer — typing is never lost: replies sent mid-stream are
          queued and flushed by the hook as soon as the turn completes. */}
      <div className="shrink-0 border-t border-hairline bg-surface-raised p-md flex flex-col gap-sm">
        {iv.queuedCount > 0 && (
          <p role="status" className="font-body text-caption text-interactive-purple px-xs">
            {iv.queuedCount} queued — sends next
          </p>
        )}
        {iv.interim && (
          <p role="status" className="font-body text-body text-ink-muted italic truncate px-xs">
            “{iv.interim}”
          </p>
        )}
        <button
          type="button"
          disabled={hardDisabled}
          onClick={() => {
            if (micDisabled) return
            iv.toggleMic()
          }}
          aria-disabled={micDisabled}
          aria-busy={voiceBusy}
          aria-pressed={!micDisabled && (voiceStatus === 'recording' || iv.listening)}
          className={`w-full inline-flex items-center justify-center gap-sm px-md py-sm rounded bg-canvas border border-hairline font-body text-body transition-colors disabled:cursor-not-allowed aria-disabled:cursor-not-allowed ${micButton.cls}`}
        >
          <MicIcon size={18} className={micButton.spin ? 'animate-spin shrink-0' : 'shrink-0'} aria-hidden="true" />
          <span>{micButton.label}</span>
        </button>
        <InterviewerComposer
          subscribeDraft={iv.subscribeDraft}
          getDraft={iv.getDraft}
          fallbackDraft={iv.draft ?? ''}
          setDraft={iv.setDraft}
          send={iv.send}
          activity={iv.activity}
          streaming={streaming}
          isLocked={isLocked}
          lockReason={lockReason}
        />
      </div>
    </div>
  )
})

export default InterviewerPanel
