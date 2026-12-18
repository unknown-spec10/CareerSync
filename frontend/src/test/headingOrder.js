import { expect } from 'vitest'

/**
 * Collects all rendered HTML heading elements (h1-h6) in DOM order.
 */
export function getHeadingOutline(container) {
  const nodes = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6'))
  return nodes.map((node) => ({
    level: Number(node.tagName.slice(1)),
    tag: node.tagName.toLowerCase(),
    text: (node.textContent || '').replace(/\s+/g, ' ').trim(),
    element: node,
  }))
}

/**
 * Asserts WCAG 2.2 SC 1.3.1 / Technique G141 sequential heading hierarchy:
 * - Every heading satisfies `nextLevel <= prevLevel + 1` (no skipped levels).
 * - By default, requires at least one heading and requires the first heading to be h1.
 */
export function expectSequentialHeadings(
  container,
  { requireH1 = true, allowEmpty = false } = {}
) {
  const outline = getHeadingOutline(container)
  const summary = outline.map((h) => `${h.tag}("${h.text}")`).join(' -> ')

  if (!allowEmpty) {
    expect(outline.length, 'Expected at least one heading element').toBeGreaterThan(0)
  }

  if (requireH1 && outline.length > 0) {
    expect(
      outline[0].level,
      `Expected first heading to be h1, got outline: ${summary}`
    ).toBe(1)
  }

  for (let i = 1; i < outline.length; i += 1) {
    const prev = outline[i - 1]
    const next = outline[i]
    expect(
      next.level,
      `Skipped heading level from ${prev.tag}("${prev.text}") to ${next.tag}("${next.text}") in outline: ${summary}`
    ).toBeLessThanOrEqual(prev.level + 1)
  }

  return outline
}
