import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render } from '@testing-library/react'
import JobDescription from './JobDescription'

// The shape `generate_job_description` seeds in backend/scripts/seed_database.py:
// `###` headings, `**bold**` inline, `- ` list items, blank-line paragraphs, and
// nothing else. A census of the 20 seeded rows found 0 links, 0 code, 0 tables
// and 0 raw HTML.
const SEEDED = `### Role Overview
We are looking for a highly skilled and motivated **Backend Developer** to join our engineering division at Acme. In this role, you will be part of the **Payments** team, working on high-throughput services.

### Key Responsibilities
- Architect, build, and maintain production-grade modules and systems within the **Payments** business unit.
- Write clean, testable, and documented code using industry best practices.

### Ideal Candidate Profile
- Solid understanding of **Software Engineering** engineering principles and modern software architectures.`

afterEach(() => {
  vi.restoreAllMocks()
})

describe('JobDescription', () => {
  it('renders the seeded constructs: headings, inline bold, list items and paragraphs', () => {
    const { container } = render(<JobDescription>{SEEDED}</JobDescription>)

    // `###` becomes an h3; the marker never reaches the DOM.
    const headings = Array.from(container.querySelectorAll('h2, h3'))
    expect(headings.map((heading) => heading.textContent)).toEqual([
      'Role Overview',
      'Key Responsibilities',
      'Ideal Candidate Profile',
    ])
    expect(headings.every((heading) => heading.tagName === 'H3')).toBe(true)
    expect(container.textContent).not.toContain('###')

    expect(container.querySelector('strong')?.textContent).toBe('Backend Developer')
    expect(container.textContent).not.toContain('**')

    // Two blocks of `- ` items become two lists, not one run-on list.
    const lists = Array.from(container.querySelectorAll('ul'))
    expect(lists).toHaveLength(2)
    const items = Array.from(container.querySelectorAll('ul > li')).map((li) => li.textContent)
    expect(items).toEqual([
      'Architect, build, and maintain production-grade modules and systems within the Payments business unit.',
      'Write clean, testable, and documented code using industry best practices.',
      'Solid understanding of Software Engineering engineering principles and modern software architectures.',
    ])

    // Bold is inline inside the list item and the paragraph, never a block.
    expect(container.querySelector('ul li strong')?.textContent).toBe('Payments')

    const paragraphs = Array.from(container.querySelectorAll('p'))
    expect(paragraphs).toHaveLength(1)
    expect(paragraphs[0].textContent).toBe(
      'We are looking for a highly skilled and motivated Backend Developer to join our engineering division at Acme. In this role, you will be part of the Payments team, working on high-throughput services.'
    )
    expect(paragraphs[0].querySelector('strong')).not.toBeNull()
  })

  it('maps `##` to h2 and keeps a wrapped paragraph on one line', () => {
    const { container } = render(
      <JobDescription>{'## About the team\nWe build **payment** rails, and\nwe run them in production.'}</JobDescription>
    )

    expect(container.querySelector('h2')?.textContent).toBe('About the team')
    expect(container.querySelector('h2')).not.toBeNull()
    expect(container.querySelector('p')?.textContent).toBe(
      'We build payment rails, and we run them in production.'
    )
  })

  it('shows raw HTML as text instead of creating elements from it', () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})

    const { container } = render(
      <JobDescription>
        {'### Danger\n\n<script>alert("xss")</script>\n\n<img src="https://evil.example/x.png" onerror="alert(1)">'}
      </JobDescription>
    )

    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[onerror]')).toBeNull()
    expect(alertSpy).not.toHaveBeenCalled()

    // Still readable, as characters: the description is not dropped either.
    expect(container.textContent).toContain('<script>alert("xss")</script>')
    expect(container.textContent).toContain('<img src="https://evil.example/x.png" onerror="alert(1)">')
  })

  it('renders safe links and inline code, and keeps fences and tables literal', () => {
    const { container } = render(
      <JobDescription>
        {'Apply at [our site](https://example.com/apply) or run `npm run dev`.\n\n```js\nconst x = 1\n```\n\n| a | b |'}
      </JobDescription>
    )

    const link = container.querySelector('a')
    expect(link?.getAttribute('href')).toBe('https://example.com/apply')
    expect(link?.getAttribute('target')).toBe('_blank')
    expect(link?.getAttribute('rel')).toContain('noopener')
    expect(link?.textContent).toBe('our site')
    expect(container.querySelector('code')?.textContent).toBe('npm run dev')
    expect(container.querySelector('pre')).toBeNull()
    expect(container.querySelector('table')).toBeNull()
    expect(container.textContent).toContain('const x = 1')
    expect(container.textContent).toContain('| a | b |')
  })

  it('does not linkify unsafe hrefs', () => {
    const { container } = render(
      <JobDescription>
        {'[click](javascript:alert(1)) and [file](data:text/html;base64,PHNjcmlwdD4) and [ok](/careers) and [x](//evil.example)'}
      </JobDescription>
    )

    const links = Array.from(container.querySelectorAll('a'))
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/careers'])
    expect(container.textContent).toContain('[click](javascript:alert(1))')
    expect(container.textContent).toContain('[x](//evil.example)')
  })

  it('renders ordered lists, blockquotes, star bullets and h1 headings', () => {
    const { container } = render(
      <JobDescription>
        {'# Overview\n\n1. First step\n2. Second **step**\n\n> A quoted note\n\n* star item\n* another'}
      </JobDescription>
    )

    expect(container.querySelector('h2')?.textContent).toBe('Overview')
    const ordered = Array.from(container.querySelectorAll('ol > li')).map((li) => li.textContent)
    expect(ordered).toEqual(['First step', 'Second step'])
    expect(container.querySelector('ol li strong')?.textContent).toBe('step')
    expect(container.querySelector('blockquote')?.textContent).toBe('A quoted note')
    const unordered = Array.from(container.querySelectorAll('ul > li')).map((li) => li.textContent)
    expect(unordered).toEqual(['star item', 'another'])
  })

  it('leaves an unbalanced ** as literal text', () => {
    const { container } = render(<JobDescription>{'A **dangling marker'}</JobDescription>)

    expect(container.querySelector('strong')).toBeNull()
    expect(container.textContent).toBe('A **dangling marker')
  })

  it('renders nothing for an empty description', () => {
    const { container } = render(<JobDescription>{''}</JobDescription>)

    expect(container.textContent).toBe('')
  })

  it('renders recursive inline markdown (bold inside link labels) without corrupting subsequent matches', () => {
    const { container } = render(
      <JobDescription>
        {'Check [**Apply** now](https://example.com/apply) and **also** visit [docs](https://example.com/docs).'}
      </JobDescription>
    )

    const links = Array.from(container.querySelectorAll('a'))
    expect(links).toHaveLength(2)
    expect(links[0].getAttribute('href')).toBe('https://example.com/apply')
    expect(links[0].querySelector('strong')?.textContent).toBe('Apply')
    expect(links[0].textContent).toBe('Apply now')
    expect(links[1].getAttribute('href')).toBe('https://example.com/docs')
    expect(links[1].textContent).toBe('docs')
    const strongs = Array.from(container.querySelectorAll('strong')).map((s) => s.textContent)
    expect(strongs).toEqual(['Apply', 'also'])
  })

  it('memoizes rendering when children are unchanged and updates when children change', () => {
    const matchAllSpy = vi.spyOn(String.prototype, 'matchAll')
    const { rerender, container } = render(<JobDescription>{SEEDED}</JobDescription>)

    expect(JobDescription.$$typeof).toBe(Symbol.for('react.memo'))
    const initialCalls = matchAllSpy.mock.calls.length
    expect(initialCalls).toBeGreaterThan(0)

    // Re-rendering with the exact same children skips re-parsing.
    rerender(<JobDescription>{SEEDED}</JobDescription>)
    expect(matchAllSpy.mock.calls.length).toBe(initialCalls)

    // Updating children re-parses and renders the new content.
    rerender(<JobDescription>{'Updated **description**'}</JobDescription>)
    expect(matchAllSpy.mock.calls.length).toBeGreaterThan(initialCalls)
    expect(container.querySelector('strong')?.textContent).toBe('description')
  })

  // The reason this renderer exists: react-markdown + rehype-sanitize +
  // hast-util-sanitize were a 124 kB / 38.5 kB gzip chunk. Both the chunk and the
  // SafeMarkdown wrapper are gone; JobDescription is the only markdown path left.
  it('keeps the job surfaces on JobDescription', () => {
    const surfaces = [
      'src/features/jobs/components/JobCard.jsx',
      'src/features/jobs/pages/JobsPage.jsx',
      'src/features/jobs/pages/JobDetailsPage.jsx',
    ]

    const offenders = surfaces.filter((file) =>
      fs.readFileSync(path.resolve(file), 'utf8').includes('SafeMarkdown')
    )
    expect(offenders, `These job surfaces import SafeMarkdown. Use JobDescription instead:\n\n${offenders.join('\n')}`).toEqual([])

    const missing = surfaces.filter((file) =>
      !fs.readFileSync(path.resolve(file), 'utf8').includes('import JobDescription from')
    )
    expect(missing, `These job surfaces no longer render a description through JobDescription:\n\n${missing.join('\n')}`).toEqual([])
  })
})
