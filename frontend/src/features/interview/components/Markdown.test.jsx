import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import Markdown from './Markdown'

describe('Markdown headingOffset', () => {
  it('renders headings at their native levels by default (headingOffset=0)', () => {
    const md = '# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six'
    render(<Markdown text={md} />)

    expect(screen.getByRole('heading', { level: 1, name: 'One' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Two' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Three' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 4, name: 'Four' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 5, name: 'Five' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 6, name: 'Six' })).toBeInTheDocument()
  })

  it('shifts heading levels by headingOffset and clamps to h6', () => {
    const md = '## Approach\n\n### Complexity\n\n##### Deep\n\n###### Deepest'
    const { container } = render(<Markdown text={md} headingOffset={1} />)

    const approach = screen.getByRole('heading', { level: 3, name: 'Approach' })
    expect(approach).toBeInTheDocument()
    expect(approach.hasAttribute('node')).toBe(false)
    expect(screen.getByRole('heading', { level: 4, name: 'Complexity' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 6, name: 'Deep' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 6, name: 'Deepest' })).toBeInTheDocument()
    expect(container.querySelector('h2')).toBeNull()
  })

  it('clamps heading levels to h1 when headingOffset is negative', () => {
    const md = '# Top\n\n## Sub'
    render(<Markdown text={md} headingOffset={-2} />)

    expect(screen.getByRole('heading', { level: 1, name: 'Top' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Sub' })).toBeInTheDocument()
  })
})
