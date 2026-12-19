import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

vi.mock('@excalidraw/excalidraw', () => ({
  Excalidraw: ({ theme }) => <div data-testid="mock-excalidraw" data-theme={theme} />,
}))

vi.mock('@excalidraw/excalidraw/index.css', () => ({}))

import WhiteboardPane from './WhiteboardPane'

describe('WhiteboardPane', () => {
  beforeEach(() => {
    document.documentElement.classList.remove('dark')
  })

  afterEach(() => {
    cleanup()
    document.documentElement.classList.remove('dark')
  })

  it('exposes the whiteboard container as an accessible region landmark', () => {
    render(<WhiteboardPane sceneJson="" onChange={vi.fn()} />)

    const region = screen.getByRole('region', { name: 'Architecture whiteboard' })
    expect(region).toBeInTheDocument()
    expect(region).toHaveAttribute('aria-label', 'Architecture whiteboard')
    expect(screen.getByTestId('mock-excalidraw')).toBeInTheDocument()
  })

  it('passes the active document theme to Excalidraw and updates on dark class toggle', async () => {
    render(<WhiteboardPane sceneJson="" onChange={vi.fn()} />)

    const canvas = screen.getByTestId('mock-excalidraw')
    expect(canvas).toHaveAttribute('data-theme', 'light')

    await act(async () => {
      document.documentElement.classList.add('dark')
      await Promise.resolve()
    })

    expect(canvas).toHaveAttribute('data-theme', 'dark')

    await act(async () => {
      document.documentElement.classList.remove('dark')
      await Promise.resolve()
    })

    expect(canvas).toHaveAttribute('data-theme', 'light')
  })
})
