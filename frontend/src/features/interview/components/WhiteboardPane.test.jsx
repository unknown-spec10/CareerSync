import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@excalidraw/excalidraw', () => ({
  Excalidraw: () => <div data-testid="mock-excalidraw" />,
}))

vi.mock('@excalidraw/excalidraw/index.css', () => ({}))

import WhiteboardPane from './WhiteboardPane'

describe('WhiteboardPane', () => {
  it('exposes the whiteboard container as an accessible region landmark', () => {
    render(<WhiteboardPane sceneJson="" onChange={vi.fn()} />)

    const region = screen.getByRole('region', { name: 'Architecture whiteboard' })
    expect(region).toBeInTheDocument()
    expect(region).toHaveAttribute('aria-label', 'Architecture whiteboard')
    expect(screen.getByTestId('mock-excalidraw')).toBeInTheDocument()
  })
})
