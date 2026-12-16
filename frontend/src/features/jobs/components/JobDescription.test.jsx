import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render } from '@testing-library/react'
import * as markdownLite from '../../../shared/utils/markdownLite'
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

    expect(container.querySelector('strong')?.textContent).toBe(
      'Backend Developer',
    )
    expect(container.textContent).not.toContain('**')

    // Two blocks of `- ` items become two lists, not one run-on list.
    const lists = Array.from(container.querySelectorAll('ul'))
    expect(lists).toHaveLength(2)
    const items = Array.from(container.querySelectorAll('ul > li')).map(
      (li) => li.textContent,
    )
    expect(items).toEqual([
      'Architect, build, and maintain production-grade modules and systems within the Payments business unit.',
      'Write clean, testable, and documented code using industry best practices.',
      'Solid understanding of Software Engineering engineering principles and modern software architectures.',
    ])

    // Bold is inline inside the list item and the paragraph, never a block.
    expect(container.querySelector('ul li strong')?.textContent).toBe(
      'Payments',
    )

    const paragraphs = Array.from(container.querySelectorAll('p'))
    expect(paragraphs).toHaveLength(1)
    expect(paragraphs[0].textContent).toBe(
      'We are looking for a highly skilled and motivated Backend Developer to join our engineering division at Acme. In this role, you will be part of the Payments team, working on high-throughput services.',
    )
    expect(paragraphs[0].querySelector('strong')).not.toBeNull()
  })

  it('maps `##` to h2 and keeps a wrapped paragraph on one line', () => {
    const { container } = render(
      <JobDescription>
        {
          '## About the team\nWe build **payment** rails, and\nwe run them in production.'
        }
      </JobDescription>,
    )

    expect(container.querySelector('h2')?.textContent).toBe('About the team')
    expect(container.querySelector('h2')).not.toBeNull()
    expect(container.querySelector('p')?.textContent).toBe(
      'We build payment rails, and we run them in production.',
    )
  })

  it('shows raw HTML as text instead of creating elements from it', () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})

    const { container } = render(
      <JobDescription>
        {
          '### Danger\n\n<script>alert("xss")</script>\n\n<img src="https://evil.example/x.png" onerror="alert(1)">'
        }
      </JobDescription>,
    )

    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('[onerror]')).toBeNull()
    expect(alertSpy).not.toHaveBeenCalled()

    // Still readable, as characters: the description is not dropped either.
    expect(container.textContent).toContain('<script>alert("xss")</script>')
    expect(container.textContent).toContain(
      '<img src="https://evil.example/x.png" onerror="alert(1)">',
    )
  })

  it('renders safe links and inline code, and keeps fences and tables literal', () => {
    const { container } = render(
      <JobDescription>
        {
          'Apply at [our site](https://example.com/apply) or run `npm run dev`.\n\n```js\nconst x = 1\n```\n\n| a | b |'
        }
      </JobDescription>,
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
        {
          '[click](javascript:alert(1)) and [file](data:text/html;base64,PHNjcmlwdD4) and [ok](/careers) and [x](//evil.example)'
        }
      </JobDescription>,
    )

    const links = Array.from(container.querySelectorAll('a'))
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/careers'])
    expect(container.textContent).toContain('[click](javascript:alert(1))')
    expect(container.textContent).toContain('[x](//evil.example)')
  })

  it('renders ordered lists, blockquotes, star bullets and h1 headings', () => {
    const { container } = render(
      <JobDescription>
        {
          '# Overview\n\n1. First step\n2. Second **step**\n\n> A quoted note\n\n* star item\n* another'
        }
      </JobDescription>,
    )

    expect(container.querySelector('h2')?.textContent).toBe('Overview')
    const ordered = Array.from(container.querySelectorAll('ol > li')).map(
      (li) => li.textContent,
    )
    expect(ordered).toEqual(['First step', 'Second step'])
    expect(container.querySelector('ol li strong')?.textContent).toBe('step')
    expect(container.querySelector('blockquote')?.textContent).toBe(
      'A quoted note',
    )
    const unordered = Array.from(container.querySelectorAll('ul > li')).map(
      (li) => li.textContent,
    )
    expect(unordered).toEqual(['star item', 'another'])
  })

  it('leaves an unbalanced ** as literal text', () => {
    const { container } = render(
      <JobDescription>{'A **dangling marker'}</JobDescription>,
    )

    expect(container.querySelector('strong')).toBeNull()
    expect(container.textContent).toBe('A **dangling marker')
  })

  it('renders a single clamped preview block in preview mode without multi-block clipping', () => {
    const { container } = render(
      <JobDescription preview>{SEEDED}</JobDescription>,
    )

    const heading = container.querySelector('h4')
    expect(heading?.textContent).toBe('Role Overview')
    expect(heading?.className).toContain('truncate')

    const paragraphs = container.querySelectorAll('p')
    expect(paragraphs).toHaveLength(1)
    expect(paragraphs[0].className).toContain('line-clamp-3')
    expect(paragraphs[0].textContent).toContain('Backend Developer')
    expect(container.querySelector('ul')).toBeNull()
    expect(container.textContent).not.toContain('###')
    expect(container.textContent).not.toContain('**')

    const { container: noHeadingContainer } = render(
      <JobDescription preview>
        {'Plain intro with [a link](https://example.com) and **bold**.'}
      </JobDescription>,
    )
    expect(noHeadingContainer.querySelector('h4')).toBeNull()
    expect(noHeadingContainer.querySelector('p')?.className).toContain(
      'line-clamp-4',
    )
    expect(noHeadingContainer.querySelector('a')).toBeNull()
    expect(noHeadingContainer.textContent).toContain('a link')
    expect(noHeadingContainer.querySelector('strong')?.textContent).toBe('bold')
  })

  it('bounds block and inline parsed input length in preview mode for long descriptions', () => {
    const longDescription =
      '### Role Overview\n' +
      'We are looking for a **Senior Backend Engineer** to architect resilient services. ' +
      'Additional details about distributed systems, observability, and **cloud reliability** '.repeat(
        40,
      ) +
      'TAIL_MARKER_SHOULD_NOT_BE_PARSED'

    expect(longDescription.length).toBeGreaterThan(3000)

    const parseSpy = vi.spyOn(markdownLite, 'parseBlocks')
    const inlineSpy = vi.spyOn(markdownLite, 'tokenizeInline')

    const { container } = render(
      <JobDescription preview>{longDescription}</JobDescription>,
    )

    const heading = container.querySelector('h4')
    expect(heading?.textContent).toBe('Role Overview')
    expect(heading?.className).toContain('truncate')

    const paragraph = container.querySelector('p')
    expect(paragraph?.className).toContain('line-clamp-3')
    expect(paragraph?.textContent).toContain('Senior Backend Engineer')
    expect(container.textContent).not.toContain(
      'TAIL_MARKER_SHOULD_NOT_BE_PARSED',
    )
    expect(container.textContent).not.toContain('**')
    expect(container.textContent).not.toContain('###')

    // Verify both block parsing and inline tokenization received bounded inputs.
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(String(parseSpy.mock.calls[0][0]).length).toBeLessThanOrEqual(600)
    expect(inlineSpy).toHaveBeenCalled()
    for (const [arg] of inlineSpy.mock.calls) {
      expect(String(arg).length).toBeLessThanOrEqual(400)
    }
  })

  it('renders nothing for an empty description', () => {
    const { container } = render(<JobDescription>{''}</JobDescription>)

    expect(container.textContent).toBe('')
  })

  // JobDescription delegates parsing to the shared zero-dependency markdownLite
  // utility (also used by interview Statement) so job routes stay free of
  // react-markdown, which is reserved for the lazy-loaded interview chat
  // renderer in features/interview/components/Markdown.jsx.
  it('keeps the job surfaces on JobDescription', () => {
    const surfaces = [
      'src/features/jobs/components/JobCard.jsx',
      'src/features/jobs/pages/JobsPage.jsx',
      'src/features/jobs/pages/JobDetailsPage.jsx',
    ]

    const offenders = surfaces.filter((file) =>
      fs.readFileSync(path.resolve(file), 'utf8').includes('SafeMarkdown'),
    )
    expect(
      offenders,
      `These job surfaces import SafeMarkdown. Use JobDescription instead:\n\n${offenders.join('\n')}`,
    ).toEqual([])

    const missing = surfaces.filter(
      (file) =>
        !fs
          .readFileSync(path.resolve(file), 'utf8')
          .includes('import JobDescription from'),
    )
    expect(
      missing,
      `These job surfaces no longer render a description through JobDescription:\n\n${missing.join('\n')}`,
    ).toEqual([])
  })
})
