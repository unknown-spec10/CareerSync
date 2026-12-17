import { useEffect } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const TAB_FOCUS_OPTION_ID = 168
const ESCAPE_KEY_CODE = 9

const mockState = {
  lastOptions: null,
  editor: null,
  keyDownHandler: null,
  configChangeHandler: null,
  keyDownDispose: null,
  configDispose: null,
  tabFocusMode: false,
  domNode: null,
}

const mockMonaco = {
  KeyCode: { Escape: ESCAPE_KEY_CODE, Tab: 2 },
  editor: {
    defineTheme: vi.fn(),
    EditorOption: { tabFocusMode: TAB_FOCUS_OPTION_ID },
  },
}

vi.mock('monaco-editor/editor/editor.worker?worker', () => ({
  default: class MockWorker {},
}))

vi.mock('monaco-editor', () => ({
  KeyCode: { Escape: 9, Tab: 2 },
  editor: {
    defineTheme: vi.fn(),
    EditorOption: { tabFocusMode: 168 },
  },
}))

vi.mock('@monaco-editor/react', () => {
  function MockEditor({ onMount, beforeMount, options }) {
    mockState.lastOptions = options
    useEffect(() => {
      beforeMount?.(mockMonaco)
      onMount?.(mockState.editor, mockMonaco)
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])
    return <div data-testid="monaco-editor-mock" />
  }
  return {
    default: MockEditor,
    loader: { config: vi.fn() },
  }
})

import EditorPane from './EditorPane'

function createMockEditor() {
  const domNode = document.createElement('div')
  mockState.domNode = domNode
  mockState.tabFocusMode = false
  mockState.keyDownHandler = null
  mockState.configChangeHandler = null
  mockState.keyDownDispose = vi.fn()
  mockState.configDispose = vi.fn()

  return {
    focus: vi.fn(),
    getDomNode: vi.fn(() => domNode),
    getOption: vi.fn((id) => (id === TAB_FOCUS_OPTION_ID ? mockState.tabFocusMode : undefined)),
    updateOptions: vi.fn((next) => {
      if (typeof next.tabFocusMode === 'boolean') {
        mockState.tabFocusMode = next.tabFocusMode
      }
    }),
    onKeyDown: vi.fn((cb) => {
      mockState.keyDownHandler = cb
      return { dispose: mockState.keyDownDispose }
    }),
    onDidChangeConfiguration: vi.fn((cb) => {
      mockState.configChangeHandler = cb
      return { dispose: mockState.configDispose }
    }),
  }
}

