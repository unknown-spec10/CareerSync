import { Fragment, useMemo } from 'react'
import Heading from '../../../shared/components/Heading'

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'ul',
  'ol',
  'li',
  'strong',
  'em',
  'b',
  'i',
  'a',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
])
const DROPPED_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'noscript',
  'template',
  'svg',
  'math',
  'head',
  'meta',
  'link',
  'form',
  'input',
  'button',
  'textarea',
  'select',
])
const TABLE_CONTAINER_TAGS = new Set(['table', 'thead', 'tbody', 'tfoot', 'tr'])
const VALID_TH_SCOPES = new Set(['col', 'row', 'colgroup', 'rowgroup'])
const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

function sanitizeHref(rawHref) {
  if (!rawHref) return null
  const trimmed = String(rawHref).trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (!SAFE_URL_PROTOCOLS.has(parsed.protocol)) return null
    return parsed.href
  } catch {
    return null
  }
}

function parsePositiveSpan(rawValue) {
  if (rawValue == null) return undefined
  const trimmed = String(rawValue).trim()
  if (!/^\d+$/.test(trimmed) || trimmed.length > 4) return undefined
  const parsed = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 1000 ? parsed : undefined
}

function parseThScope(rawValue) {
  if (!rawValue) return undefined
  const normalized = String(rawValue).trim().toLowerCase()
  return VALID_TH_SCOPES.has(normalized) ? normalized : undefined
}

function findMinHeadingLevel(root) {
  let minLevel = Infinity
  const visit = (node) => {
    if (!node || node.nodeType !== 1) return
    const tag = node.tagName.toLowerCase()
    if (DROPPED_SUBTREE_TAGS.has(tag)) return
    if (HEADING_TAGS.has(tag)) {
      const level = Number(tag.slice(1))
      if (level < minLevel) minLevel = level
    }
    for (const child of node.childNodes) {
      visit(child)
    }
  }
  visit(root)
  return Number.isFinite(minLevel) ? minLevel : null
}

function extractCaptionText(tableNode) {
  for (const child of tableNode.childNodes) {
    if (child.nodeType === 1 && child.tagName.toLowerCase() === 'caption') {
      const text = (child.textContent || '').replace(/\s+/g, ' ').trim()
      if (text) return text
    }
  }
  return ''
}

function renderChildNodes(parentNode, keyPrefix, minHeadingLevel, baseHeadingLevel, dropWhitespaceText = false) {
  const rendered = []
  let idx = 0
  for (const child of parentNode.childNodes) {
    const key = `${keyPrefix}-${idx}`
    idx += 1
    if (child.nodeType === 3) {
      const text = child.nodeValue
      if (!text) continue
      if (dropWhitespaceText && !text.trim()) continue
      rendered.push(text)
      continue
    }
    const element = renderElementNode(child, key, minHeadingLevel, baseHeadingLevel)
    if (element != null) rendered.push(element)
  }
  return rendered
}

