import { memo, useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { AlertTriangle, Eye, Send, X } from 'lucide-react'
import FormField from '../../../shared/components/FormField'
import StatusBanner from '../../../shared/components/StatusBanner'
import Markdown from './Markdown'
import ScrollableRegion from '../../../shared/components/ScrollableRegion'

const noopSubscribe = () => () => {}
const getNullSnapshot = () => null

const StreamingCopilotTurn = memo(function StreamingCopilotTurn({
  subscribeCopilotStream,
  getCopilotStreamSnapshot,
  copySnippet,
  pendingTyping,
  onStreamUpdate,
}) {
  const subscribe = subscribeCopilotStream || noopSubscribe
  const getSnapshot =
    subscribeCopilotStream && getCopilotStreamSnapshot ? getCopilotStreamSnapshot : getNullSnapshot
  const msg = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const prompt = msg?.prompt ?? ''
  const handleCopy = useCallback((code) => copySnippet(prompt, code), [copySnippet, prompt])

  useEffect(() => {
    if (msg || pendingTyping) onStreamUpdate()
  }, [msg, pendingTyping, onStreamUpdate])

  if (msg) {
    return (
      <div className="bg-surface-raised border border-interactive-purple/30 rounded p-md flex flex-col gap-sm">
        <span className="font-body text-caption text-interactive-purple">AI Assistant</span>
        <Markdown text={msg.text} onCopy={handleCopy} streaming />
      </div>
    )
  }

  if (pendingTyping) {
    return (
      <div
        aria-hidden="true"
        className="bg-surface-raised border border-interactive-purple/30 rounded p-md flex items-center gap-xs w-fit"
      >
        <span className="w-1.5 h-1.5 rounded-full bg-interactive-purple typing-dot" />
        <span className="w-1.5 h-1.5 rounded-full bg-interactive-purple typing-dot" />
        <span className="w-1.5 h-1.5 rounded-full bg-interactive-purple typing-dot" />
      </div>
    )
  }

  return null
})

const CopilotMessage = memo(function CopilotMessage({ msg, copySnippet }) {
  const handleCopy = useCallback(
    (code) => copySnippet(msg.prompt ?? '', code),
    [copySnippet, msg.prompt]
  )

  if (msg.role === 'user') {
    return (
      <div className="bg-surface-raised border border-hairline rounded p-md">
        <span className="font-body text-caption text-ink-muted block mb-xs">You</span>
        <p className="font-body text-body text-ink text-pretty">{msg.text}</p>
      </div>
    )
  }

  return (
    <div className="bg-surface-raised border border-interactive-purple/30 rounded p-md flex flex-col gap-sm">
      <span className="font-body text-caption text-interactive-purple">AI Assistant</span>
      <Markdown text={msg.text} onCopy={handleCopy} />
    </div>
  )
})

const CopilotComposer = memo(function CopilotComposer({
  inputRef,
  subscribeCopilotDraft,
  getCopilotDraft,
  fallbackDraft = '',
  setCopilotDraft,
  askCopilot,
  activity,
  copilotBusy,
  isLocked = false,
  lockReason = null,
}) {
  const subscribe = subscribeCopilotDraft || noopSubscribe
  const getSnapshot = useCallback(
    () => (subscribeCopilotDraft && getCopilotDraft ? getCopilotDraft() : fallbackDraft),
    [subscribeCopilotDraft, getCopilotDraft, fallbackDraft]
  )
  const prompt = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const inputDisabled = Boolean(copilotBusy) || isLocked

  return (
    <div className="shrink-0 border-t border-hairline bg-surface-raised p-md">
      <form
        className="flex items-center gap-xs"
        onSubmit={(e) => {
          e.preventDefault()
          if (inputDisabled) return
          const result = askCopilot(prompt)
          if (result && typeof result.then === 'function') {
            void result.then((accepted) => {
              if (accepted === true) setCopilotDraft?.('')
            })
          } else if (result === true) {
            setCopilotDraft?.('')
          }
        }}
      >
        <FormField
          ref={inputRef}
          label="Prompt for AI Assistant"
          srOnlyLabel
          wrapperClassName="flex-1"
          type="text"
          value={prompt}
          onChange={(e) => {
            setCopilotDraft?.(e.target.value)
            activity()
          }}
          disabled={inputDisabled}
          placeholder={
            lockReason === 'paused'
              ? 'AI Assistant locked while paused'
              : lockReason === 'wrap_up' || isLocked
                ? 'Interview complete — submit for evaluation'
                : 'Ask AI Assistant about syntax or edge cases...'
          }
          className="flex-1 rounded bg-canvas border border-control-border px-md py-sm font-body text-body text-ink placeholder:text-ink-subtle/60 hover:border-control-border-hover focus-visible:border-interactive-purple disabled:opacity-60 disabled:cursor-not-allowed"
        />
        <button
          type="submit"
          disabled={inputDisabled}
          aria-label="Send prompt to AI Assistant"
          className="inline-flex items-center justify-center w-9 h-9 rounded bg-interactive-purple text-white hover:opacity-90 transition-opacity disabled:opacity-60 disabled:cursor-not-allowed"
        >
          <Send size={16} aria-hidden="true" />
        </button>
      </form>
    </div>
  )
})

const CopilotPanel = memo(function CopilotPanel({ iv }) {
  const panelRef = useRef(null)
  const promptInputRef = useRef(null)
  const threadRef = useRef(null)
  const scrollRafRef = useRef(null)
  // While a reply is pending, the last message is the candidate's prompt —
  // show a typing bubble until the first streamed token enters the stream store.
  const lastMsg = iv.copilot[iv.copilot.length - 1]
  const pendingTyping = Boolean(iv.copilotBusy && lastMsg?.role === 'user')

  const scheduleScrollToBottom = useCallback(() => {
    if (scrollRafRef.current != null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      const el = threadRef.current
      if (el) el.scrollTop = el.scrollHeight
    })
  }, [])

  useEffect(() => {
    scheduleScrollToBottom()
  }, [iv.copilot, pendingTyping, scheduleScrollToBottom])

  useEffect(() => {
    return () => {
      if (scrollRafRef.current != null) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    }
  }, [])

  const isLocked = Boolean(iv.interactionLocked ?? (iv.paused || iv.wrapUp || iv.ended))
  const lockReason = iv.lockReason ?? (iv.paused ? 'paused' : iv.wrapUp ? 'wrap_up' : null)
  const inputDisabled = Boolean(iv.copilotBusy) || isLocked

  const handleDismissNotice = () => {
    iv.setCopilotNotice?.('')
    if (!inputDisabled && promptInputRef.current) {
      promptInputRef.current.focus()
    } else {
      panelRef.current?.focus()
    }
  }

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      className="flex-1 flex flex-col min-h-0 overflow-hidden border-t-2 border-interactive-purple/40 bg-canvas"
    >
      <div className="shrink-0 px-lg py-sm border-b border-interactive-purple/25 bg-interactive-purple/10 flex items-center justify-between gap-sm">
        <span className="font-display text-title text-ink">AI Coding Assistant</span>
        <span
          role="status"
          className="inline-flex items-center gap-xs px-sm py-0.5 rounded-full bg-interactive-purple/15 border border-interactive-purple/40 text-interactive-purple font-body text-caption"
        >
          <Eye size={13} aria-hidden="true" />
          <span>Visible to Interviewer</span>
        </span>
      </div>

      <ScrollableRegion
        ref={threadRef}
        label="AI coding assistant messages"
        onScroll={iv.activity}
        className="flex-1 min-h-0 overflow-y-auto p-lg flex flex-col gap-md"
      >
        {iv.copilot.length === 0 && (
          <p className="font-body text-body text-ink-muted text-pretty">
            Ask about syntax, data structures, or edge cases. Every prompt and any code you copy is
            visible to the interviewer.
          </p>
        )}
        {iv.copilot.map((msg) => (
          <CopilotMessage key={msg.id} msg={msg} copySnippet={iv.copySnippet} />
        ))}
        <StreamingCopilotTurn
          subscribeCopilotStream={iv.subscribeCopilotStream}
          getCopilotStreamSnapshot={iv.getCopilotStreamSnapshot}
          copySnippet={iv.copySnippet}
          pendingTyping={pendingTyping}
          onStreamUpdate={scheduleScrollToBottom}
        />
      </ScrollableRegion>

      {iv.copilotNotice && (
        <StatusBanner
          tone="warning"
          unstyled
          className="shrink-0 border-t border-warning/40 bg-warning/10 px-md py-sm flex items-center justify-between gap-sm font-body text-body text-ink"
        >
          <div className="flex items-center gap-sm min-w-0">
            <AlertTriangle size={16} className="shrink-0 text-warning-ink" aria-hidden="true" />
            <span className="text-pretty">{iv.copilotNotice}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss warning"
            onClick={handleDismissNotice}
            className="shrink-0 inline-flex items-center justify-center w-6 h-6 rounded text-ink-muted hover:text-ink hover:bg-warning/20 transition-colors"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </StatusBanner>
      )}

      <CopilotComposer
        inputRef={promptInputRef}
        subscribeCopilotDraft={iv.subscribeCopilotDraft}
        getCopilotDraft={iv.getCopilotDraft}
        fallbackDraft={iv.copilotDraft ?? ''}
        setCopilotDraft={iv.setCopilotDraft}
        askCopilot={iv.askCopilot}
        activity={iv.activity}
        copilotBusy={iv.copilotBusy}
        isLocked={isLocked}
        lockReason={lockReason}
      />
    </div>
  )
})

export default CopilotPanel
