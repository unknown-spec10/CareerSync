import { Children, isValidElement, memo, useEffect, useMemo, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Check, Copy } from 'lucide-react'
import Heading from '../../../shared/components/Heading'

/** Markdown for chat bubbles. Raw HTML is not rendered by react-markdown
 *  (no rehype-raw), so model output can't inject markup. Fenced code blocks
 *  get a language label and an optional Copy button (the copilot audit
 *  signal flows through onCopy). */

const REMARK_PLUGINS = [remarkGfm]
const OPEN_FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const CLOSE_FENCE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const BLANK_LINE_RE = /^[ \t]*$/

/** Split streaming Markdown into top-level blocks on blank lines outside
 *  fenced code blocks (``` and ~~~) so completed blocks stay memoized while
 *  only the active tail block is reparsed on each animation frame. */
export function splitMarkdownBlocks(text) {
  if (!text) return []
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let current = []
  let fenceChar = null
  let fenceLen = 0

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (fenceChar) {
      current.push(line)
      const closeMatch = CLOSE_FENCE_RE.exec(line)
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }

    if (BLANK_LINE_RE.test(line)) {
      if (current.length > 0) {
        blocks.push(current.join('\n'))
        current = []
      }
      continue
    }

    const openMatch = OPEN_FENCE_RE.exec(line)
    if (openMatch) {
      const marker = openMatch[1]
      const info = openMatch[2]
      if (marker[0] !== '`' || !info.includes('`')) {
        fenceChar = marker[0]
        fenceLen = marker.length
      }
    }
    current.push(line)
  }

  if (current.length > 0) {
    blocks.push(current.join('\n'))
  }
  return blocks
}

function CopyButton({ code, onCopy }) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef(null)

  useEffect(() => {
    return () => {
      if (timerRef.current != null) clearTimeout(timerRef.current)
    }
  }, [])

  return (
    <button
      type="button"
      onClick={() => {
        onCopy(code)
        setCopied(true)
        if (timerRef.current != null) clearTimeout(timerRef.current)
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          setCopied(false)
        }, 1500)
      }}
      className="inline-flex items-center gap-xs px-sm py-0.5 rounded-sm bg-surface-raised text-ink text-caption hover:bg-surface-overlay transition-colors"
    >
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      <span>{copied ? 'Copied' : 'Copy'}</span>
    </button>
  )
}

const MarkdownBlock = memo(function MarkdownBlock({ block, components }) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
      {block}
    </ReactMarkdown>
  )
})

const Markdown = memo(function Markdown({ text, onCopy, streaming = false, headingOffset = 0 }) {
  const components = useMemo(() => {
    const heading = (baseLevel) => {
      const level = Math.min(6, Math.max(1, baseLevel + headingOffset))
      return function MarkdownHeading({ node: _node, children, ...props }) {
        return (
          <Heading level={level} {...props}>
            {children}
          </Heading>
        )
      }
    }

    return {
      h1: heading(1),
      h2: heading(2),
      h3: heading(3),
      h4: heading(4),
      h5: heading(5),
      h6: heading(6),
      pre: ({ children }) => {
        const child = Children.toArray(children).find(isValidElement)
        const code = (child ? String(child.props.children ?? '') : String(children ?? '')).replace(/\n$/, '')
        const lang = /language-(\w+)/.exec(child?.props.className ?? '')?.[1] ?? 'text'
        return (
          <div className="bg-canvas border border-hairline rounded overflow-hidden mt-sm">
            <div className="px-sm py-xs border-b border-hairline flex items-center justify-between">
              <span className="font-mono text-caption text-ink-muted">{lang}</span>
              {onCopy && <CopyButton code={code} onCopy={onCopy} />}
            </div>
            <pre>{child ?? children}</pre>
          </div>
        )
      },
    }
  }, [onCopy, headingOffset])

  const blocks = useMemo(
    () => (streaming ? splitMarkdownBlocks(text) : null),
    [streaming, text]
  )

  return (
    <div className="chat-md">
      {streaming ? (
        blocks.map((block, idx) => (
          <MarkdownBlock key={idx} block={block} components={components} />
        ))
      ) : (
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
          {text}
        </ReactMarkdown>
      )}
    </div>
  )
})

export default Markdown
