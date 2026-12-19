import { memo, useEffect, useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent } from '@testing-library/react'

const {
  reactMarkdownSpy,
  statementRenderSpy,
  interviewRenderSpy,
  excalidrawPropsRef,
  excalidrawRenderSpy,
  serializeWhiteboardSpy,
} = vi.hoisted(() => ({
  reactMarkdownSpy: vi.fn(),
  statementRenderSpy: vi.fn(),
  interviewRenderSpy: vi.fn(),
  excalidrawPropsRef: { current: null },
  excalidrawRenderSpy: vi.fn(),
  serializeWhiteboardSpy: vi.fn(),
}))

vi.mock('@excalidraw/excalidraw', () => ({
  Excalidraw: (props) => {
    excalidrawPropsRef.current = props
    excalidrawRenderSpy()
    return <div data-testid="mock-excalidraw" />
  },
}))

vi.mock('@excalidraw/excalidraw/index.css', () => ({}))

vi.mock('../utils/whiteboardScene', async () => {
  const actual = await vi.importActual('../utils/whiteboardScene')
  return {
    ...actual,
    serializeWhiteboardScene: (...args) => {
      serializeWhiteboardSpy(...args)
      return actual.serializeWhiteboardScene(...args)
    },
  }
})

vi.mock('react-markdown', async () => {
  const actual = await vi.importActual('react-markdown')
  const RealReactMarkdown = actual.default
  return {
    default: function TrackedReactMarkdown(props) {
      reactMarkdownSpy(props.children)
      return <RealReactMarkdown {...props} />
    },
  }
})

vi.mock('./Statement', async () => {
  const React = await vi.importActual('react')
  const actual = await vi.importActual('./Statement')
  const InnerStatement = actual.default.type
  const TrackedStatement = React.memo(function TrackedStatement(props) {
    statementRenderSpy(props.text)
    return InnerStatement(props)
  })
  return { default: TrackedStatement }
})

vi.mock('./Interview', async () => {
  const actual = await vi.importActual('./Interview')
  const RealInterview = actual.default
  return {
    default: function TrackedInterview(props) {
      interviewRenderSpy()
      return RealInterview(props)
    },
  }
})

vi.mock('./EditorPane', () => ({
  default: memo(function MockEditorPane({ code, onChange }) {
    return (
      <textarea
        data-testid="mock-editor"
        aria-label="Mock code editor"
        value={code}
        onChange={(e) => onChange?.(e.target.value)}
      />
    )
  }),
}))

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn().mockResolvedValue({ data: {} }) },
}))

vi.mock('../../../shared/api/streamNamedSse', () => ({
  streamNamedSse: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../../shared/hooks/useCachedQuery', () => ({
  CACHE_KEYS: { credits: 'credits', user: 'user', applications: 'applications' },
  invalidate: vi.fn(),
}))

vi.mock('../hooks/useAudioRecorder', () => ({
  default: () => ({
    status: 'idle',
    error: null,
    recordStartedAt: null,
    recordLimit: 55,
    recordLimitHit: false,
    micStream: null,
    isSpeechSupported: false,
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    clearRecorder: vi.fn(),
  }),
}))

import useLiveInterview from '../hooks/useLiveInterview'
import { streamNamedSse } from '../../../shared/api/streamNamedSse'
import Interview from './Interview'
import CopilotPanel from './CopilotPanel'
import InterviewerPanel from './InterviewerPanel'
import Markdown, { splitMarkdownBlocks } from './Markdown'
import api from '../../../shared/api/api'
import ReactMarkdown from 'react-markdown'

function makeTranscript(count) {
  return Array.from({ length: count }, (_, idx) => ({
    id: idx + 1,
    role: idx % 2 === 0 ? 'interviewer' : 'candidate',
    text: `Turn ${idx + 1}: discuss **complexity** and \`O(1)\` lookup.`,
    ts: `00:${String(idx).padStart(2, '0')}`,
  }))
}

function makeCopilotLog(pairCount) {
  return Array.from({ length: pairCount }, (_, idx) => ({
    ts: `01:${String(idx).padStart(2, '0')}`,
    prompt: `Question ${idx + 1}: how does structure ${idx + 1} behave?`,
    response: `Answer ${idx + 1}: use \`O(1)\` lookup with **hash map** #${idx + 1}.`,
  }))
}

function makeActiveState(turnCount = 30, overrides = {}) {
  return {
    status: 'active',
    session_id: 'sess-perf',
    problem: {
      id: 'lru-cache',
      title: 'Design an LRU Cache',
      statement: '# Design an LRU Cache\n\nImplement `get` and `put` in **O(1)** time.',
      difficulty: 'medium',
    },
    initial_code: { python: 'class LRUCache:\n    pass', javascript: '', cpp: '' },
    language: 'python',
    code: 'class LRUCache:\n    pass',
    phase: 'CORE_TASK',
    remaining_sec: 2700,
    duration_sec: 2700,
    transcript: makeTranscript(turnCount),
    copilot_log: [],
    execution_enabled: false,
    ...overrides,
  }
}

function setVisibilityState(state) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

