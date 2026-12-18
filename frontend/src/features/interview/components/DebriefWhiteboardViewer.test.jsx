import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@excalidraw/excalidraw', () => ({
  Excalidraw: () => <div data-testid="mock-excalidraw" />,
}))

vi.mock('@excalidraw/excalidraw/index.css', () => ({}))

import DebriefWhiteboardViewer from './DebriefWhiteboardViewer'

describe('DebriefWhiteboardViewer', () => {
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
})
