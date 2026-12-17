import { memo, useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { AlertTriangle, Eye, Send, X } from 'lucide-react'
import FormField from '../../../shared/components/FormField'
import StatusBanner from '../../../shared/components/StatusBanner'
import Markdown from './Markdown'
import ScrollableRegion from '../../../shared/components/ScrollableRegion'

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

const noopSubscribe = () => () => {}

const CopilotComposer = memo(function CopilotComposer({
  inputRef,
  subscribeCopilotDraft,
  getCopilotDraft,
  fallbackDraft = '',
  setCopilotDraft,
  askCopilot,
  activity,
  copilotBusy,
}) {
  const subscribe = subscribeCopilotDraft || noopSubscribe
  const getSnapshot = useCallback(
    () => (subscribeCopilotDraft && getCopilotDraft ? getCopilotDraft() : fallbackDraft),
    [subscribeCopilotDraft, getCopilotDraft, fallbackDraft]
  )
  const prompt = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  return (
    <div className="shrink-0 border-t border-hairline bg-surface-raised p-md">
      <form
        className="flex items-center gap-xs"
        onSubmit={(e) => {
          e.preventDefault()
          void askCopilot(prompt)
          setCopilotDraft?.('')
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
          disabled={copilotBusy}
          placeholder="Ask AI Assistant about syntax or edge cases..."
          className="flex-1 rounded bg-canvas border border-control-border px-md py-sm font-body text-body text-ink placeholder:text-ink-subtle/60 hover:border-control-border-hover focus-visible:border-interactive-purple disabled:opacity-60"
        />
        <button
          type="submit"
          disabled={copilotBusy}
          aria-label="Send prompt to AI Assistant"
          className="inline-flex items-center justify-center w-9 h-9 rounded bg-interactive-purple text-white hover:opacity-90 transition-opacity disabled:opacity-60"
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
  // While a reply is pending, the last message is the candidate's prompt —
  // show a typing bubble until the first streamed token creates the reply.
  const lastMsg = iv.copilot[iv.copilot.length - 1]
  const typing = iv.copilotBusy && lastMsg?.role === 'user'

  useEffect(() => {
    const el = threadRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [iv.copilot, typing])

  const handleDismissNotice = () => {
    iv.setCopilotNotice?.('')
    if (!iv.copilotBusy && promptInputRef.current) {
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
        {typing && (
          <div
            aria-hidden="true"
            className="bg-surface-raised border border-interactive-purple/30 rounded p-md flex items-center gap-xs w-fit"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-interactive-purple typing-dot" />
            <span className="w-1.5 h-1.5 rounded-full bg-interactive-purple typing-dot" />
            <span className="w-1.5 h-1.5 rounded-full bg-interactive-purple typing-dot" />
          </div>
        )}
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
      />
    </div>
  )
})

export default CopilotPanel