function LiveInterviewHarness({ initialState, onRender }) {
  const iv = useLiveInterview()
  onRender?.()
  useEffect(() => {
    void iv.resumeFrom(initialState)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return <Interview iv={iv} />
}

beforeEach(() => {
  vi.clearAllMocks()
  streamNamedSse.mockReset()
  streamNamedSse.mockResolvedValue(undefined)
  window.localStorage.clear()
  setVisibilityState('visible')
})

afterEach(() => {
  setVisibilityState('visible')
  vi.useRealTimers()
})

describe('Interview clock isolation and pane memoization', () => {
  it('updates clock 10 times over 10s while rendering Markdown and Statement zero additional times', async () => {
    vi.useFakeTimers()
    const harnessRenderSpy = vi.fn()

    render(
      <LiveInterviewHarness
        initialState={makeActiveState(30)}
        onRender={harnessRenderSpy}
      />
    )

    // Flush resumeFrom microtasks
    await act(async () => {
      await Promise.resolve()
    })

    // Open Split view so Statement is mounted alongside InterviewerPanel
    fireEvent.click(screen.getByRole('button', { name: 'Split' }))

    expect(screen.getByText('45:00')).toBeInTheDocument()
    expect(screen.getByText(/Implement/)).toBeInTheDocument()
    expect(reactMarkdownSpy).toHaveBeenCalledTimes(30)
    expect(statementRenderSpy).toHaveBeenCalledTimes(1)

    const initialHarnessRenders = harnessRenderSpy.mock.calls.length
    reactMarkdownSpy.mockClear()
    statementRenderSpy.mockClear()

    for (let sec = 1; sec <= 10; sec++) {
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      const expectedSec = 2700 - sec
      const expectedText = `${String(Math.floor(expectedSec / 60)).padStart(2, '0')}:${String(expectedSec % 60).padStart(2, '0')}`
      expect(screen.getByText(expectedText)).toBeInTheDocument()
    }

    expect(reactMarkdownSpy).toHaveBeenCalledTimes(0)
    expect(statementRenderSpy).toHaveBeenCalledTimes(0)
    expect(harnessRenderSpy.mock.calls.length).toBe(initialHarnessRenders)
  })

  it('pauses countdown when hidden and immediately reconciles 15s when visible again', async () => {
    vi.useFakeTimers()

    render(<LiveInterviewHarness initialState={makeActiveState(4)} />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByText('45:00')).toBeInTheDocument()

    act(() => {
      setVisibilityState('hidden')
    })

    act(() => {
      vi.advanceTimersByTime(15_000)
    })

    // Still showing 45:00 because hidden tab paused the 1s tick interval
    expect(screen.getByText('45:00')).toBeInTheDocument()

    act(() => {
      setVisibilityState('visible')
    })

    // Immediately reconciled by 15 seconds from wall-clock deadline
    expect(screen.getByText('44:45')).toBeInTheDocument()
  })

  it('does not re-render historical Markdown when typing in CopilotPanel and preserves Copy audit call', () => {
    const copySnippet = vi.fn()
    const messages = [
      { id: 1, role: 'user', text: 'How do I sort a list?' },
      {
        id: 2,
        role: 'assistant',
        prompt: 'How do I sort a list?',
        text: 'Use `sorted()`:\n\n```python\nitems = sorted(nums)\n```',
      },
      { id: 3, role: 'user', text: 'What about reverse?' },
      {
        id: 4,
        role: 'assistant',
        prompt: 'What about reverse?',
        text: 'Pass `reverse=True`:\n\n```python\nitems = sorted(nums, reverse=True)\n```',
      },
    ]

    const iv = {
      copilot: messages,
      copilotBusy: false,
      activity: vi.fn(),
      askCopilot: vi.fn(),
      copySnippet,
    }

    render(<CopilotPanel iv={iv} />)
    expect(reactMarkdownSpy).toHaveBeenCalledTimes(2)
    reactMarkdownSpy.mockClear()

    const input = screen.getByPlaceholderText(/Ask AI Assistant/i)
    fireEvent.change(input, { target: { value: 'H' } })
    fireEvent.change(input, { target: { value: 'Hi' } })
    fireEvent.change(input, { target: { value: 'Hi there' } })

    expect(reactMarkdownSpy).toHaveBeenCalledTimes(0)

    const copyButtons = screen.getAllByRole('button', { name: 'Copy' })
    fireEvent.click(copyButtons[0])
    expect(copySnippet).toHaveBeenCalledWith('How do I sort a list?', 'items = sorted(nums)')
  })

  it('only re-renders the active streaming turn in InterviewerPanel, not unchanged historical turns', () => {
    const initialTurns = makeTranscript(10)
    const baseIv = {
      presence: 'thinking',
      transcript: initialTurns,
      notice: '',
      queuedCount: 0,
      interim: '',
      listening: false,
      micOn: false,
      draft: '',
      setDraft: vi.fn(),
      activity: vi.fn(),
      toggleMic: vi.fn(),
      send: vi.fn(),
    }

    const { rerender } = render(<InterviewerPanel iv={baseIv} />)
    expect(reactMarkdownSpy).toHaveBeenCalledTimes(10)
    reactMarkdownSpy.mockClear()

    // Stream a new token onto the last turn while keeping historical turn references intact
    const updatedTurns = initialTurns.map((t, idx) =>
      idx === initialTurns.length - 1 ? { ...t, text: `${t.text} more tokens` } : t
    )
    rerender(<InterviewerPanel iv={{ ...baseIv, transcript: updatedTurns }} />)

    expect(reactMarkdownSpy).toHaveBeenCalledTimes(1)
    expect(reactMarkdownSpy).toHaveBeenCalledWith(updatedTurns[updatedTurns.length - 1].text)
  })

  it('benchmark: drops ReactMarkdown invocations over 30 ticks with 30 turns from O(N) per tick to 0', async () => {
    vi.useFakeTimers()

    // Baseline simulation: root useState 1 Hz tick re-rendering 30 unmemoized ReactMarkdown items
    const turns = makeTranscript(30)
    function UnoptimizedBaseline() {
      const [remainingSec, setRemainingSec] = useState(2700)
      useEffect(() => {
        const id = setInterval(() => setRemainingSec((s) => Math.max(0, s - 1)), 1000)
        return () => clearInterval(id)
      }, [])
      return (
        <div>
          <span>{remainingSec}</span>
          {turns.map((turn) => (
            <ReactMarkdown key={turn.id}>{turn.text}</ReactMarkdown>
          ))}
        </div>
      )
    }

    const baseline = render(<UnoptimizedBaseline />)
    expect(reactMarkdownSpy).toHaveBeenCalledTimes(30)
    reactMarkdownSpy.mockClear()

    for (let i = 0; i < 30; i++) {
      act(() => {
        vi.advanceTimersByTime(1000)
      })
    }
    const baselineParsesDuringTicks = reactMarkdownSpy.mock.calls.length
    baseline.unmount()

    // Optimized implementation: external clock store + memoized Markdown/TranscriptTurn
    reactMarkdownSpy.mockClear()
    const optimized = render(<LiveInterviewHarness initialState={makeActiveState(30)} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(reactMarkdownSpy).toHaveBeenCalledTimes(30)
    reactMarkdownSpy.mockClear()

    for (let i = 0; i < 30; i++) {
      act(() => {
        vi.advanceTimersByTime(1000)
      })
    }
    const optimizedParsesDuringTicks = reactMarkdownSpy.mock.calls.length
    expect(screen.getByText('44:30')).toBeInTheDocument()
    optimized.unmount()

    expect(baselineParsesDuringTicks).toBe(900) // 30 ticks * 30 turns = O(N) per tick
    expect(optimizedParsesDuringTicks).toBe(0) // 0 parses per tick
  })
})

describe('Interview typing isolation, debounced draft writes, and panel memoization', () => {
  it('triggers zero workspace, Markdown, and Statement renders over 20 keystrokes in EditorPane and debounces localStorage writes', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    const harnessRenderSpy = vi.fn()
    try {
      render(
        <LiveInterviewHarness
          initialState={makeActiveState(30, { copilot_log: makeCopilotLog(5) })}
          onRender={harnessRenderSpy}
        />
      )
      await act(async () => {
        await Promise.resolve()
      })

      // Open Split view so Statement and EditorPane are both mounted alongside InterviewerPanel
      fireEvent.click(screen.getByRole('button', { name: 'Split' }))
      const editor = await screen.findByTestId('mock-editor')

      vi.useFakeTimers()

      // First keystroke transitions saveStatus from 'saved' -> 'idle'
      fireEvent.change(editor, { target: { value: 'a' } })
      expect(editor).toHaveValue('a')

      const rendersAfterFirstEdit = harnessRenderSpy.mock.calls.length
      const interviewRendersAfterFirstEdit = interviewRenderSpy.mock.calls.length
      reactMarkdownSpy.mockClear()
      statementRenderSpy.mockClear()
      setItemSpy.mockClear()

      let value = 'a'
      for (let i = 0; i < 20; i++) {
        value += String.fromCharCode(97 + (i % 26))
        fireEvent.change(editor, { target: { value } })
      }

      expect(editor).toHaveValue(value)
      expect(harnessRenderSpy.mock.calls.length).toBe(rendersAfterFirstEdit)
      expect(interviewRenderSpy.mock.calls.length).toBe(interviewRendersAfterFirstEdit)
      expect(reactMarkdownSpy).toHaveBeenCalledTimes(0)
      expect(statementRenderSpy).toHaveBeenCalledTimes(0)
      expect(setItemSpy).toHaveBeenCalledTimes(0)

      // Debounced localStorage write fires once after 300ms
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(setItemSpy).toHaveBeenCalledTimes(1)
      expect(setItemSpy).toHaveBeenCalledWith(
        'careersync:live-draft:sess-perf',
        expect.stringContaining(value)
      )
    } finally {
      setItemSpy.mockRestore()
    }
  })

  it('triggers zero workspace, Markdown, and Statement renders over 20 keystrokes in ScratchpadPane and flushes on pagehide', async () => {
    vi.useFakeTimers()
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true })
    const harnessRenderSpy = vi.fn()
    try {
      render(
        <LiveInterviewHarness
          initialState={makeActiveState(30, {
            mode: 'discussion',
            language: 'notes',
            initial_code: {},
            code: 'initial notes',
          })}
          onRender={harnessRenderSpy}
        />
      )
      await act(async () => {
        await Promise.resolve()
      })

      fireEvent.click(screen.getByRole('button', { name: 'Split' }))
      const scratchpad = screen.getByLabelText('Scratchpad', { selector: 'textarea' })

      // Initial edit transitions saveStatus 'saved' -> 'idle'
      fireEvent.change(scratchpad, { target: { value: 'n' } })

      const rendersAfterFirstEdit = harnessRenderSpy.mock.calls.length
      const interviewRendersAfterFirstEdit = interviewRenderSpy.mock.calls.length
      reactMarkdownSpy.mockClear()
      statementRenderSpy.mockClear()
      setItemSpy.mockClear()

      let notes = 'n'
      for (let i = 0; i < 20; i++) {
        notes += String.fromCharCode(97 + (i % 26))
        fireEvent.change(scratchpad, { target: { value: notes } })
      }

      expect(scratchpad).toHaveValue(notes)
      expect(harnessRenderSpy.mock.calls.length).toBe(rendersAfterFirstEdit)
      expect(interviewRenderSpy.mock.calls.length).toBe(interviewRendersAfterFirstEdit)
      expect(reactMarkdownSpy).toHaveBeenCalledTimes(0)
      expect(statementRenderSpy).toHaveBeenCalledTimes(0)
      expect(setItemSpy).toHaveBeenCalledTimes(0)

      // pagehide flushes pending local draft immediately before the 300ms window
      act(() => {
        window.dispatchEvent(new Event('pagehide'))
      })
      expect(setItemSpy).toHaveBeenCalledTimes(1)
      expect(setItemSpy).toHaveBeenCalledWith(
        'careersync:live-draft:sess-perf',
        expect.stringContaining(notes)
      )
    } finally {
      setItemSpy.mockRestore()
      fetchSpy.mockRestore()
    }
  })

  it('triggers zero workspace, Markdown, and Statement renders over 20 keystrokes in InterviewerPanel and CopilotPanel composers', async () => {
    const harnessRenderSpy = vi.fn()

    render(
      <LiveInterviewHarness
        initialState={makeActiveState(30, { copilot_log: makeCopilotLog(5) })}
        onRender={harnessRenderSpy}
      />
    )
    await act(async () => {
      await Promise.resolve()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Split' }))

    // 1) InterviewerPanel composer: 20 keystrokes
    const interviewerInput = screen.getByLabelText('Interview response')
    const baseHarnessRenders = harnessRenderSpy.mock.calls.length
    const baseInterviewRenders = interviewRenderSpy.mock.calls.length
    reactMarkdownSpy.mockClear()
    statementRenderSpy.mockClear()

    let reply = ''
    for (let i = 0; i < 20; i++) {
      reply += String.fromCharCode(97 + (i % 26))
      fireEvent.change(interviewerInput, { target: { value: reply } })
    }

    expect(interviewerInput).toHaveValue(reply)
    expect(harnessRenderSpy.mock.calls.length).toBe(baseHarnessRenders)
    expect(interviewRenderSpy.mock.calls.length).toBe(baseInterviewRenders)
    expect(reactMarkdownSpy).toHaveBeenCalledTimes(0)
    expect(statementRenderSpy).toHaveBeenCalledTimes(0)

    // 2) Switch to AI Assistant tab and type 20 characters in CopilotPanel composer
    fireEvent.click(screen.getByRole('tab', { name: /AI Assistant/i }))
    const copilotInput = screen.getByLabelText('Prompt for AI Assistant')
    const copilotBaseHarnessRenders = harnessRenderSpy.mock.calls.length
    const copilotBaseInterviewRenders = interviewRenderSpy.mock.calls.length
    reactMarkdownSpy.mockClear()
    statementRenderSpy.mockClear()

    let prompt = ''
    for (let i = 0; i < 20; i++) {
      prompt += String.fromCharCode(65 + (i % 26))
      fireEvent.change(copilotInput, { target: { value: prompt } })
    }

    expect(copilotInput).toHaveValue(prompt)
    expect(harnessRenderSpy.mock.calls.length).toBe(copilotBaseHarnessRenders)
    expect(interviewRenderSpy.mock.calls.length).toBe(copilotBaseInterviewRenders)
    expect(reactMarkdownSpy).toHaveBeenCalledTimes(0)
    expect(statementRenderSpy).toHaveBeenCalledTimes(0)
  })

  it('preserves unsent drafts across sidebar tab switches and restores rolled-back drafts without overwriting new input', async () => {
    render(
      <LiveInterviewHarness
        initialState={makeActiveState(2, { copilot_log: makeCopilotLog(1) })}
      />
    )
    await act(async () => {
      await Promise.resolve()
    })

    // Type in Interviewer composer, switch to AI Assistant, type there, and switch back
    const interviewerInput = screen.getByLabelText('Interview response')
    fireEvent.change(interviewerInput, { target: { value: 'Unsent interviewer reply' } })

    fireEvent.click(screen.getByRole('tab', { name: /AI Assistant/i }))
    const copilotInput = screen.getByLabelText('Prompt for AI Assistant')
    fireEvent.change(copilotInput, { target: { value: 'Unsent copilot prompt' } })

    fireEvent.click(screen.getByRole('tab', { name: /Interviewer/i }))
    expect(screen.getByLabelText('Interview response')).toHaveValue('Unsent interviewer reply')

    fireEvent.click(screen.getByRole('tab', { name: /AI Assistant/i }))
    expect(screen.getByLabelText('Prompt for AI Assistant')).toHaveValue('Unsent copilot prompt')

    // Pre-stream copilot failure restores prompt when composer is empty
    streamNamedSse.mockRejectedValueOnce(
      Object.assign(new Error('HTTP 429'), {
        status: 429,
        response: { status: 429, data: { detail: 'Please wait 2s between copilot messages.' } },
      })
    )
    await act(async () => {
      fireEvent.submit(screen.getByLabelText('Prompt for AI Assistant').closest('form'))
      await Promise.resolve()
    })
    expect(screen.getByLabelText('Prompt for AI Assistant')).toHaveValue('Unsent copilot prompt')

    // Switch back to Interviewer and verify HTTP 429 restores draft when empty
    fireEvent.click(screen.getByRole('tab', { name: /Interviewer/i }))
    streamNamedSse.mockRejectedValueOnce(
      Object.assign(new Error('HTTP 429'), {
        status: 429,
        response: { status: 429, data: { detail: 'Please wait 2s between interviewer turns.' } },
      })
    )
    await act(async () => {
      fireEvent.submit(screen.getByLabelText('Interview response').closest('form'))
      await Promise.resolve()
    })
    expect(screen.getByLabelText('Interview response')).toHaveValue('Unsent interviewer reply')

    // Rollback must NOT overwrite newly typed text in Interviewer composer
    let rejectTurn
    streamNamedSse.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectTurn = reject })
    )
    act(() => {
      fireEvent.submit(screen.getByLabelText('Interview response').closest('form'))
    })
    fireEvent.change(screen.getByLabelText('Interview response'), {
      target: { value: 'Fresh reply in progress' },
    })
    await act(async () => {
      rejectTurn(
        Object.assign(new Error('HTTP 429'), {
          status: 429,
          response: { status: 429, data: { detail: 'Please wait 2s between interviewer turns.' } },
        })
      )
      await Promise.resolve()
    })
    expect(screen.getByLabelText('Interview response')).toHaveValue('Fresh reply in progress')
  })

  it('benchmark: drops workspace renders, ReactMarkdown calls, and localStorage writes over 20 keystrokes with 30 turns and 10 copilot messages', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    try {
      // Baseline simulation: root useState for code + unmemoized 30 transcript turns & 10 copilot messages + per-keystroke localStorage write
      const turns = makeTranscript(30)
      const copilotMsgs = Array.from({ length: 10 }, (_, idx) => ({
        id: 100 + idx,
        text: `Copilot response ${idx + 1} with \`code\` and **bold**.`,
      }))
      const baselineWorkspaceRenderSpy = vi.fn()

      function UnoptimizedTypingBaseline() {
        const [code, setCode] = useState('')
        baselineWorkspaceRenderSpy()
        return (
          <div>
            <textarea
              data-testid="baseline-editor"
              value={code}
              onChange={(e) => {
                setCode(e.target.value)
                window.localStorage.setItem('baseline-draft', e.target.value)
              }}
            />
            {turns.map((turn) => (
              <ReactMarkdown key={turn.id}>{turn.text}</ReactMarkdown>
            ))}
            {copilotMsgs.map((msg) => (
              <ReactMarkdown key={msg.id}>{msg.text}</ReactMarkdown>
            ))}
          </div>
        )
      }

      const baseline = render(<UnoptimizedTypingBaseline />)
      baselineWorkspaceRenderSpy.mockClear()
      reactMarkdownSpy.mockClear()
      setItemSpy.mockClear()

      const baselineEditor = screen.getByTestId('baseline-editor')
      let baselineCode = ''
      for (let i = 0; i < 20; i++) {
        baselineCode += 'x'
        fireEvent.change(baselineEditor, { target: { value: baselineCode } })
      }
      const baselineRenders = baselineWorkspaceRenderSpy.mock.calls.length
      const baselineMarkdownCalls = reactMarkdownSpy.mock.calls.length
      const baselineStorageWrites = setItemSpy.mock.calls.length
      baseline.unmount()

      // Optimized implementation: external stores + memoized panels + 300ms debounced localStorage writes
      const optimizedHarnessRenderSpy = vi.fn()
      reactMarkdownSpy.mockClear()
      setItemSpy.mockClear()

      const optimized = render(
        <LiveInterviewHarness
          initialState={makeActiveState(30, { copilot_log: makeCopilotLog(5) })}
          onRender={optimizedHarnessRenderSpy}
        />
      )
      await act(async () => {
        await Promise.resolve()
      })

      const optimizedEditor = await screen.findByTestId('mock-editor')
      vi.useFakeTimers()

      // Initial edit transitions saveStatus 'saved' -> 'idle'
      fireEvent.change(optimizedEditor, { target: { value: 'x' } })

      optimizedHarnessRenderSpy.mockClear()
      interviewRenderSpy.mockClear()
      reactMarkdownSpy.mockClear()
      setItemSpy.mockClear()

      let optimizedCode = 'x'
      for (let i = 0; i < 20; i++) {
        optimizedCode += 'x'
        fireEvent.change(optimizedEditor, { target: { value: optimizedCode } })
      }
      act(() => {
        vi.advanceTimersByTime(300)
      })

      const optimizedHarnessRenders = optimizedHarnessRenderSpy.mock.calls.length
      const optimizedInterviewRenders = interviewRenderSpy.mock.calls.length
      const optimizedMarkdownCalls = reactMarkdownSpy.mock.calls.length
      const optimizedStorageWrites = setItemSpy.mock.calls.length
      optimized.unmount()

      expect(baselineRenders).toBe(20)
      expect(baselineMarkdownCalls).toBe(800) // 20 keystrokes * (30 transcript + 10 copilot)
      expect(baselineStorageWrites).toBe(20)

      expect(optimizedHarnessRenders).toBe(0)
      expect(optimizedInterviewRenders).toBe(0)
      expect(optimizedMarkdownCalls).toBe(0)
      expect(optimizedStorageWrites).toBe(1)
    } finally {
      setItemSpy.mockRestore()
    }
  })
})

