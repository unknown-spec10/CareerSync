import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

const { excalidrawPropsRef, serializeSpy } = vi.hoisted(() => ({
  excalidrawPropsRef: { current: null },
  serializeSpy: vi.fn(),
}))

vi.mock('@excalidraw/excalidraw', () => ({
  Excalidraw: (props) => {
    excalidrawPropsRef.current = props
    return <div data-testid="mock-excalidraw" data-theme={props.theme} />
  },
}))

vi.mock('@excalidraw/excalidraw/index.css', () => ({}))

vi.mock('../utils/whiteboardScene', async () => {
  const actual = await vi.importActual('../utils/whiteboardScene')
  return {
    ...actual,
    serializeWhiteboardScene: (...args) => {
      serializeSpy(...args)
      return actual.serializeWhiteboardScene(...args)
    },
  }
})

import { WHITEBOARD_SCENE_MAX_BYTES } from '../utils/whiteboardScene'
import WhiteboardPane from './WhiteboardPane'

describe('WhiteboardPane', () => {
  beforeEach(() => {
    excalidrawPropsRef.current = null
    serializeSpy.mockClear()
    document.documentElement.classList.remove('dark')
  })

  afterEach(() => {
    vi.useRealTimers()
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

  it('debounces 60 consecutive pointer-drag onChange frames into a single serializeWhiteboardScene call', () => {
    vi.useFakeTimers()
    const onChange = vi.fn()
    render(<WhiteboardPane sceneJson="" onChange={onChange} />)

    for (let frame = 1; frame <= 60; frame += 1) {
      act(() => {
        excalidrawPropsRef.current.onChange([
          {
            id: 'box-1',
            type: 'rectangle',
            x: frame * 4,
            y: 100,
            version: frame,
            versionNonce: 1000 + frame,
          },
        ])
        vi.advanceTimersByTime(16)
      })
    }

    expect(serializeSpy).toHaveBeenCalledTimes(0)
    expect(onChange).toHaveBeenCalledTimes(0)

    act(() => {
      vi.advanceTimersByTime(250)
    })

    expect(serializeSpy).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.calls[0][0]).toContain('"x":240')
  })

  it('skips serializeWhiteboardScene on pan, zoom, and selection events with unchanged element versions', () => {
    vi.useFakeTimers()
    const onChange = vi.fn()
    const initialElements = [
      { id: 'box-1', type: 'rectangle', x: 40, y: 80, version: 3, versionNonce: 42 },
    ]
    const initialScene = JSON.stringify({ version: 1, elements: initialElements })
    render(<WhiteboardPane sceneJson={initialScene} onChange={onChange} />)

    for (let i = 0; i < 30; i += 1) {
      act(() => {
        // Shallow-cloned elements with identical version & versionNonce (pan/zoom/selection)
        excalidrawPropsRef.current.onChange(
          initialElements.map((el) => ({ ...el })),
          { scrollX: i * 10, scrollY: i * 5, zoom: { value: 1 + i * 0.05 } }
        )
      })
    }

    act(() => {
      vi.advanceTimersByTime(500)
    })

    expect(serializeSpy).toHaveBeenCalledTimes(0)
    expect(onChange).toHaveBeenCalledTimes(0)
  })

  it('synchronously flushes pending strokes on unmount and via registerFlush', () => {
    vi.useFakeTimers()
    const onChange = vi.fn()
    let registeredFlush = null
    const registerFlush = vi.fn((fn) => {
      registeredFlush = fn
      return () => {
        if (registeredFlush === fn) registeredFlush = null
      }
    })

    const { unmount } = render(
      <WhiteboardPane
        getSceneJson={() => ''}
        registerFlush={registerFlush}
        onChange={onChange}
      />
    )

    // First stroke flushed imperatively via registerFlush before debounce expires
    act(() => {
      excalidrawPropsRef.current.onChange([
        { id: 'box-1', type: 'rectangle', x: 10, y: 10, version: 1, versionNonce: 11 },
      ])
    })
    expect(onChange).toHaveBeenCalledTimes(0)

    act(() => {
      registeredFlush?.()
    })
    expect(serializeSpy).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange.mock.calls[0][0]).toContain('"id":"box-1"')

    // Second stroke flushed synchronously on unmount (tab switch) before debounce expires
    act(() => {
      excalidrawPropsRef.current.onChange([
        { id: 'box-1', type: 'rectangle', x: 10, y: 10, version: 1, versionNonce: 11 },
        { id: 'box-2', type: 'rectangle', x: 120, y: 10, version: 2, versionNonce: 22 },
      ])
    })
    expect(onChange).toHaveBeenCalledTimes(1)

    unmount()
    expect(serializeSpy).toHaveBeenCalledTimes(2)
    expect(onChange).toHaveBeenCalledTimes(2)
    expect(onChange.mock.calls[1][0]).toContain('"id":"box-2"')
    expect(registeredFlush).toBeNull()
  })

  it('shows the 100 KB size limit alert after debounce and keeps the previous valid scene intact', () => {
    vi.useFakeTimers()
    const onChange = vi.fn()
    render(<WhiteboardPane sceneJson="" onChange={onChange} />)

    act(() => {
      excalidrawPropsRef.current.onChange([
        {
          id: 'huge',
          type: 'rectangle',
          x: 0,
          y: 0,
          version: 1,
          versionNonce: 99,
          custom: 'x'.repeat(WHITEBOARD_SCENE_MAX_BYTES + 10),
        },
      ])
    })

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(250)
    })

    expect(screen.getByRole('alert')).toHaveTextContent(/100 KB limit/i)
    expect(onChange).toHaveBeenCalledTimes(0)
  })
})
