import { memo, useCallback } from 'react'

/**
 * Discussion-mode workspace: a plain notes pane instead of the editor.
 *
 * Discussion sessions never load Monaco — the whole point of the mode is that
 * there is nothing to compile. The textarea shares the editor's plumbing: its
 * value lands in the same 20-second CODE_SNAPSHOT event (`language: "notes"`),
 * so the interviewer's Notepad and the debrief read it exactly like code.
 */
const DISCUSSION_PLACEHOLDER = `Requirements
- who uses it, scale, latency, what is out of scope

Components and data flow
- ...

Data model and APIs
- ...

Trade-offs and failure modes
- ...`

const BEHAVIORAL_PLACEHOLDER = `Situation
- team, context, stakes, and constraints

Task
- what you were specifically responsible for

Action
- concrete steps you personally took, trade-offs, and stakeholder alignment

Result & reflection
- measurable impact and what you would do differently next time`

const ScratchpadPane = memo(function ScratchpadPane({
  code,
  onChange,
  disabled = false,
  mode = 'discussion',
}) {
  const handleChange = useCallback((event) => onChange(event.target.value), [onChange])
  const isBehavioral = mode === 'behavioral'

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <div className="flex shrink-0 items-center justify-between gap-md border-b border-hairline bg-surface-raised px-md py-1.5">
        <label
          htmlFor="interview-scratchpad"
          className="text-overline uppercase tracking-[0.12em] text-ink-subtle"
        >
          {isBehavioral ? 'STAR Scratchpad' : 'Scratchpad'}
        </label>
        <span className="text-caption text-ink-muted">Saved to the interviewer's notes every 20 s</span>
      </div>
      <textarea
        id="interview-scratchpad"
        aria-label={isBehavioral ? 'Story notes' : 'Design notes'}
        value={code}
        onChange={handleChange}
        disabled={disabled}
        placeholder={isBehavioral ? BEHAVIORAL_PLACEHOLDER : DISCUSSION_PLACEHOLDER}
        spellCheck={false}
        className="min-h-0 flex-1 resize-none border-0 bg-canvas p-md font-mono text-body leading-relaxed text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary placeholder:text-ink-subtle disabled:opacity-60"
      />
    </div>
  )
})

export default ScratchpadPane