function buildMultiBlockTokens(targetCount = 300) {
  const sections = [
    '## Complexity Overview\n\n',
    'An LRU cache combines a hash map with a doubly linked list so every lookup and eviction runs in **O(1)** time.\n\n',
    '- `get(key)` promotes the node to the head.\n- `put(key, value)` inserts at the head and evicts the tail when full.\n\n',
    '| Operation | Time | Space |\n| --- | --- | --- |\n| get | O(1) | O(1) |\n| put | O(1) | O(1) |\n\n',
    '```python\nclass Node:\n    def __init__(self, key, val):\n        self.key = key\n        self.val = val\n\n    def detach(self):\n        self.prev.next = self.next\n        self.next.prev = self.prev\n```\n\n',
    'Make sure sentinel head and tail nodes are linked at initialization so edge cases around empty lists vanish cleanly.\n\n',
    '~~~javascript\nfunction evictTail(tail) {\n  const lru = tail.prev;\n\n  lru.prev.next = tail;\n  tail.prev = lru.prev;\n  return lru.key;\n}\n~~~\n\n',
  ]
  const fullText = sections.join('')
  const chunkSize = Math.max(1, Math.floor(fullText.length / targetCount))
  const tokens = []
  let pos = 0
  while (pos < fullText.length && tokens.length < targetCount - 1) {
    tokens.push(fullText.slice(pos, pos + chunkSize))
    pos += chunkSize
  }
  if (pos < fullText.length) tokens.push(fullText.slice(pos))
  while (tokens.length < targetCount) {
    tokens.push(' note')
  }
  return { tokens, fullText: tokens.join('') }
}

