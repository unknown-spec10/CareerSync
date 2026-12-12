// The seeded job descriptions are markdown, but only a narrow slice of it:
// `###`/`##` headings, `**bold**` inline, `- ` unordered list items and
// blank-line-separated paragraphs (see `generate_job_description` in
// backend/scripts/seed_database.py). Everything else — raw HTML, links,
// images, code fences, tables — is rendered as literal text.
//
// This is a parser that returns React elements, not a markdown engine: there is
// no HTML string anywhere, so there is no `dangerouslySetInnerHTML` and no
// sanitizer to get wrong. React escapes every text node, so `<script>` in a
// description can only ever be characters on the screen.
//
// This is the only markdown renderer in the app: the full markdown engine
// (react-markdown + rehype-sanitize) was removed with its last consumer, so there
// is no `dangerouslySetInnerHTML` and no sanitizer to get wrong. This renderer is
// only for job descriptions and keeps their deliberately narrow shape.

const HEADING_RE = /^(#{2,3})\s+(.*)$/
const LIST_ITEM_RE = /^-\s+(.*)$/

function parseBlocks(source) {
  const blocks = []
  let paragraph = []
  let items = []

  const flushParagraph = () => {
    if (paragraph.length === 0) return
    blocks.push({ type: 'paragraph', text: paragraph.join(' ') })
    paragraph = []
  }
  const flushList = () => {
    if (items.length === 0) return
    blocks.push({ type: 'list', items })
    items = []
  }

  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()

    if (line === '') {
      flushParagraph()
      flushList()
      continue
    }

    const heading = HEADING_RE.exec(line)
    if (heading) {
      flushParagraph()
      flushList()
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2].trim() })
      continue
    }

    const listItem = LIST_ITEM_RE.exec(line)
    if (listItem) {
      flushParagraph()
      items.push(listItem[1].trim())
      continue
    }

    flushList()
    paragraph.push(line)
  }

  flushParagraph()
  flushList()
  return blocks
}

// `**bold**` is the only inline construct in the data. Splitting on the marker
// keeps this linear and leaves an unbalanced `**` as literal text instead of
// swallowing the rest of the line.
function renderInline(text) {
  const parts = text.split('**')
  if (parts.length % 2 === 0) return text

  return parts.map((part, index) =>
    index % 2 === 1 ? (
      <strong key={index} className="font-semibold text-ink">{part}</strong>
    ) : (
      part
    )
  )
}

export default function JobDescription({ children }) {
  const blocks = parseBlocks(children)

  return (
    <>
      {blocks.map((block, index) => {
        if (block.type === 'heading') {
          return block.level === 2 ? (
            <h2 key={index} className="text-sm font-bold text-ink mb-2">{renderInline(block.text)}</h2>
          ) : (
            <h3 key={index} className="text-sm font-semibold text-ink mb-1.5">{renderInline(block.text)}</h3>
          )
        }

        if (block.type === 'list') {
          return (
            <ul key={index} className="mb-2 ml-4 space-y-1 list-disc text-inherit">
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex} className="leading-relaxed pl-1">{renderInline(item)}</li>
              ))}
            </ul>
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
