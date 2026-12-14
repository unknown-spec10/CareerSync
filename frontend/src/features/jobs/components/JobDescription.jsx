import { memo, useMemo } from 'react'
import { parseBlocks, tokenizeInline } from '../../../shared/utils/markdownLite'

const PARSE_OPTIONS = {
  blockquotes: true,
  literalFences: true,
  parenthesizedOrderedLists: true,
}

const INLINE_OPTIONS = { links: true }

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
        <code key={i} className="font-mono text-[0.9em] bg-surface-sunken rounded px-1">
          {token.text}
        </code>
      )
    }
    if (token.type === 'link') {
      return (
        <a
          key={i}
          href={token.href}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2 hover:text-ink"
        >
          {renderInlineTokens(token.children)}
        </a>
      )
    }
    return token.text
  })
}

const JobDescription = memo(function JobDescription({ children }) {
  const blocks = useMemo(() => parseBlocks(children, PARSE_OPTIONS), [children])
  const renderText = (text) => renderInlineTokens(tokenizeInline(text, INLINE_OPTIONS))

  return (
    <>
      {blocks.map((block, index) => {
        if (block.type === 'heading') {
          return block.level <= 2 ? (
            <h2 key={index} className="text-sm font-bold text-ink mb-2">{renderText(block.text)}</h2>
          ) : (
            <h3 key={index} className="text-sm font-semibold text-ink mb-1.5">{renderText(block.text)}</h3>
          )
        }

        if (block.type === 'list') {
          const ListTag = block.ordered ? 'ol' : 'ul'
          const listClass = block.ordered
            ? 'mb-2 ml-4 space-y-1 list-decimal text-inherit'
            : 'mb-2 ml-4 space-y-1 list-disc text-inherit'
          return (
            <ListTag key={index} className={listClass}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex} className="leading-relaxed pl-1">{renderText(item)}</li>
              ))}
            </ListTag>
          )
        }

        if (block.type === 'blockquote') {
          return (
            <blockquote key={index} className="border-l-2 border-hairline pl-3 mb-2 text-ink-muted">
              {renderText(block.text)}
            </blockquote>
          )
        }

        if (block.type === 'raw') {
          return (
            <p key={index} className="mb-2 last:mb-0 leading-relaxed text-inherit whitespace-pre-wrap">
              {block.text}
            </p>
          )
        }

        return (
          <p key={index} className="mb-2 last:mb-0 leading-relaxed text-inherit">
            {renderText(block.text)}
          </p>
        )
      })}
    </>
  )
})

export default JobDescription