describe('Frame-batched streaming store and block-level Markdown', () => {
  it('benchmark: 300-token SSE stream keeps Interview root renders at 0, drops parsed chars from O(T^2) to O(T), and bounds scrollHeight reads by frame count', async () => {
    vi.useFakeTimers()
    const { tokens, fullText } = buildMultiBlockTokens(300)
    expect(tokens).toHaveLength(300)

    // 1. Baseline: per-token state update, full-string ReactMarkdown reparse, synchronous scrollHeight read
    let baselineRootRenders = 0
    let baselineScrollReads = 0
    let pushBaselineToken
    function UnbatchedStreamingBaseline() {
      const [text, setText] = useState('')
      baselineRootRenders += 1
      pushBaselineToken = (delta) => setText((prev) => prev + delta)
      useEffect(() => {
        if (text) baselineScrollReads += 1
      }, [text])
      return (
        <div>
          <ReactMarkdown>{text}</ReactMarkdown>
        </div>
      )
    }

    reactMarkdownSpy.mockClear()
    const baseline = render(<UnbatchedStreamingBaseline />)
    const baselineInitialRenders = baselineRootRenders
    reactMarkdownSpy.mockClear()
    baselineScrollReads = 0

    for (const delta of tokens) {
      act(() => {
        pushBaselineToken(delta)
      })
    }

    const baselineMidStreamRenders = baselineRootRenders - baselineInitialRenders
    const baselineParsedChars = reactMarkdownSpy.mock.calls.reduce(
      (sum, [arg]) => sum + String(arg ?? '').length,
      0
    )
    baseline.unmount()

    // 2. Optimized: frame-batched external store + block-level Markdown + rAF-coalesced scroll
    const rafQueue = []
    let nextRafId = 1
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++
      rafQueue.push({ id, cb, cancelled: false })
      return id
    })
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      const entry = rafQueue.find((item) => item.id === id)
      if (entry) entry.cancelled = true
    })
    const flushFrame = () => {
      const batch = rafQueue.splice(0, rafQueue.length)
      for (const item of batch) {
        if (!item.cancelled) item.cb(performance.now())
      }
    }

    let emitEvent
    let resolveStream
    streamNamedSse.mockImplementationOnce(
      (_endpoint, _params, _body, { onEvent }) =>
        new Promise((resolve) => {
          emitEvent = onEvent
          resolveStream = resolve
        })
    )

    const harnessRenderSpy = vi.fn()
    reactMarkdownSpy.mockClear()
    const optimized = render(
      <LiveInterviewHarness
        initialState={makeActiveState(10)}
        onRender={harnessRenderSpy}
      />
    )

    try {
      await act(async () => {
        await Promise.resolve()
      })

      // Flush initial scroll rAF from mount
      act(() => {
        flushFrame()
      })

      const feedEl = screen.getByText(/Turn 1:/).closest('[data-scrollable-region]')
      expect(feedEl).not.toBeNull()
      let optimizedScrollReads = 0
      Object.defineProperty(feedEl, 'scrollHeight', {
        configurable: true,
        get() {
          optimizedScrollReads += 1
          return 1200
        },
      })

      // Start an interviewer turn
      const input = screen.getByLabelText('Interview response')
      fireEvent.change(input, { target: { value: 'Walk me through LRU eviction.' } })
      await act(async () => {
        fireEvent.submit(input.closest('form'))
        await Promise.resolve()
      })

      // Flush the candidate-turn scroll rAF before measuring mid-stream tokens
      act(() => {
        flushFrame()
      })

      const rendersBeforeTokens = harnessRenderSpy.mock.calls.length
      reactMarkdownSpy.mockClear()
      optimizedScrollReads = 0

      // Replay 300 tokens across 30 animation frames (10 tokens per frame)
      const TOKENS_PER_FRAME = 10
      const frameCount = Math.ceil(tokens.length / TOKENS_PER_FRAME)
      for (let f = 0; f < frameCount; f++) {
        const start = f * TOKENS_PER_FRAME
        const end = Math.min(tokens.length, start + TOKENS_PER_FRAME)
        act(() => {
          for (let i = start; i < end; i++) {
            emitEvent('token', { delta: tokens[i] })
          }
          // One animation frame flushes the stream store snapshot, and a second
          // coalesces the scrollHeight update scheduled by the leaf effect.
          flushFrame()
          flushFrame()
        })
      }

      const optimizedMidStreamRootRenders = harnessRenderSpy.mock.calls.length - rendersBeforeTokens
      const optimizedParsedChars = reactMarkdownSpy.mock.calls.reduce(
        (sum, [arg]) => sum + String(arg ?? '').length,
        0
      )
      const optimizedMidStreamScrollReads = optimizedScrollReads

      // Complete the stream and commit the finalized turn once
      await act(async () => {
        emitEvent('turn_complete', { turn_id: '42', phase_ended: false })
        resolveStream()
        await Promise.resolve()
      })
      act(() => {
        flushFrame()
      })

      // Verify rendered content is committed cleanly
      expect(screen.getByText('Complexity Overview')).toBeInTheDocument()
      expect(screen.getByText(/sentinel head and tail nodes/i)).toBeInTheDocument()

      // Before-and-after assertions:
      // 1. Interview root renders drop from 300 (1 per token) to 0 during mid-stream tokens
      expect(baselineMidStreamRenders).toBe(300)
      expect(optimizedMidStreamRootRenders).toBe(0)

      // 2. ReactMarkdown total parsed chars drop from O(T^2) to O(T)
      expect(baselineParsedChars).toBeGreaterThan(fullText.length * 100)
      expect(optimizedParsedChars).toBeLessThan(baselineParsedChars / 10)
      expect(optimizedParsedChars).toBeLessThan(fullText.length * 10)

      // 3. scrollHeight layout reads are bounded by frame count rather than token count
      expect(baselineScrollReads).toBe(300)
      expect(optimizedMidStreamScrollReads).toBeLessThanOrEqual(frameCount)
      expect(optimizedMidStreamScrollReads).toBeGreaterThan(0)
    } finally {
      optimized.unmount()
      rafSpy.mockRestore()
      cafSpy.mockRestore()
    }
  })

  it('matches single-pass ReactMarkdown DOM for multi-block Markdown with GFM tables, lists, and fenced code blocks', () => {
    const complexReply = [
      '# Cache Design',
      '',
      'Use a **hash map** and a *doubly linked list* for `O(1)` operations.',
      '',
      '- Lookup by key in O(1)',
      '- Evict least-recently-used tail in O(1)',
      '',
      '| Method | Complexity | Notes |',
      '| --- | --- | --- |',
      '| `get` | O(1) | Moves node to head |',
      '| `put` | O(1) | Evicts tail when at capacity |',
      '',
      '```python',
      'class LRUCache:',
      '    def __init__(self, cap):',
      '        self.cap = cap',
      '',
      '    def get(self, key):',
      '        return -1',
      '```',
      '',
      '~~~js',
      'const a = 1;',
      '',
      'const b = 2;',
      '~~~',
    ].join('\n')

    // Ensure blank lines inside ``` and ~~~ fences are NOT split into broken blocks
    const blocks = splitMarkdownBlocks(complexReply)
    expect(blocks).toHaveLength(6)
    expect(blocks[4]).toContain('self.cap = cap\n\n    def get')
    expect(blocks[5]).toContain('const a = 1;\n\nconst b = 2;')

    const onCopy = vi.fn()
    const singlePass = render(<Markdown text={complexReply} onCopy={onCopy} />)
    const singlePassBlocks = Array.from(singlePass.container.firstChild.children).map((el) => el.outerHTML)
    singlePass.unmount()

    const blockPass = render(<Markdown text={complexReply} onCopy={onCopy} streaming />)
    const blockPassBlocks = Array.from(blockPass.container.firstChild.children).map((el) => el.outerHTML)
    blockPass.unmount()

    expect(blockPassBlocks).toEqual(singlePassBlocks)
  })

  it('hides CopilotPanel typing indicator on first streamed token and keeps CopyButton audit logging working mid-stream', async () => {
    const rafQueue = []
    let nextRafId = 1
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++
      rafQueue.push({ id, cb, cancelled: false })
      return id
    })
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      const entry = rafQueue.find((item) => item.id === id)
      if (entry) entry.cancelled = true
    })
    const flushFrames = () => {
      while (rafQueue.length > 0) {
        const batch = rafQueue.splice(0, rafQueue.length)
        for (const item of batch) {
          if (!item.cancelled) item.cb(performance.now())
        }
      }
    }

    let emitCopilot
    let resolveCopilot
    streamNamedSse.mockImplementationOnce(
      (_endpoint, _params, _body, { onEvent }) =>
        new Promise((resolve) => {
          emitCopilot = onEvent
          resolveCopilot = resolve
        })
    )

    function CopilotHarness() {
      const iv = useLiveInterview()
      useEffect(() => {
        void iv.resumeFrom(makeActiveState(2))
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])
      return <CopilotPanel iv={iv} />
    }

    const { container, unmount } = render(<CopilotHarness />)
    try {
      await act(async () => {
        await Promise.resolve()
      })

      const input = screen.getByLabelText('Prompt for AI Assistant')
      fireEvent.change(input, { target: { value: 'Show a Python heap snippet' } })
      await act(async () => {
        fireEvent.submit(input.closest('form'))
        await Promise.resolve()
      })

      // Before first token arrives, typing indicator dots are shown
      expect(container.querySelectorAll('.typing-dot').length).toBe(3)

      // First block (fenced code block) streams in
      act(() => {
        emitCopilot('token', { delta: '```python\nimport heapq\n\nheapq.heappush(h, 1)\n```\n\n' })
        flushFrames()
      })

      // Typing indicator disappears on first token
      expect(container.querySelectorAll('.typing-dot').length).toBe(0)

      // CopyButton works mid-stream on the completed code block and logs AI_ASSIST_USED
      const copyBtn = screen.getByRole('button', { name: 'Copy' })
      expect(copyBtn).toBeInTheDocument()
      await act(async () => {
        fireEvent.click(copyBtn)
        await Promise.resolve()
      })
      expect(api.post).toHaveBeenCalledWith(
        '/api/live-interview/sess-perf/events',
        expect.objectContaining({
          events: [
            expect.objectContaining({
              type: 'AI_ASSIST_USED',
              prompt: 'Show a Python heap snippet',
              response_summary: 'import heapq\n\nheapq.heappush(h, 1)',
              pasted: true,
            }),
          ],
        })
      )

      // Stream a second paragraph — the completed code block must NOT be reparsed
      reactMarkdownSpy.mockClear()
      act(() => {
        emitCopilot('token', { delta: 'This maintains the min-heap invariant.' })
        flushFrames()
      })
      expect(reactMarkdownSpy).toHaveBeenCalledTimes(1)
      expect(reactMarkdownSpy).toHaveBeenCalledWith('This maintains the min-heap invariant.')

      // Finish stream and verify finalized message commits cleanly
      await act(async () => {
        resolveCopilot()
        await Promise.resolve()
      })
      act(() => {
        flushFrames()
      })
      expect(screen.getByText('This maintains the min-heap invariant.')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument()
    } finally {
      unmount()
      rafSpy.mockRestore()
      cafSpy.mockRestore()
    }
  })

  it('omits aria-controls on inactive tabs and when the execution output drawer is collapsed', async () => {
    const { container } = render(
      <LiveInterviewHarness
        initialState={makeActiveState(2, { execution_enabled: true })}
      />
    )

    await act(async () => {
      await Promise.resolve()
    })

    const assertNoDanglingAriaControls = () => {
      const elements = container.querySelectorAll('[aria-controls]')
      for (const el of elements) {
        const targetId = el.getAttribute('aria-controls')
        expect(document.getElementById(targetId)).not.toBeNull()
      }
    }

    const casesTab = screen.getByRole('tab', { name: 'Test Cases' })
    const consoleTab = screen.getByRole('tab', { name: 'Console Output' })
    const toggleDrawerBtn = screen.getByRole('button', {
      name: 'Collapse or expand output drawer',
    })

    expect(casesTab).toHaveAttribute('aria-controls', 'interview-drawer-cases-panel')
    expect(consoleTab).not.toHaveAttribute('aria-controls')
    expect(screen.getByRole('tab', { name: 'Problem Statement' })).not.toHaveAttribute(
      'aria-controls'
    )
    expect(screen.getByRole('tab', { name: 'AI Assistant' })).not.toHaveAttribute(
      'aria-controls'
    )
    assertNoDanglingAriaControls()

    // Collapse the output drawer: TabPanels unmount, so drawer tabs must omit aria-controls
    fireEvent.click(toggleDrawerBtn)
    expect(toggleDrawerBtn).toHaveAttribute('aria-expanded', 'false')
    expect(casesTab).not.toHaveAttribute('aria-controls')
    expect(consoleTab).not.toHaveAttribute('aria-controls')
    assertNoDanglingAriaControls()

    // Re-expand the output drawer: active drawer tab restores valid aria-controls
    fireEvent.click(toggleDrawerBtn)
    expect(toggleDrawerBtn).toHaveAttribute('aria-expanded', 'true')
    expect(casesTab).toHaveAttribute('aria-controls', 'interview-drawer-cases-panel')
    expect(consoleTab).not.toHaveAttribute('aria-controls')
    assertNoDanglingAriaControls()
  })
})

