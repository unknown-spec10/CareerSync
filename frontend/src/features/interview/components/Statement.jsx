/** Minimal markdown-lite renderer for problem statements (headings, lists,
 *  bold, inline code) — no dependency, no sanitization surface (trusted text
 *  from our own problem bank). */

function Inline({ text }) {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return (
    <>
      {parts.map((part, i) => {
        if (part.startsWith('**') && part.endsWith('**'))
          return <strong key={i} className="text-ink font-medium">{part.slice(2, -2)}</strong>
        if (part.startsWith('`') && part.endsWith('`'))
          return (
            <code key={i} className="font-mono text-caption bg-surface-raised px-xs py-0.5 rounded text-ink">
              {part.slice(1, -1)}
            </code>
          )
        return <span key={i}>{part}</span>
      })}
    </>
  )
}

export default function Statement({ text }) {
  const blocks = text.split(/\n\n+/).map((b) => b.trim()).filter(Boolean)
  return (
    <div className="flex flex-col gap-lg">
      {blocks.map((block, i) => {
        if (block.startsWith('## ')) {
          return (
            <h2 key={i} className="font-display text-title-lg text-ink">
              {block.slice(3)}
            </h2>
          )
        }
        const lines = block.split('\n')
        const first = lines[0] ?? ''
        if (/^[-*] /.test(first) || /^\d+\. /.test(first)) {
          const ordered = /^\d+\. /.test(first)
          const items = lines.map((l) => l.replace(/^([-*]|\d+)\.\s*/, ''))
          const ListTag = ordered ? 'ol' : 'ul'
          return (
            <ListTag
              key={i}
              className={`${ordered ? 'list-decimal' : 'list-disc'} list-inside font-body text-body text-ink-muted flex flex-col gap-xs`}
            >
              {items.map((item, j) => (
                <li key={j}><Inline text={item} /></li>
              ))}
            </ListTag>
          )
        }
        return (
          <p key={i} className="font-body text-body text-ink-muted text-pretty">
            <Inline text={block.replace(/\n/g, ' ')} />
          </p>
        )
      })}
    </div>
  )
}
