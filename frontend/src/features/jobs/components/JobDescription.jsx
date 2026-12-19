import { Fragment, memo, useMemo } from 'react'
import Heading from '../../../shared/components/Heading'
import * as markdownLite from '../../../shared/utils/markdownLite'

const PARSE_OPTIONS = {
  blockquotes: true,
  literalFences: true,
  parenthesizedOrderedLists: true,
}

const INLINE_OPTIONS = { links: true }

// Preview cards clamp body text to 3-4 lines (~240-320 visible characters).
// Bounding both the raw source passed to parseBlocks and the flattened body
// buffer passed to tokenizeInline ensures long descriptions from any caller
// (e.g. recommendations) never trigger full-document parsing.
const PREVIEW_SOURCE_CHAR_BUDGET = 600
const PREVIEW_BODY_CHAR_BUDGET = 400

function slicePreviewText(value, maxChars) {
  const input = String(value ?? '')
  if (input.length <= maxChars) return input

  const window = input.slice(0, maxChars + 1)
  const wsIndex = window.search(/\s+\S*$/)
  let cut = wsIndex > 0 ? window.slice(0, wsIndex) : input.slice(0, maxChars)

  // Clean up incomplete inline markdown tokens created by slicing.
  cut = cut.replace(/\[([^\]]*)\]\([^)]*$/, '$1').replace(/\[([^\]]*)$/, '$1')
  if ((cut.match(/\*\*/g) || []).length % 2 === 1) {
    const idx = cut.lastIndexOf('**')
    cut = cut.slice(0, idx) + cut.slice(idx + 2)
  }
  if ((cut.match(/`/g) || []).length % 2 === 1) {
    const idx = cut.lastIndexOf('`')
    cut = cut.slice(0, idx) + cut.slice(idx + 1)
  }
  return cut.replace(/[\s#*`[(-]+$/, '')
}

function buildPreviewBody(bodyBlocks, maxChars) {
  let buffer = ''
  for (const block of bodyBlocks) {
    const pieces = block.type === 'list' ? block.items : [block.text]
    for (const rawPiece of pieces) {
      const piece = String(rawPiece ?? '').replace(/\s+/g, ' ').trim()
      if (!piece) continue
      buffer = buffer ? `${buffer} ${piece}` : piece
      if (buffer.length >= maxChars) {
        return slicePreviewText(buffer, maxChars)
      }
    }
  }
  return buffer
}

function renderInlineTokens(tokens, { allowLinks = true } = {}) {
  return tokens.map((token, i) => {
    if (token.type === 'bold') {
      return (
        <strong key={i} className="font-semibold text-ink">
          {renderInlineTokens(token.children, { allowLinks })}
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
      if (!allowLinks) {
        return <Fragment key={i}>{renderInlineTokens(token.children, { allowLinks: false })}</Fragment>
      }
      return (
        <a
          key={i}
          href={token.href}
          target="_blank"
          rel="noopener noreferrer"
          className="underline underline-offset-2 hover:text-ink"
        >
          {renderInlineTokens(token.children, { allowLinks })}
        </a>
      )
    }
    return token.text
  })
}

const JobDescription = memo(function JobDescription({
  children,
  preview = false,
  baseHeadingLevel = 3,
}) {
  const primaryHeadingLevel = Number.isFinite(baseHeadingLevel)
    ? Math.min(6, Math.max(1, Math.trunc(baseHeadingLevel)))
    : 3
  const secondaryHeadingLevel = Math.min(6, primaryHeadingLevel + 1)

  const blocks = useMemo(() => {
    const source = preview ? slicePreviewText(children, PREVIEW_SOURCE_CHAR_BUDGET) : children
    return markdownLite.parseBlocks(source, PARSE_OPTIONS)
  }, [children, preview])

  const primaryMarkdownThreshold = useMemo(() => {
    let minLevel = Infinity
    for (const block of blocks) {
      if (block.type === 'heading' && block.level < minLevel) {
        minLevel = block.level
      }
    }
    return Number.isFinite(minLevel) ? Math.max(2, minLevel) : 2
  }, [blocks])

  const renderText = (text, options) =>
    renderInlineTokens(markdownLite.tokenizeInline(text, INLINE_OPTIONS), options)

  if (preview) {
    if (blocks.length === 0) return null
    const firstIsHeading = blocks[0].type === 'heading'
    const headingText = firstIsHeading ? blocks[0].text : null
    const bodyBlocks = firstIsHeading ? blocks.slice(1) : blocks
    const bodyText = buildPreviewBody(bodyBlocks, PREVIEW_BODY_CHAR_BUDGET)

    return (
      <>
        {headingText && (
          <Heading
            level={primaryHeadingLevel}
            className="text-xs sm:text-sm font-semibold text-ink mb-1 truncate"
          >
            {renderText(headingText, { allowLinks: false })}
          </Heading>
        )}
        {bodyText && (
          <p className={`${headingText ? 'line-clamp-3' : 'line-clamp-4'} leading-relaxed text-inherit`}>
            {renderText(bodyText, { allowLinks: false })}
          </p>
        )}
      </>
    )
  }

  return (
    <>
      {blocks.map((block, index) => {
        if (block.type === 'heading') {
          const isPrimaryLevel = block.level <= primaryMarkdownThreshold
          const headingLevel = isPrimaryLevel ? primaryHeadingLevel : secondaryHeadingLevel
          const headingClass = block.level <= 2
            ? 'text-sm font-bold text-ink mb-2'
            : 'text-sm font-semibold text-ink mb-1.5'
          return (
            <Heading key={index} level={headingLevel} className={headingClass}>
              {renderText(block.text)}
            </Heading>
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
