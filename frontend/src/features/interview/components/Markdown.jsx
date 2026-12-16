import { Children, isValidElement, memo, useMemo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy } from 'lucide-react'

/** Markdown for chat bubbles. Raw HTML is not rendered by react-markdown
 *  (no rehype-raw), so model output can't inject markup. Fenced code blocks
 *  get a language label and an optional Copy button (the copilot audit
 *  signal flows through onCopy). */

const REMARK_PLUGINS = [remarkGfm]

function CopyButton({ code, onCopy }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      onClick={() => {
        onCopy(code)
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      }}
      className="inline-flex items-center gap-xs px-sm py-0.5 rounded-sm bg-surface-raised text-ink text-caption hover:bg-surface-overlay transition-colors"
    >
      {copied ? (
        <Check size={13} aria-hidden="true" />
      ) : (
        <Copy size={13} aria-hidden="true" />
      )}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  )
}

const Markdown = memo(function Markdown({ text, onCopy }) {
  const components = useMemo(
    () => ({
      pre: ({ children }) => {
        const child = Children.toArray(children).find(isValidElement)
        const code = (
          child ? String(child.props.children ?? '') : String(children ?? '')
        ).replace(/\n$/, '')
        const lang =
          /language-(\w+)/.exec(child?.props.className ?? '')?.[1] ?? 'text'
        return (
          <div className="bg-canvas border border-hairline rounded overflow-hidden mt-sm">
            <div className="px-sm py-xs border-b border-hairline flex items-center justify-between">
              <span className="font-mono text-caption text-ink-muted">
                {lang}
              </span>
              {onCopy && <CopyButton code={code} onCopy={onCopy} />}
            </div>
            <pre>{child ?? children}</pre>
          </div>
        )
      },
    }),
    [onCopy],
  )

  return (
    <div className="chat-md">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})

export default Markdown
