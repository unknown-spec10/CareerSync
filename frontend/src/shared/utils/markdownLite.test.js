import { describe, it, expect } from 'vitest'
import { parseBlocks, tokenizeInline, safeHref } from './markdownLite'

describe('safeHref', () => {
  it('allows http, https, and root-relative paths', () => {
    expect(safeHref('https://example.com/apply')).toBe(
      'https://example.com/apply',
    )
    expect(safeHref('http://example.com/path?a=1')).toBe(
      'http://example.com/path?a=1',
    )
    expect(safeHref('/careers')).toBe('/careers')
    expect(safeHref('  https://example.com  ')).toBe('https://example.com')
  })

  it('rejects unsafe, protocol-relative, relative, and empty URLs', () => {
    expect(safeHref('javascript:alert(1)')).toBeNull()
    expect(safeHref('data:text/html;base64,PHNjcmlwdD4')).toBeNull()
    expect(safeHref('mailto:jobs@example.com')).toBeNull()
    expect(safeHref('//evil.example/path')).toBeNull()
    expect(safeHref('relative/path')).toBeNull()
    expect(safeHref('')).toBeNull()
    expect(safeHref(null)).toBeNull()
    expect(safeHref(undefined)).toBeNull()
  })
})

describe('parseBlocks', () => {
  it('parses headings, paragraphs, unordered lists, and ordered lists', () => {
    const md = [
      '# Title',
      '',
      'First line',
      'second line.',
      '',
      '## Section',
      '- bullet one',
      '* bullet two',
      '',
      '### Steps',
      '1. step one',
      '2. step two',
    ].join('\n')

    expect(parseBlocks(md)).toEqual([
      { type: 'heading', level: 1, text: 'Title' },
      { type: 'paragraph', text: 'First line second line.' },
      { type: 'heading', level: 2, text: 'Section' },
      { type: 'list', ordered: false, items: ['bullet one', 'bullet two'] },
      { type: 'heading', level: 3, text: 'Steps' },
      { type: 'list', ordered: true, items: ['step one', 'step two'] },
    ])
  })

  it('normalizes CRLF and CR line endings and handles empty inputs', () => {
    expect(parseBlocks('')).toEqual([])
    expect(parseBlocks(null)).toEqual([])
    expect(parseBlocks(undefined)).toEqual([])
    expect(parseBlocks('Line A\r\nLine B\r\rLine C')).toEqual([
      { type: 'paragraph', text: 'Line A Line B' },
      { type: 'paragraph', text: 'Line C' },
    ])
  })

  it('supports indentedListContinuation only when enabled', () => {
    const md = '- First item\n  continued here\n1. Numbered\n   more details'

    expect(parseBlocks(md)).toEqual([
      { type: 'list', ordered: false, items: ['First item'] },
      { type: 'paragraph', text: 'continued here' },
      { type: 'list', ordered: true, items: ['Numbered'] },
      { type: 'paragraph', text: 'more details' },
    ])

    expect(parseBlocks(md, { indentedListContinuation: true })).toEqual([
      { type: 'list', ordered: false, items: ['First item continued here'] },
      { type: 'list', ordered: true, items: ['Numbered more details'] },
    ])
  })

  it('supports blockquotes only when enabled', () => {
    const md = '> Quoted line 1\n> Quoted line 2'

    expect(parseBlocks(md)).toEqual([
      { type: 'paragraph', text: '> Quoted line 1 > Quoted line 2' },
    ])

    expect(parseBlocks(md, { blockquotes: true })).toEqual([
      { type: 'blockquote', text: 'Quoted line 1 Quoted line 2' },
    ])
  })

  it('supports literalFences only when enabled (closed and unclosed)', () => {
    const closed = '```js\nconst x = 1\n```'
    const unclosed = '```\nline 1\nline 2'

    expect(parseBlocks(closed)).toEqual([
      { type: 'paragraph', text: '```js const x = 1 ```' },
    ])

    expect(parseBlocks(closed, { literalFences: true })).toEqual([
      { type: 'raw', text: '```js\nconst x = 1\n```' },
    ])

    expect(parseBlocks(unclosed, { literalFences: true })).toEqual([
      { type: 'raw', text: '```\nline 1\nline 2' },
    ])
  })

  it('supports parenthesizedOrderedLists only when enabled', () => {
    const md = '1) First\n2) Second'

    expect(parseBlocks(md)).toEqual([
      { type: 'paragraph', text: '1) First 2) Second' },
    ])

    expect(parseBlocks(md, { parenthesizedOrderedLists: true })).toEqual([
      { type: 'list', ordered: true, items: ['First', 'Second'] },
    ])
  })
})

describe('tokenizeInline', () => {
  it('tokenizes bold and inline code', () => {
    expect(tokenizeInline('Use **strong** and `code` here.')).toEqual([
      { type: 'text', text: 'Use ' },
      { type: 'bold', children: [{ type: 'text', text: 'strong' }] },
      { type: 'text', text: ' and ' },
      { type: 'code', text: 'code' },
      { type: 'text', text: ' here.' },
    ])
  })

  it('parses links only when links option is enabled', () => {
    const line = 'Visit [our site](https://example.com) now'

    expect(tokenizeInline(line)).toEqual([{ type: 'text', text: line }])

    expect(tokenizeInline(line, { links: true })).toEqual([
      { type: 'text', text: 'Visit ' },
      {
        type: 'link',
        href: 'https://example.com',
        children: [{ type: 'text', text: 'our site' }],
      },
      { type: 'text', text: ' now' },
    ])
  })

  it('keeps unsafe links as literal text and supports nested formatting in safe links', () => {
    expect(
      tokenizeInline(
        '[bad](javascript:alert(1)) and [**bold** `code`](/careers)',
        { links: true },
      ),
    ).toEqual([
      { type: 'text', text: '[bad](javascript:alert(1)) and ' },
      {
        type: 'link',
        href: '/careers',
        children: [
          { type: 'bold', children: [{ type: 'text', text: 'bold' }] },
          { type: 'text', text: ' ' },
          { type: 'code', text: 'code' },
        ],
      },
    ])
  })

  it('leaves unbalanced markers as literal text', () => {
    expect(tokenizeInline('A **dangling marker')).toEqual([
      { type: 'text', text: 'A **dangling marker' },
    ])
    expect(tokenizeInline('An `unclosed code span')).toEqual([
      { type: 'text', text: 'An `unclosed code span' },
    ])
    expect(
      tokenizeInline('A [broken link(https://example.com)', { links: true }),
    ).toEqual([{ type: 'text', text: 'A [broken link(https://example.com)' }])
  })

  it('returns an empty array for empty or nullish input', () => {
    expect(tokenizeInline('')).toEqual([])
    expect(tokenizeInline(null)).toEqual([])
    expect(tokenizeInline(undefined)).toEqual([])
  })
})
