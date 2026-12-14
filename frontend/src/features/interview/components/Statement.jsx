import { memo, useMemo } from 'react'

/**
 * Statement renderer: markdown-lite for statements from our own bank (no
 * dependency, no sanitizer surface).
 *
 * The bank writes headings, bold labels, inline code, bullet lists and
 * numbered lists with wrapped continuation lines. This parses those into
 * real elements and decorates the sections (accent bar, eyebrow, list
 * markers) so a scenario reads as a brief rather than a text blob. The leading
 * title heading is skipped: the workspace header already names the item.
 */

function Inline({ text }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith('**') && part.endsWith('**')) {
          return (
            <strong key={i} className="font-semibold text-ink">
              {part.slice(2, -2)}
            </strong>
          )
        }
        if (part.startsWith('`') && part.endsWith('`')) {
          return (
            <code
              key={i}
              className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[0.85em] text-ink"
            >
              {part.slice(1, -1)}
            </code>
          )
        }
        return <span key={i}>{part}</span>
      })}
    </>
  )
}

function parseBlocks(text) {
  const blocks = []
  let paragraph = []
  let list = null

  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push({ type: 'p', text: paragraph.join(' ') })
      paragraph = []
    }
  }
  const flushList = () => {
    if (list) {
      blocks.push(list)
      list = null
    }
  }

  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) {
      flushParagraph()
      flushList()
      continue
    }

    const heading = line.match(/^(#{1,3})\s+(.*)$/)
    if (heading) {
      flushParagraph()
      flushList()
      blocks.push({ type: `h${heading[1].length}`, text: heading[2] })
      continue
    }

    const bullet = line.match(/^[-*]\s+(.*)$/)
    if (bullet) {
      flushParagraph()
      if (!list || list.type !== 'ul') {
        flushList()
        list = { type: 'ul', items: [] }
      }
      list.items.push(bullet[1])
      continue
    }

    const numbered = line.match(/^\d+\.\s+(.*)$/)
    if (numbered) {
      flushParagraph()
      if (!list || list.type !== 'ol') {
        flushList()
        list = { type: 'ol', items: [] }
      }
      list.items.push(numbered[1])
      continue
    }

    // An indented, non-marker line continues the previous list item: the bank
    // wraps long requirements inside a numbered list.
    if (list && /^\s{2,}/.test(raw) && list.items.length) {
      list.items[list.items.length - 1] += ` ${line}`
      continue
    }

    flushList()
    paragraph.push(line)
  }

  flushParagraph()
  flushList()
  return blocks
}

const HEADING_CLASS = {
  h2: 'mt-2 flex items-center gap-2.5 border-t border-hairline pt-4 font-display text-title font-bold tracking-[-0.02em] text-ink',
  h3: 'mt-1 font-display text-body font-bold text-ink',
}

const Statement = memo(function Statement({ text, label = 'Problem brief' }) {
  const blocks = useMemo(() => {
    const parsed = parseBlocks(text)
    // Every statement in the bank opens with its own title, which the workspace
    // header already shows; the pane leads with the eyebrow instead.
    const hideLead = parsed[0]?.type === 'h1' || parsed[0]?.type === 'h2'
    return hideLead ? parsed.slice(1) : parsed
  }, [text])

  return (
    <article className="mx-auto flex w-full max-w-[68ch] flex-col gap-4">
      <p className="eyebrow flex items-center gap-2">
        <span className="h-1.5 w-1.5 rounded-full bg-primary-500" aria-hidden="true" />
        {label}
      </p>

      {blocks.map((block, index) => {
        if (block.type === 'h1' || block.type === 'h2' || block.type === 'h3') {
          const Tag = block.type
          const className = HEADING_CLASS[block.type] || HEADING_CLASS.h3
          return (
            <Tag key={index} className={className}>
              {block.type !== 'h3' && (
                <span className="h-4 w-1 shrink-0 rounded-pill bg-primary-500" aria-hidden="true" />
              )}
              {block.text}
            </Tag>
          )
        }

        if (block.type === 'ul' || block.type === 'ol') {
          const ordered = block.type === 'ol'
          const ListTag = ordered ? 'ol' : 'ul'
          return (
            <ListTag key={index} className="flex flex-col gap-2">
              {block.items.map((item, itemIndex) => (
                <li
                  key={itemIndex}
                  className="relative pl-5 text-body leading-relaxed text-ink-muted"
                >
                  {ordered ? (
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-0 font-mono text-caption font-semibold text-primary-600 dark:text-primary-400"
                    >
                      {itemIndex + 1}.
                    </span>
                  ) : (
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-[0.6em] h-1.5 w-1.5 rounded-full bg-primary-400"
                    />
                  )}
                  <Inline text={item} />
                </li>
              ))}
            </ListTag>
          )
        }

        const intro = index === 0
        return (
          <p
            key={index}
            className={`text-body leading-relaxed ${intro ? 'text-ink' : 'text-ink-muted'}`}
          >
            <Inline text={block.text} />
          </p>
        )
      })}
    </article>
  )
})

export default Statement