describe('EditorPane keyboard accessibility', () => {
  beforeEach(() => {
    mockState.lastOptions = null
    mockState.editor = createMockEditor()
  })

  it('does not auto-focus the editor on mount and sets exit guidance in ariaLabel', () => {
    render(<EditorPane language="python" code="print('hi')" onChange={vi.fn()} />)

    expect(mockState.editor.focus).not.toHaveBeenCalled()
    expect(mockState.lastOptions.ariaLabel).toBe(
      'Code editor. Press Escape to exit editor, or toggle Tab moves focus with Ctrl+M.'
    )
    expect(screen.getByText('Esc').tagName).toBe('KBD')
    expect(screen.getByText('to exit editor')).toBeInTheDocument()

    const toggle = screen.getByRole('button', { name: 'Tab moves focus' })
    expect(toggle).toHaveAttribute('type', 'button')
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
  })

  it('moves focus to the Tab moves focus button on unmodified Escape when no widget is open', () => {
    render(<EditorPane language="python" code="" onChange={vi.fn()} />)

    const toggle = screen.getByRole('button', { name: 'Tab moves focus' })
    expect(document.activeElement).not.toBe(toggle)

    const preventDefault = vi.fn()
    const stopPropagation = vi.fn()
    act(() => {
      mockState.keyDownHandler({
        keyCode: ESCAPE_KEY_CODE,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: false,
        preventDefault,
        stopPropagation,
      })
    })

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(stopPropagation).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(toggle)
  })

  it('lets Monaco handle Escape when a suggest, find, parameter-hints, or hover widget is open', () => {
    render(<EditorPane language="python" code="" onChange={vi.fn()} />)
    const toggle = screen.getByRole('button', { name: 'Tab moves focus' })

    for (const className of [
      'suggest-widget visible',
      'find-widget visible',
      'parameter-hints-widget visible',
      'monaco-hover',
    ]) {
      mockState.domNode.innerHTML = `<div class="${className}"></div>`
      const preventDefault = vi.fn()
      const stopPropagation = vi.fn()

      act(() => {
        mockState.keyDownHandler({
          keyCode: ESCAPE_KEY_CODE,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          shiftKey: false,
          preventDefault,
          stopPropagation,
        })
      })

      expect(preventDefault).not.toHaveBeenCalled()
      expect(stopPropagation).not.toHaveBeenCalled()
      expect(document.activeElement).not.toBe(toggle)
    }

    // Hidden hover does not block Escape exit.
    mockState.domNode.innerHTML = '<div class="monaco-hover hidden"></div>'
    const preventDefault = vi.fn()
    act(() => {
      mockState.keyDownHandler({
        keyCode: ESCAPE_KEY_CODE,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: false,
        preventDefault,
        stopPropagation: vi.fn(),
      })
    })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(toggle)
  })

  it('ignores modified Escape presses', () => {
    render(<EditorPane language="python" code="" onChange={vi.fn()} />)
    const toggle = screen.getByRole('button', { name: 'Tab moves focus' })
    const preventDefault = vi.fn()

    act(() => {
      mockState.keyDownHandler({
        keyCode: ESCAPE_KEY_CODE,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        shiftKey: true,
        preventDefault,
        stopPropagation: vi.fn(),
      })
    })

    expect(preventDefault).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(toggle)
  })

  it('toggles tabFocusMode, aria-pressed, and polite status announcement on button click', async () => {
    const user = userEvent.setup()
    const onStatusChange = vi.fn()
    render(
      <EditorPane
        language="python"
        code=""
        onChange={vi.fn()}
        onStatusChange={onStatusChange}
      />
    )

    const toggle = screen.getByRole('button', { name: 'Tab moves focus' })
    const status = screen.getByRole('status')

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(mockState.editor.updateOptions).toHaveBeenCalledWith({ tabFocusMode: true })
    expect(status).toHaveTextContent(/Tab moves focus enabled/i)
    expect(onStatusChange).toHaveBeenLastCalledWith(expect.stringMatching(/Tab moves focus enabled/i))

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(mockState.editor.updateOptions).toHaveBeenCalledWith({ tabFocusMode: false })
    expect(status).toHaveTextContent(/Tab moves focus disabled/i)
    expect(onStatusChange).toHaveBeenLastCalledWith(expect.stringMatching(/Tab moves focus disabled/i))
  })

  it('syncs button state and live announcement when Monaco toggles tabFocusMode via shortcut', () => {
    render(<EditorPane language="python" code="" onChange={vi.fn()} />)

    const toggle = screen.getByRole('button', { name: 'Tab moves focus' })
    const status = screen.getByRole('status')

    mockState.tabFocusMode = true
    act(() => {
      mockState.configChangeHandler({
        hasChanged: (id) => id === TAB_FOCUS_OPTION_ID,
      })
    })

    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(status).toHaveTextContent(/Tab moves focus enabled/i)
  })

  it('uses Monaco built-in toggleTabFocusMode command when editor.trigger is available', async () => {
    const user = userEvent.setup()
    mockState.editor.trigger = vi.fn(() => {
      mockState.tabFocusMode = !mockState.tabFocusMode
      mockState.configChangeHandler({
        hasChanged: (id) => id === TAB_FOCUS_OPTION_ID,
      })
    })

    render(<EditorPane language="python" code="" onChange={vi.fn()} />)
    const toggle = screen.getByRole('button', { name: 'Tab moves focus' })

    await user.click(toggle)
    expect(mockState.editor.trigger).toHaveBeenCalledWith(
      'EditorPane',
      'editor.action.toggleTabFocusMode',
      null
    )
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
  })

  it('disposes Monaco event listeners on unmount', () => {
    const { unmount } = render(<EditorPane language="python" code="" onChange={vi.fn()} />)
    unmount()
    expect(mockState.keyDownDispose).toHaveBeenCalledTimes(1)
    expect(mockState.configDispose).toHaveBeenCalledTimes(1)
  })

  it('passes readOnly option to Monaco and updates editor options when readOnly changes', () => {
    const { rerender } = render(
      <EditorPane language="python" code="print('hi')" onChange={vi.fn()} readOnly={false} />
    )
    expect(mockState.lastOptions.readOnly).toBe(false)

    rerender(<EditorPane language="python" code="print('hi')" onChange={vi.fn()} readOnly={true} />)
    expect(mockState.lastOptions.readOnly).toBe(true)
    expect(mockState.editor.updateOptions).toHaveBeenCalledWith({ readOnly: true })

    rerender(<EditorPane language="python" code="print('hi')" onChange={vi.fn()} readOnly={false} />)
    expect(mockState.lastOptions.readOnly).toBe(false)
    expect(mockState.editor.updateOptions).toHaveBeenCalledWith({ readOnly: false })
  })
})
