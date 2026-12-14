// The seeded job descriptions are markdown, but only a narrow slice of it:
// `#`-`###` headings, `**bold**` and `` `code` `` inline, links with safe
// hrefs, `- `/`* ` and ordered list items, `>` blockquotes, and
// blank-line-separated paragraphs (see `generate_job_description` in
// backend/scripts/seed_database.py, plus the constructs below that real
// postings use). Everything else — raw HTML, images, code fences, tables —
// is rendered as literal text.
//
// This is a parser that returns React elements, not a markdown engine: there is
// no HTML string anywhere, so there is no `dangerouslySetInnerHTML` and no
// sanitizer to get wrong. React escapes every text node, so `<script>` in a
// description can only ever be characters on the screen, and link hrefs are
// protocol-allowlisted (http/https or root-relative) before they can become
// an anchor.
//
// This is the only markdown renderer in the app: the full markdown engine
// (react-markdown + rehype-sanitize) was removed with its last consumer, so there
// is no `dangerouslySetInnerHTML` and no sanitizer to get wrong. This renderer is
// only for job descriptions and keeps their deliberately narrow shape.

const HEADING_RE = /^(#{1,3})\s+(.*)$/
const LIST_ITEM_RE = /^[-*]\s+(.*)$/
const ORDERED_ITEM_RE = /^\d+[.)]\s+(.*)$/
const BLOCKQUOTE_RE = /^>\s?(.*)$/

function parseBlocks(source) {
  const blocks = []
  let paragraph = []
  let items = []
  let itemsOrdered = false
  let quoteLines = []
  let fenceLines = []
  let inFence = false

  const flushParagraph = () => {
    if (paragraph.length === 0) return
    blocks.push({ type: 'paragraph', text: paragraph.join(' ') })
    paragraph = []
  }
  const flushList = () => {
    if (items.length === 0) return
    blocks.push({ type: 'list', ordered: itemsOrdered, items })
    items = []
    itemsOrdered = false
  }
  const flushQuote = () => {
    if (quoteLines.length === 0) return
    blocks.push({ type: 'blockquote', text: quoteLines.join(' ') })
    quoteLines = []
  }
  const flushAll = () => {
    flushParagraph()
    flushList()
    flushQuote()
  }

  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()

    // Fenced blocks stay literal text (no inline parsing inside ` ``` `), so
    // their contents can never accidentally form links/code spans.
    if (inFence || line.startsWith('```')) {
      if (line.startsWith('```')) {
        flushAll()
        if (inFence) {
          blocks.push({ type: 'raw', text: [...fenceLines, line].join('\n') })
          fenceLines = []
          inFence = false
        } else {
          inFence = true
          fenceLines = [line]
        }
        continue
      }
      fenceLines.push(rawLine)
      continue
    }

    if (line === '') {
      flushAll()
      continue
    }

    const heading = HEADING_RE.exec(line)
    if (heading) {
      flushAll()
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2].trim() })
      continue
    }

    const listItem = LIST_ITEM_RE.exec(line)
    if (listItem) {
      flushParagraph()
      flushQuote()
      if (itemsOrdered) flushList()
      itemsOrdered = false
      items.push(listItem[1].trim())
      continue
    }

    const orderedItem = ORDERED_ITEM_RE.exec(line)
    if (orderedItem) {
      flushParagraph()
      flushQuote()
      if (items.length > 0 && !itemsOrdered) flushList()
      itemsOrdered = true
      items.push(orderedItem[1].trim())
      continue
    }

    const quote = BLOCKQUOTE_RE.exec(line)
    if (quote) {
      flushParagraph()
      flushList()
      quoteLines.push(quote[1].trim())
      continue
    }

    flushList()
    flushQuote()
    paragraph.push(line)
  }

  if (inFence) {
    blocks.push({ type: 'raw', text: fenceLines.join('\n') })
  }
  flushAll()
  return blocks
}

