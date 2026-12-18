import { forwardRef } from 'react'

const VARIANT_CLASSES = {
  page: 'app-page-title',
  section: 'app-section-title',
  card: 'font-display text-title text-ink',
  subsection: 'font-bold text-ink',
}

/**
 * Thin semantic heading primitive that pairs an explicit HTML heading level
 * (h1-h6) with optional shared typography variants. Keeps semantic levels
 * directly readable in JSX without context indirection.
 */
const Heading = forwardRef(function Heading(
  { level, variant, className = '', children, ...props },
  ref
) {
  if (!Number.isInteger(level) || level < 1 || level > 6) {
    throw new RangeError(`Heading requires an integer level from 1 to 6; received ${String(level)}`)
  }
  if (variant === 'section' && level >= 3) {
    throw new RangeError(
      'Heading variant="section" is reserved for level 2 page sections; use a lower-level variant for nested headings.'
    )
  }

  const Tag = `h${level}`
  const variantClass = variant ? VARIANT_CLASSES[variant] || '' : ''
  const combinedClassName = [variantClass, className].filter(Boolean).join(' ') || undefined

  return (
    <Tag ref={ref} className={combinedClassName} {...props}>
      {children}
    </Tag>
  )
})

Heading.displayName = 'Heading'

export { VARIANT_CLASSES as HEADING_VARIANT_CLASSES }
export default Heading