describe('Whiteboard ref store, version-gated debounced serialization, and tab-switch flush', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    excalidrawPropsRef.current = null
    serializeWhiteboardSpy.mockClear()
    window.localStorage.removeItem('careersync:live-draft:sess-perf')
  })

  afterEach(() => {
    vi.useRealTimers()
    window.localStorage.removeItem('careersync:live-draft:sess-perf')
  })

  it('benchmark: 60 pointer-drag frames trigger 0 Interview renders, <=1 serializeWhiteboardScene call, 1 debounced localStorage write, and preserve elements across tab switch', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    const harnessRenderSpy = vi.fn()
    try {
      render(
        <LiveInterviewHarness
          initialState={makeActiveState(30, {
            mode: 'discussion',
            language: 'notes',
            initial_code: {},
            code: 'architecture notes',
            whiteboard: { scene_json: '', summary: '', element_count: 0 },
          })}
          onRender={harnessRenderSpy}
        />
      )
      await act(async () => {
        await Promise.resolve()
      })

      // Switch to Whiteboard tab and let lazy WhiteboardPane mount
      fireEvent.click(screen.getByRole('tab', { name: 'Whiteboard' }))
      await screen.findByTestId('mock-excalidraw')

      vi.useFakeTimers()

      // Seed one edit so saveStatus transitions 'saved' -> 'idle' before measuring continuous drag
      act(() => {
        excalidrawPropsRef.current.onChange([
          { id: 'seed', type: 'rectangle', x: 10, y: 10, version: 1, versionNonce: 1 },
        ])
        vi.advanceTimersByTime(600)
      })

      const rendersBeforeDrag = harnessRenderSpy.mock.calls.length
      const interviewRendersBeforeDrag = interviewRenderSpy.mock.calls.length
      const whiteboardRendersBeforeDrag = excalidrawRenderSpy.mock.calls.length
      serializeWhiteboardSpy.mockClear()
      setItemSpy.mockClear()
      reactMarkdownSpy.mockClear()

      // Pure pan/zoom/selection events with unchanged element version/versionNonce
      for (let i = 0; i < 20; i += 1) {
        act(() => {
          excalidrawPropsRef.current.onChange(
            [{ id: 'seed', type: 'rectangle', x: 10, y: 10, version: 1, versionNonce: 1 }],
            { scrollX: i * 15, scrollY: i * 8 }
          )
        })
      }
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(serializeWhiteboardSpy).toHaveBeenCalledTimes(0)
      expect(setItemSpy).toHaveBeenCalledTimes(0)
      expect(interviewRenderSpy.mock.calls.length).toBe(interviewRendersBeforeDrag)

      // 60 consecutive pointer-drag frames (~16ms each)
      for (let frame = 1; frame <= 60; frame += 1) {
        act(() => {
          excalidrawPropsRef.current.onChange([
            {
              id: 'seed',
              type: 'rectangle',
              x: 10 + frame * 5,
              y: 10 + frame * 2,
              version: 1 + frame,
              versionNonce: 100 + frame,
            },
          ])
          vi.advanceTimersByTime(16)
        })
      }

      // During continuous drag: 0 serializations, 0 localStorage writes, 0 Interview or WhiteboardPane renders
      expect(serializeWhiteboardSpy).toHaveBeenCalledTimes(0)
      expect(setItemSpy).toHaveBeenCalledTimes(0)
      expect(harnessRenderSpy.mock.calls.length).toBe(rendersBeforeDrag)
      expect(interviewRenderSpy.mock.calls.length).toBe(interviewRendersBeforeDrag)
      expect(excalidrawRenderSpy.mock.calls.length).toBe(whiteboardRendersBeforeDrag)
      expect(reactMarkdownSpy).toHaveBeenCalledTimes(0)

      // After 250ms debounce window: exactly 1 serializeWhiteboardScene call, still 0 Interview or WhiteboardPane renders
      act(() => {
        vi.advanceTimersByTime(250)
      })
      expect(serializeWhiteboardSpy).toHaveBeenCalledTimes(1)
      expect(setItemSpy).toHaveBeenCalledTimes(0)
      expect(interviewRenderSpy.mock.calls.length).toBe(interviewRendersBeforeDrag)
      expect(excalidrawRenderSpy.mock.calls.length).toBe(whiteboardRendersBeforeDrag)

      // After 300ms DRAFT_DEBOUNCE_MS: exactly 1 localStorage.setItem call
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(setItemSpy).toHaveBeenCalledTimes(1)
      expect(setItemSpy.mock.calls[0][0]).toBe('careersync:live-draft:sess-perf')
      const persistedDraft = JSON.parse(setItemSpy.mock.calls[0][1])
      expect(persistedDraft.whiteboardScene).toContain('"x":310')

      // Draw another shape and immediately switch tabs within the 250ms debounce window
      act(() => {
        excalidrawPropsRef.current.onChange([
          { id: 'seed', type: 'rectangle', x: 310, y: 130, version: 61, versionNonce: 160 },
          { id: 'new-box', type: 'rectangle', x: 400, y: 200, version: 1, versionNonce: 777 },
        ])
      })

      fireEvent.click(screen.getByRole('tab', { name: 'Scratchpad' }))
      expect(screen.queryByTestId('mock-excalidraw')).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('tab', { name: 'Whiteboard' }))
      expect(screen.getByTestId('mock-excalidraw')).toBeInTheDocument()
      expect(excalidrawPropsRef.current.initialData.elements).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'new-box', x: 400, y: 200 })])
      )
    } finally {
      setItemSpy.mockRestore()
    }
  })
})
