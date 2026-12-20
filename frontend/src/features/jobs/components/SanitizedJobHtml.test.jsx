import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import SanitizedJobHtml from './SanitizedJobHtml'
import { expectSequentialHeadings } from '../../../test/headingOrder'

describe('SanitizedJobHtml', () => {
  it('returns null when html is empty', () => {
    const { container } = render(<SanitizedJobHtml html="" />)
    expect(container.firstChild).toBeNull()
  })

  it('remaps h1-h6 relative to baseHeadingLevel and clamps between 1 and 6', () => {
    const html = [
      '<h1>Role Overview</h1>',
      '<p>Lead platform services.</p>',
      '<h2>Responsibilities</h2>',
      '<h3>Core Systems</h3>',
      '<h4>On-call Rotation</h4>',
    ].join('')

    const { container: pageContainer } = render(
      <div>
        <h1>Staff Engineer</h1>
        <h2>Job Description</h2>
        <SanitizedJobHtml html={html} baseHeadingLevel={3} />
      </div>
    )
    const pageOutline = expectSequentialHeadings(pageContainer)
    expect(pageOutline.map((h) => [h.tag, h.text])).toEqual([
      ['h1', 'Staff Engineer'],
      ['h2', 'Job Description'],
      ['h3', 'Role Overview'],
      ['h4', 'Responsibilities'],
      ['h5', 'Core Systems'],
      ['h6', 'On-call Rotation'],
    ])

    const { container: modalContainer } = render(
      <div>
        <h2>Staff Engineer</h2>
        <h3>About This Role</h3>
        <SanitizedJobHtml html={html} baseHeadingLevel={4} />
      </div>
    )
    const modalOutline = expectSequentialHeadings(modalContainer, { requireH1: false })
    expect(modalOutline.map((h) => [h.tag, h.text])).toEqual([
      ['h2', 'Staff Engineer'],
      ['h3', 'About This Role'],
      ['h4', 'Role Overview'],
      ['h5', 'Responsibilities'],
      ['h6', 'Core Systems'],
      ['h6', 'On-call Rotation'],
    ])

    const { container: clampedLow } = render(
      <SanitizedJobHtml html="<h3>Only H3</h3>" baseHeadingLevel={0} />
    )
    expect(clampedLow.querySelector('h1')?.textContent).toBe('Only H3')

    const { container: clampedHigh } = render(
      <SanitizedJobHtml html="<h2>Top</h2><h3>Sub</h3>" baseHeadingLevel={9} />
    )
    const highOutline = expectSequentialHeadings(clampedHigh, { requireH1: false })
    expect(highOutline.every((h) => h.level === 6)).toBe(true)
  })

  it('renders semantic tables with caption, headers, spans, and scrollable wrapper', () => {
    const html = `
      <table>
        <caption>Interview Process</caption>
        <thead>
          <tr>
            <th scope="col">Stage</th>
            <th scope="COL" colspan="2">Details</th>
            <th scope="bogus">Invalid Scope</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row" rowspan="1">Technical</th>
            <td colspan="2">System design and coding</td>
            <td>60 min</td>
          </tr>
        </tbody>
        <tfoot>
          <tr>
            <td colspan="4">Remote friendly</td>
          </tr>
        </tfoot>
      </table>
    `

    const { container } = render(<SanitizedJobHtml html={html} />)
    const region = screen.getByRole('region', { name: 'Interview Process' })
    expect(region.className).toContain('overflow-x-auto')
    expect(region.getAttribute('tabindex')).toBe('0')

    const table = container.querySelector('table')
    expect(table).not.toBeNull()
    expect(table.querySelector('caption')?.textContent).toBe('Interview Process')
    expect(table.querySelector('thead')).not.toBeNull()
    expect(table.querySelector('tbody')).not.toBeNull()
    expect(table.querySelector('tfoot')).not.toBeNull()

    const ths = Array.from(table.querySelectorAll('th'))
    expect(ths[0].getAttribute('scope')).toBe('col')
    expect(ths[1].getAttribute('scope')).toBe('col')
    expect(ths[1].getAttribute('colspan')).toBe('2')
    expect(ths[2].hasAttribute('scope')).toBe(false)
    expect(ths[3].getAttribute('scope')).toBe('row')
    expect(ths[3].getAttribute('rowspan')).toBe('1')

    const tds = Array.from(table.querySelectorAll('td'))
    expect(tds[0].getAttribute('colspan')).toBe('2')
    expect(tds[2].getAttribute('colspan')).toBe('4')
  })

  it('enforces safe link protocols and rel="noopener noreferrer"', () => {
    const html = `
      <p>
        <a href="https://example.com/jobs" title="Careers">HTTPS Link</a>
        <a href="http://example.com/info">HTTP Link</a>
        <a href="mailto:jobs@example.com">Email Link</a>
        <a href="javascript:alert(1)">JS Link</a>
        <a href="data:text/html,<script>alert(1)</script>">Data Link</a>
      </p>
    `

    render(<SanitizedJobHtml html={html} />)

    const httpsLink = screen.getByRole('link', { name: 'HTTPS Link' })
    expect(httpsLink.getAttribute('href')).toBe('https://example.com/jobs')
    expect(httpsLink.getAttribute('title')).toBe('Careers')
    expect(httpsLink.getAttribute('rel')).toBe('noopener noreferrer')
    expect(httpsLink.getAttribute('target')).toBe('_blank')

    const httpLink = screen.getByRole('link', { name: 'HTTP Link' })
    expect(httpLink.getAttribute('href')).toBe('http://example.com/info')
    expect(httpLink.getAttribute('rel')).toBe('noopener noreferrer')

    const mailtoLink = screen.getByRole('link', { name: 'Email Link' })
    expect(mailtoLink.getAttribute('href')).toBe('mailto:jobs@example.com')
    expect(mailtoLink.getAttribute('rel')).toBe('noopener noreferrer')
    expect(mailtoLink.hasAttribute('target')).toBe(false)

    expect(screen.queryByRole('link', { name: 'JS Link' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Data Link' })).toBeNull()
    expect(screen.getByText(/JS Link/)).toBeTruthy()
    expect(screen.getByText(/Data Link/)).toBeTruthy()
  })

  it('neutralizes XSS payloads and never uses dangerouslySetInnerHTML', () => {
    const dirty = `
      <p onclick="alert(1)" style="color:red">Safe text</p>
      <script>window.__xss = true</script>
      <style>body { display: none }</style>
      <iframe src="https://evil.example"></iframe>
      <img src="x" onerror="alert(2)" />
      <svg onload="alert(3)"><text>svg</text></svg>
    `

    const { container } = render(<SanitizedJobHtml html={dirty} />)
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('style')).toBeNull()
    expect(container.querySelector('iframe')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('svg')).toBeNull()
    const p = container.querySelector('p')
    expect(p?.textContent).toBe('Safe text')
    expect(p?.hasAttribute('onclick')).toBe(false)
    expect(p?.hasAttribute('style')).toBe(false)
    expect(container.textContent).not.toContain('window.__xss')

    const source = readFileSync(
      resolve(process.cwd(), 'src/features/jobs/components/SanitizedJobHtml.jsx'),
      'utf8'
    )
    expect(source).not.toContain('dangerouslySetInnerHTML')
  })

  it('ignores out-of-range or non-ASCII table span values', () => {
    const html = `
      <table>
        <tbody>
          <tr>
            <td colspan="²" rowspan="999999999999999999999">Kept unicode span cell</td>
            <td colspan="1001" rowspan="2">Kept bounded span cell</td>
          </tr>
        </tbody>
      </table>
    `
    const { container } = render(<SanitizedJobHtml html={html} />)
    const cells = Array.from(container.querySelectorAll('td'))
    expect(cells[0].textContent).toContain('Kept unicode span cell')
    expect(cells[0].hasAttribute('colspan')).toBe(false)
    expect(cells[0].hasAttribute('rowspan')).toBe(false)
    expect(cells[1].hasAttribute('colspan')).toBe(false)
    expect(cells[1].getAttribute('rowspan')).toBe('2')
  })
})
