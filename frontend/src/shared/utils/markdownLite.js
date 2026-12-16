// Zero-dependency lightweight markdown parser shared by Statement and
// JobDescription. Produces plain block and inline token structures so callers
// render React elements directly (no HTML strings, no dangerouslySetInnerHTML,
// and no react-markdown dependency in lightweight routes).

const HEADING_RE = /^(#{1,3})\s+(.*)$/
const LIST_ITEM_RE = /^[-*]\s+(.*)$/
const ORDERED_DOT_RE = /^\d+\.\s+(.*)$/
const ORDERED_DOT_OR_PAREN_RE = /^\d+[.)]\s+(.*)$/
const BLOCKQUOTE_RE = /^>\s?(.*)$/
const INDENTED_CONTINUATION_RE = /^\s{2,}/

// Inline constructs: `**bold**`, `` `code` ``, and optionally `[label](href)`.
// Only complete constructs match, so unbalanced `**`, `` ` ``, or `[` stay
// literal text. A fresh RegExp is constructed per call because bold and link
// labels recurse, and a shared global RegExp would have its lastIndex reset
// mid-loop.
const INLINE_BASIC_RE_SOURCE = /(?:\*\*([^*]+?)\*\*)|(?:`([^`\n]+)`)/.source
const INLINE_WITH_LINKS_RE_SOURCE =
  /(?:\*\*([^*]+?)\*\*)|(?:`([^`\n]+)`)|(?:\[([^\]]+)\]\(([^)\s]+)\))/.source

/**
 * Allowlists http:, https:, and root-relative paths (excluding protocol-relative
 * `//...` URLs). Returns the trimmed href or null when rejected.
 */
export function safeHref(href) {
  const trimmed = String(href || '').trim()
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed
  try {
    const url = new URL(trimmed)
    return url.protocol === 'http:' || url.protocol === 'https:'
      ? trimmed
      : null
  } catch {
    return null
  }
}

/**
 * Parses lightweight markdown text into structured blocks.
 *
 * Feature-specific rules are opt-in via explicit flags:
 * - `indentedListContinuation`: merge lines indented by 2+ spaces into the previous list item
 * - `blockquotes`: parse `>` lines into blockquote blocks
 * - `literalFences`: preserve ``` fenced blocks as literal `raw` blocks
 * - `parenthesizedOrderedLists`: accept `1) item` in addition to `1. item`
 */
export function parseBlocks(source, options = {}) {
  const {
    indentedListContinuation = false,
    blockquotes = false,
    literalFences = false,
    parenthesizedOrderedLists = false,
  } = options

  const orderedItemRe = parenthesizedOrderedLists
    ? ORDERED_DOT_OR_PAREN_RE
    : ORDERED_DOT_RE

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

  const lines = String(source ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()

    if (literalFences && (inFence || line.startsWith('```'))) {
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
      blocks.push({
        type: 'heading',
        level: heading[1].length,
        text: heading[2].trim(),
      })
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

    const orderedItem = orderedItemRe.exec(line)
    if (orderedItem) {
      flushParagraph()
      flushQuote()
      if (items.length > 0 && !itemsOrdered) flushList()
      itemsOrdered = true
      items.push(orderedItem[1].trim())
      continue
    }

    if (blockquotes) {
      const quote = BLOCKQUOTE_RE.exec(line)
      if (quote) {
        flushParagraph()
        flushList()
        quoteLines.push(quote[1].trim())
        continue
      }
    }

    if (
      indentedListContinuation &&
      items.length > 0 &&
      INDENTED_CONTINUATION_RE.test(rawLine)
    ) {
      items[items.length - 1] += ` ${line}`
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

function pushText(tokens, text) {
  if (!text) return
  const prev = tokens[tokens.length - 1]
  if (prev && prev.type === 'text') {
    prev.text += text
  } else {
    tokens.push({ type: 'text', text })
  }
}

/**
 * Tokenizes inline markdown-lite constructs (`**bold**`, `` `code` ``, and
 * optionally protocol-allowlisted `[label](href)` links).
 */
export function tokenizeInline(text, options = {}) {
  const { links = false } = options
  const input = String(text ?? '')
  if (!input) return []

  const tokens = []
  let last = 0
  const re = new RegExp(
    links ? INLINE_WITH_LINKS_RE_SOURCE : INLINE_BASIC_RE_SOURCE,
    'g',
  )

  let match
  // eslint-disable-next-line no-cond-assign
  while ((match = re.exec(input)) !== null) {
    if (match.index > last) {
      pushText(tokens, input.slice(last, match.index))
    }

    const [whole, bold, code, label, href] = match
    if (bold !== undefined) {
      tokens.push({ type: 'bold', children: tokenizeInline(bold, options) })
    } else if (code !== undefined) {
      tokens.push({ type: 'code', text: code })
    } else {
      const safe = safeHref(href)
      if (safe) {
        tokens.push({
          type: 'link',
          href: safe,
          children: tokenizeInline(label, options),
        })
      } else {
        pushText(tokens, whole)
      }
    }

    last = match.index + whole.length
    if (whole === '') re.lastIndex += 1
  }

  if (last < input.length) {
    pushText(tokens, input.slice(last))
  }

  return tokens
}
