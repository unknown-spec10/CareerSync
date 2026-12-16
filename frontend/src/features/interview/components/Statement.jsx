import { memo, useMemo } from 'react'
import { parseBlocks, tokenizeInline } from '../../../shared/utils/markdownLite'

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

const PARSE_OPTIONS = { indentedListContinuation: true }
const INLINE_OPTIONS = { links: false }

function renderInlineTokens(tokens) {
  return tokens.map((token, i) => {
    if (token.type === 'bold') {
      return (
        <strong key={i} className="font-semibold text-ink">
          {renderInlineTokens(token.children)}
        </strong>
      )
    }
    if (token.type === 'code') {
      return (
        <code
          key={i}
          className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[0.85em] text-ink"
        >
          {token.text}
        </code>
      )
    }
    return token.text
  })
}

const HEADING_CLASS = {
  h2: 'mt-2 flex items-center gap-2.5 border-t border-hairline pt-4 font-display text-title font-bold tracking-[-0.02em] text-ink',
  h3: 'mt-1 font-display text-body font-bold text-ink',
}

const Statement = memo(function Statement({ text, label = 'Problem brief' }) {
  const blocks = useMemo(() => {
    const parsed = parseBlocks(text, PARSE_OPTIONS)
    // Every statement in the bank opens with its own title, which the workspace
    // header already shows; the pane leads with the eyebrow instead.
    const hideLead = parsed[0]?.type === 'heading' && parsed[0].level <= 2
    return hideLead ? parsed.slice(1) : parsed
  }, [text])

  return (
    <article className="mx-auto flex w-full max-w-[68ch] flex-col gap-4">
      <p className="eyebrow flex items-center gap-2">
        <span
          className="h-1.5 w-1.5 rounded-full bg-primary-500"
          aria-hidden="true"
        />
        {label}
      </p>

      {blocks.map((block, index) => {
        if (block.type === 'heading') {
          const tag = `h${block.level}`
          const Tag = tag
          const className = HEADING_CLASS[tag] || HEADING_CLASS.h3
          return (
            <Tag key={index} className={className}>
              {block.level !== 3 && (
                <span
                  className="h-4 w-1 shrink-0 rounded-pill bg-primary-500"
                  aria-hidden="true"
                />
              )}
              {block.text}
            </Tag>
          )
        }

        if (block.type === 'list') {
          const ordered = block.ordered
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
                  {renderInlineTokens(tokenizeInline(item, INLINE_OPTIONS))}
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
            {renderInlineTokens(tokenizeInline(block.text, INLINE_OPTIONS))}
          </p>
        )
      })}
    </article>
  )
})

export default Statement
