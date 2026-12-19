import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

vi.mock('@excalidraw/excalidraw', () => ({
  Excalidraw: ({ theme }) => <div data-testid="mock-excalidraw" data-theme={theme} />,
}))

vi.mock('@excalidraw/excalidraw/index.css', () => ({}))

import DebriefWhiteboardViewer from './DebriefWhiteboardViewer'

describe('DebriefWhiteboardViewer', () => {
  beforeEach(() => {
    document.documentElement.classList.remove('dark')
  })

  afterEach(() => {
    cleanup()
    document.documentElement.classList.remove('dark')
  })

  it('exposes a region landmark linked to its description when describedById is provided', () => {
    render(
      <div>
        <DebriefWhiteboardViewer sceneJson="" describedById="diagram-summary-1" />
        <p id="diagram-summary-1">Components: Ingest API</p>
      </div>
    )

    const region = screen.getByRole('region', { name: 'Saved architecture diagram' })
    expect(region).toBeInTheDocument()
    expect(region).toHaveAttribute('aria-label', 'Saved architecture diagram')
    expect(region).toHaveAttribute('aria-describedby', 'diagram-summary-1')
    expect(screen.getByTestId('mock-excalidraw')).toBeInTheDocument()
  })

  it('omits aria-describedby when describedById is not provided', () => {
    render(<DebriefWhiteboardViewer sceneJson="" />)

    const region = screen.getByRole('region', { name: 'Saved architecture diagram' })
    expect(region).toBeInTheDocument()
    expect(region).not.toHaveAttribute('aria-describedby')
  })

  it('passes the active document theme to Excalidraw and updates on dark class toggle', async () => {
    document.documentElement.classList.add('dark')
    render(<DebriefWhiteboardViewer sceneJson="" />)

    const canvas = screen.getByTestId('mock-excalidraw')
    expect(canvas).toHaveAttribute('data-theme', 'dark')

    await act(async () => {
      document.documentElement.classList.remove('dark')
      await Promise.resolve()
    })

    expect(canvas).toHaveAttribute('data-theme', 'light')

    await act(async () => {
      document.documentElement.classList.add('dark')
      await Promise.resolve()
    })

    expect(canvas).toHaveAttribute('data-theme', 'dark')
  })
})