// Inline constructs: `**bold**`, `` `code` `` and `[label](href)` links. The
// tokenizer only matches complete constructs, so an unbalanced `**` or an
// unclosed `[` stays literal text instead of swallowing the rest of the line.
// The regex is created per call: renderInline recurses for bold/link-label
// inners, and a shared global regex would have its lastIndex reset beneath
// the outer loop (an infinite re-match).
const INLINE_RE_SOURCE = /(?:\*\*([^*]+?)\*\*)|(?:`([^`\n]+)`)|(?:\[([^\]]+)\]\(([^)\s]+)\))/.source

function safeHref(href) {
  const trimmed = String(href || '').trim()
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed
  try {
    const url = new URL(trimmed)
    return url.protocol === 'http:' || url.protocol === 'https:' ? trimmed : null
  } catch {
    return null
  }
}

function renderInline(text, { allowLinks = true } = {}) {
  const parts = []
  let last = 0
  let key = 0
  const re = new RegExp(INLINE_RE_SOURCE, 'g')
  let match
  // eslint-disable-next-line no-cond-assign
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index))
    const [whole, bold, code, label, href] = match
    if (bold !== undefined) {
      parts.push(
        <strong key={key++} className="font-semibold text-ink">{renderInline(bold, { allowLinks })}</strong>
      )
    } else if (code !== undefined) {
      parts.push(
        <code key={key++} className="font-mono text-[0.9em] bg-surface-sunken rounded px-1">{code}</code>
      )
    } else {
      const safe = allowLinks ? safeHref(href) : null
      if (safe) {
        parts.push(
          <a
            key={key++}
            href={safe}
            target="_blank"
            rel="noopener noreferrer"
            className="underline underline-offset-2 hover:text-ink"
          >
            {renderInline(label, { allowLinks })}
          </a>
        )
      } else if (!allowLinks && safeHref(href)) {
        parts.push(renderInline(label, { allowLinks: false }))
      } else {
        // Unsafe or unparsable href: the whole construct stays literal text.
        parts.push(whole)
      }
    }
    last = match.index + whole.length
    if (whole === '') re.lastIndex += 1
  }
  if (last < text.length) parts.push(text.slice(last))
  return parts.length > 0 ? parts : text
}

export default function JobDescription({ children, preview = false }) {
  const blocks = parseBlocks(children)

  if (preview) {
    if (blocks.length === 0) return null
    const firstIsHeading = blocks[0].type === 'heading'
    const headingText = firstIsHeading ? blocks[0].text : null
    const bodyBlocks = firstIsHeading ? blocks.slice(1) : blocks
    const bodyText = bodyBlocks
      .map((block) => (block.type === 'list' ? block.items.join(' ') : block.text))
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()

    return (
      <>
        {headingText && (
          <h4 className="text-xs sm:text-sm font-semibold text-ink mb-1 truncate">
            {renderInline(headingText, { allowLinks: false })}
          </h4>
        )}
        {bodyText && (
          <p className={`${headingText ? 'line-clamp-3' : 'line-clamp-4'} leading-relaxed text-inherit`}>
            {renderInline(bodyText, { allowLinks: false })}
          </p>
        )}
      </>
    )
  }

  return (
    <>
      {blocks.map((block, index) => {
        if (block.type === 'heading') {
          return block.level <= 2 ? (
            <h2 key={index} className="text-sm font-bold text-ink mb-2">{renderInline(block.text)}</h2>
          ) : (
            <h3 key={index} className="text-sm font-semibold text-ink mb-1.5">{renderInline(block.text)}</h3>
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
                <li key={itemIndex} className="leading-relaxed pl-1">{renderInline(item)}</li>
              ))}
            </ListTag>
          )
        }

        if (block.type === 'blockquote') {
          return (
            <blockquote key={index} className="border-l-2 border-hairline pl-3 mb-2 text-ink-muted">
              {renderInline(block.text)}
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
            {renderInline(block.text)}
          </p>
        )
      })}
    </>
  )
}