function renderElementNode(node, key, minHeadingLevel, baseHeadingLevel) {
  if (!node || node.nodeType !== 1) return null
  const tag = node.tagName.toLowerCase()
  if (DROPPED_SUBTREE_TAGS.has(tag)) return null

  const dropWhitespaceText = TABLE_CONTAINER_TAGS.has(tag)
  const children = tag === 'br'
    ? null
    : renderChildNodes(node, key, minHeadingLevel, baseHeadingLevel, dropWhitespaceText)

  if (!ALLOWED_TAGS.has(tag)) {
    return children && children.length > 0 ? <Fragment key={key}>{children}</Fragment> : null
  }

  if (HEADING_TAGS.has(tag)) {
    const rawLevel = Number(tag.slice(1))
    const depth = minHeadingLevel == null ? 0 : Math.max(0, rawLevel - minHeadingLevel)
    const mappedLevel = Math.min(6, Math.max(1, baseHeadingLevel + depth))
    const headingClass = depth === 0
      ? 'text-body-lg font-semibold text-ink pt-1'
      : depth === 1
        ? 'text-body font-semibold text-ink'
        : 'text-sm font-semibold text-ink'
    return (
      <Heading key={key} level={mappedLevel} className={headingClass}>
        {children}
      </Heading>
    )
  }

  if (tag === 'a') {
    const safeHref = sanitizeHref(node.getAttribute('href'))
    if (!safeHref) {
      return children && children.length > 0 ? <Fragment key={key}>{children}</Fragment> : null
    }
    const title = node.getAttribute('title') || undefined
    const isMailto = safeHref.startsWith('mailto:')
    return (
      <a
        key={key}
        href={safeHref}
        title={title}
        rel="noopener noreferrer"
        target={isMailto ? undefined : '_blank'}
        className="font-medium text-primary-600 underline dark:text-primary-400"
      >
        {children}
      </a>
    )
  }

  if (tag === 'table') {
    const captionText = extractCaptionText(node)
    return (
      <div
        key={key}
        className="overflow-x-auto rounded-card border border-hairline"
        tabIndex={0}
        role="region"
        aria-label={captionText || 'Job details table'}
      >
        <table className="min-w-full border-collapse text-left text-caption text-ink-muted">
          {children}
        </table>
      </div>
    )
  }

  if (tag === 'caption') {
    return (
      <caption
        key={key}
        className="border-b border-hairline bg-surface-sunken px-3 py-2 text-left text-caption font-semibold text-ink"
      >
        {children}
      </caption>
    )
  }

  if (tag === 'thead') {
    return (
      <thead key={key} className="bg-surface-sunken text-ink">
        {children}
      </thead>
    )
  }

  if (tag === 'tbody') {
    return (
      <tbody key={key} className="divide-y divide-hairline">
        {children}
      </tbody>
    )
  }

  if (tag === 'tfoot') {
    return (
      <tfoot key={key} className="border-t border-hairline bg-surface-sunken font-medium text-ink">
        {children}
      </tfoot>
    )
  }

  if (tag === 'tr') {
    return (
      <tr key={key} className="border-b border-hairline last:border-b-0">
        {children}
      </tr>
    )
  }

  if (tag === 'th') {
    return (
      <th
        key={key}
        scope={parseThScope(node.getAttribute('scope'))}
        colSpan={parsePositiveSpan(node.getAttribute('colspan'))}
        rowSpan={parsePositiveSpan(node.getAttribute('rowspan'))}
        className="border-r border-hairline px-3 py-2 align-top font-semibold text-ink last:border-r-0"
      >
        {children}
      </th>
    )
  }

  if (tag === 'td') {
    return (
      <td
        key={key}
        colSpan={parsePositiveSpan(node.getAttribute('colspan'))}
        rowSpan={parsePositiveSpan(node.getAttribute('rowspan'))}
        className="border-r border-hairline px-3 py-2 align-top text-ink-muted last:border-r-0"
      >
        {children}
      </td>
    )
  }

  if (tag === 'br') return <br key={key} />
  if (tag === 'p') return <p key={key} className="text-body text-ink-muted">{children}</p>
  if (tag === 'ul') return <ul key={key} className="list-disc space-y-1 pl-5 text-body text-ink-muted">{children}</ul>
  if (tag === 'ol') return <ol key={key} className="list-decimal space-y-1 pl-5 text-body text-ink-muted">{children}</ol>
  if (tag === 'li') return <li key={key} className="leading-relaxed">{children}</li>
  if (tag === 'strong' || tag === 'b') return <strong key={key} className="font-semibold text-ink">{children}</strong>
  if (tag === 'em' || tag === 'i') return <em key={key} className="italic">{children}</em>

  return null
}

/**
 * External ATS descriptions are sanitized server-side with nh3 and parsed here
 * via DOMParser into an explicit React allowlist tree. Headings are remapped
 * relative to `baseHeadingLevel` through the shared `Heading` primitive so
 * external HTML preserves sequential heading order inside pages and modals.
 */
export default function SanitizedJobHtml({ html, className = '', baseHeadingLevel = 3 }) {
  const normalizedBaseHeadingLevel = Number.isFinite(baseHeadingLevel)
    ? Math.min(6, Math.max(1, Math.trunc(baseHeadingLevel)))
    : 3

  const content = useMemo(() => {
    if (!html || typeof DOMParser === 'undefined') return null
    const doc = new DOMParser().parseFromString(String(html), 'text/html')
    if (!doc?.body) return null
    const minHeadingLevel = findMinHeadingLevel(doc.body)
    return renderChildNodes(doc.body, 'node', minHeadingLevel, normalizedBaseHeadingLevel)
  }, [html, normalizedBaseHeadingLevel])

  if (!content || content.length === 0) return null

  return (
    <div className={`space-y-3 ${className}`.trim()}>
      {content}
    </div>
  )
}
