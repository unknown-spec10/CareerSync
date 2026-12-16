import { memo, useEffect, useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent } from '@testing-library/react'

const { reactMarkdownSpy, statementRenderSpy } = vi.hoisted(() => ({
  reactMarkdownSpy: vi.fn(),
  statementRenderSpy: vi.fn(),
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

vi.mock('./EditorPane', () => ({
  default: memo(function MockEditorPane({ code }) {
    return <div data-testid="mock-editor">{code}</div>
  }),
}))

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn().mockResolvedValue({ data: {} }) },
}))

vi.mock('../../../shared/api/streamNamedSse', () => ({
  streamNamedSse: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../../shared/hooks/useCachedQuery', () => ({
  CACHE_KEYS: {
    credits: 'credits',
    user: 'user',
    applications: 'applications',
  },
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

function makeActiveState(turnCount = 30) {
  return {
    status: 'active',
    session_id: 'sess-perf',
    problem: {
      id: 'lru-cache',
      title: 'Design an LRU Cache',
      statement:
        '# Design an LRU Cache\n\nImplement `get` and `put` in **O(1)** time.',
      difficulty: 'medium',
    },
    initial_code: {
      python: 'class LRUCache:\n    pass',
      javascript: '',
      cpp: '',
    },
    language: 'python',
    code: 'class LRUCache:\n    pass',
    phase: 'CORE_TASK',
    remaining_sec: 2700,
    duration_sec: 2700,
    transcript: makeTranscript(turnCount),
    execution_enabled: false,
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
      />,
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
    expect(copySnippet).toHaveBeenCalledWith(
      'How do I sort a list?',
      'items = sorted(nums)',
    )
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
      idx === initialTurns.length - 1
        ? { ...t, text: `${t.text} more tokens` }
        : t,
    )
    rerender(<InterviewerPanel iv={{ ...baseIv, transcript: updatedTurns }} />)

    expect(reactMarkdownSpy).toHaveBeenCalledTimes(1)
    expect(reactMarkdownSpy).toHaveBeenCalledWith(
      updatedTurns[updatedTurns.length - 1].text,
    )
  })

  it('benchmark: drops ReactMarkdown invocations over 30 ticks with 30 turns from O(N) per tick to 0', async () => {
    vi.useFakeTimers()

    // Baseline simulation: root useState 1 Hz tick re-rendering 30 unmemoized ReactMarkdown items
    const turns = makeTranscript(30)
    function UnoptimizedBaseline() {
      const [remainingSec, setRemainingSec] = useState(2700)
      useEffect(() => {
        const id = setInterval(
          () => setRemainingSec((s) => Math.max(0, s - 1)),
          1000,
        )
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
    const optimized = render(
      <LiveInterviewHarness initialState={makeActiveState(30)} />,
    )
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
