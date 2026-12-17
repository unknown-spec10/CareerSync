import { memo, useEffect, useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent } from '@testing-library/react'

const { reactMarkdownSpy, statementRenderSpy, interviewRenderSpy } = vi.hoisted(() => ({
  reactMarkdownSpy: vi.fn(),
  statementRenderSpy: vi.fn(),
  interviewRenderSpy: vi.fn(),
}))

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
      const scratchpad = screen.getByLabelText('Design notes')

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
