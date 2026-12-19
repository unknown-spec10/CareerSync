import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
  apiUrl: (p) => p,
}))
vi.mock('../../../shared/api/streamNamedSse', () => ({ streamNamedSse: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../../shared/hooks/useCachedQuery', () => ({
  CACHE_KEYS: { credits: 'credits', user: 'user', applications: 'applications' },
  invalidate: vi.fn(),
}))
const { mockUseAudioRecorder } = vi.hoisted(() => ({
  mockUseAudioRecorder: vi.fn(),
}))

vi.mock('./useAudioRecorder', () => ({
  default: (...args) => mockUseAudioRecorder(...args),
}))

import api from '../../../shared/api/api'
import { invalidate } from '../../../shared/hooks/useCachedQuery'
import { streamNamedSse } from '../../../shared/api/streamNamedSse'
import useLiveInterview from './useLiveInterview'

function makeRecorderMock(overrides = {}) {
  return {
    status: 'idle',
    error: null,
    errorRef: { current: null },
    recordStartedAt: null,
    recordLimit: 55,
    recordLimitHit: false,
    micStream: null,
    isSpeechSupported: false,
    startRecording: vi.fn().mockResolvedValue(true),
    stopRecording: vi.fn().mockResolvedValue(null),
    clearRecorder: vi.fn(),
    ...overrides,
  }
}

const activeState = (status) => ({
  status,
  session_id: 'sess-9',
  problem: { id: 'lru-cache', title: 'Design an LRU Cache', statement: 's', difficulty: 'medium' },
  initial_code: { python: 'py', javascript: 'js', cpp: 'cpp' },
  language: 'python',
  code: 'x = 1',
  phase: 'INTRO',
  remaining_sec: 2700,
  duration_sec: 2700,
  transcript: [],
  execution_enabled: false,
})

beforeEach(() => {
  vi.clearAllMocks()
  mockUseAudioRecorder.mockReturnValue(makeRecorderMock())
})

describe('useLiveInterview resume/join', () => {
  it('resumeFrom auto-starts a CREATED session before any turn can 409', async () => {
    api.post.mockResolvedValue({ data: {} })
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom(activeState('created'))
    })

    expect(api.post).toHaveBeenCalledWith('/api/live-interview/sess-9/start')
    expect(result.current.session.session_id).toBe('sess-9')
    expect(result.current.codeByLang.python).toBe('x = 1')
  })

  it('resumeFrom does not re-start an already ACTIVE session', async () => {
    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })
    expect(api.post).not.toHaveBeenCalled()
    expect(result.current.session.session_id).toBe('sess-9')
  })

  it('join creates then starts, returning the created session id', async () => {
    api.post
      .mockResolvedValueOnce({ data: { session_id: 'sess-42', status: 'created', mode: 'coding', execution_enabled: false } })
      .mockResolvedValueOnce({ data: {} })
    const { result } = renderHook(() => useLiveInterview())

    let created
    await act(async () => {
      created = await result.current.join({ problemSlug: 'merge-intervals', language: 'cpp' })
    })

    expect(created.session_id).toBe('sess-42')
    expect(api.post.mock.calls[0][0]).toBe('/api/live-interview/sessions')
    expect(api.post.mock.calls[0][1]).toEqual({ problem_slug: 'merge-intervals', language: 'cpp' })
    expect(api.post.mock.calls[1][0]).toBe('/api/live-interview/sess-42/start')
    // The charge happens at create, so the wallet's cached read is invalidated.
    expect(invalidate).toHaveBeenCalledWith('credits')
  })

  it('join carries the role into the create payload', async () => {
    api.post
      .mockResolvedValueOnce({ data: { session_id: 'sess-43', status: 'created', mode: 'coding' } })
      .mockResolvedValueOnce({ data: {} })
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.join({
        problemSlug: 'lru-cache',
        roleTitle: 'Backend Engineer',
        roleSkills: ['Redis'],
      })
    })

    expect(api.post.mock.calls[0][1]).toEqual({
      problem_slug: 'lru-cache',
      language: 'python',
      role_title: 'Backend Engineer',
      role_skills: ['Redis'],
    })
  })

  it('resumeFrom keeps a discussion session on the notes pane', async () => {
    api.post.mockResolvedValue({ data: {} })
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom({
        ...activeState('active'),
        mode: 'discussion',
        language: 'notes',
        initial_code: {},
        code: 'requirements: retries',
        role: { source: 'manual', title: 'Platform / DevOps Engineer', skills: ['kubernetes'] },
      })
    })

    expect(result.current.mode).toBe('discussion')
    expect(result.current.language).toBe('notes')
    expect(result.current.codeByLang.notes).toBe('requirements: retries')
    expect(result.current.session.role.title).toBe('Platform / DevOps Engineer')
  })

  it('an unstarted CREATED session takes the role and mode it was created for', async () => {
    api.post.mockResolvedValue({ data: {} })
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom({
        ...activeState('created'),
        mode: 'coding',
        role: { source: 'job', title: 'Backend Engineer', company: 'Acme', skills: [] },
      })
    })

    expect(result.current.session.role.company).toBe('Acme')
    expect(result.current.mode).toBe('coding')
  })

  it('resumeFrom rehydrates copilot thread from copilot_log', async () => {
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom({
        ...activeState('active'),
        copilot_log: [
          {
            ts: '02:15',
            prompt: 'How do I use heapq in Python?',
            response: 'Use `heapq.heappush` and `heapq.heappop` on a list.',
            snippet_copied: true,
          },
        ],
      })
    })

    expect(result.current.copilot).toHaveLength(2)
    expect(result.current.copilot[0]).toMatchObject({
      role: 'user',
      text: 'How do I use heapq in Python?',
      ts: '02:15',
    })
    expect(result.current.copilot[1]).toMatchObject({
      role: 'assistant',
      text: 'Use `heapq.heappush` and `heapq.heappop` on a list.',
      prompt: 'How do I use heapq in Python?',
      ts: '02:15',
    })
  })
})

describe('useLiveInterview lobby state and turn pacing', () => {
  it('reports a missing applicant profile as needs-profile, not an empty bank', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 404, data: { detail: 'Applicant profile not found.' } },
    })
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.loadProblems({})
    })

    expect(result.current.needsProfile).toBe(true)
  })

  it('does not mistake a hidden job 404 for a missing profile', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 404, data: { detail: 'Job not found.' } },
    })
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.loadProblems({ jobId: 999 })
    })

    expect(result.current.needsProfile).toBe(false)
  })

  it('clears needs-profile once the bank loads for an existing profile', async () => {
    api.get
      .mockRejectedValueOnce({
        response: { status: 404, data: { detail: 'Applicant profile not found.' } },
      })
      .mockResolvedValueOnce({
        data: {
          problems: [],
          ranked: [],
          roles: [],
          role: null,
          recommended_mode: 'coding',
          execution_enabled: false,
        },
      })
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.loadProblems({})
    })
    await act(async () => {
      await result.current.loadProblems({})
    })

    expect(result.current.needsProfile).toBe(false)
  })

  it('records readable errors when the problem or history reads fail', async () => {
    api.get.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Interview service unavailable' } },
    })
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.loadProblems({})
    })
    expect(result.current.problemsError).toBe('Interview service unavailable')
    expect(result.current.needsProfile).toBe(false)

    api.get.mockRejectedValueOnce(new Error('Network Error'))
    await act(async () => {
      await result.current.refreshHistory()
    })
    expect(result.current.historyError).toMatch(/could not load recent interviews/i)
  })

  it('restores a 429-rejected reply instead of leaving a phantom turn', async () => {
    api.post.mockResolvedValue({ data: {} })
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    streamNamedSse.mockRejectedValueOnce(
      Object.assign(new Error('HTTP 429'), {
        status: 429,
        response: {
          status: 429,
          data: { detail: 'Please wait 2s between interviewer turns.' },
        },
      })
    )

    await act(async () => {
      result.current.send('and then once deletes its own key')
    })

    await waitFor(() => expect(result.current.notice).toContain('Please wait 2s'))
    expect(
      result.current.transcript.some(
        (turn) => turn.role === 'candidate' && turn.text === 'and then once deletes its own key'
      )
    ).toBe(false)
    expect(result.current.draft).toBe('and then once deletes its own key')
  })

  it('endInterview propagates /end failures and resets ended guard so retry succeeds', async () => {
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    const networkErr = new Error('Network Error')
    api.post.mockRejectedValueOnce(networkErr)

    await act(async () => {
      await expect(result.current.endInterview()).rejects.toThrow('Network Error')
    })
    expect(result.current.ended).toBe(false)

    api.post.mockResolvedValueOnce({ data: { session_id: 'sess-9', status: 'evaluating' } })
    let sid
    await act(async () => {
      sid = await result.current.endInterview()
    })
    expect(sid).toBe('sess-9')
    expect(result.current.ended).toBe(true)
    expect(api.post).toHaveBeenCalledTimes(2)
  })
})

function setVisibilityState(state) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('useLiveInterview clock store and hidden-tab timer pause', () => {
  it('pauses 1s clock and 5s idle intervals while hidden and reconciles wall-clock time on visible', async () => {
    vi.useFakeTimers()
    try {
      setVisibilityState('visible')
      const { result } = renderHook(() => useLiveInterview())

      await act(async () => {
        await result.current.resumeFrom({
          ...activeState('active'),
          phase: 'CORE_TASK',
          remaining_sec: 2700,
          duration_sec: 2700,
        })
      })

      const listener = vi.fn()
      const unsubscribe = result.current.subscribeClock(listener)

      // 3 visible ticks fire normally
      act(() => {
        vi.advanceTimersByTime(3000)
      })
      expect(result.current.getRemainingSec()).toBe(2697)
      expect(listener).toHaveBeenCalledTimes(3)
      listener.mockClear()

      // Switch tab to hidden: both 1s tick and 5s idle intervals stop
      act(() => {
        setVisibilityState('hidden')
      })
      act(() => {
        vi.advanceTimersByTime(15_000)
      })
      expect(listener).not.toHaveBeenCalled()
      expect(result.current.getRemainingSec()).toBe(2697)
      expect(streamNamedSse).not.toHaveBeenCalled()

      // Return to visible: immediately reconciles 15s elapsed from wall-clock deadline
      act(() => {
        setVisibilityState('visible')
      })
      expect(result.current.getRemainingSec()).toBe(2682)
      expect(listener).toHaveBeenCalledTimes(1)
      expect(result.current.clock()).toBe('00:18')

      // Further visible ticks continue normally
      act(() => {
        vi.advanceTimersByTime(2000)
      })
      expect(result.current.getRemainingSec()).toBe(2680)
      expect(listener).toHaveBeenCalledTimes(3)

      unsubscribe()
    } finally {
      setVisibilityState('visible')
      vi.useRealTimers()
    }
  })

  it('does not fire IDLE_TRIGGER while hidden and guards visibilitycheck with copilotBusyRef', async () => {
    vi.useFakeTimers()
    try {
      setVisibilityState('visible')
      const { result } = renderHook(() => useLiveInterview())

      await act(async () => {
        await result.current.resumeFrom({
          ...activeState('active'),
          phase: 'CORE_TASK',
          remaining_sec: 2700,
          duration_sec: 2700,
        })
      })

      // Hide tab and wait > 90s — 5s idle interval is paused so no IDLE_TRIGGER fires
      act(() => {
        setVisibilityState('hidden')
      })
      act(() => {
        vi.advanceTimersByTime(95_000)
      })
      expect(streamNamedSse).not.toHaveBeenCalled()

      // Start an in-flight copilot request so copilotBusyRef is true
      let resolveCopilot
      streamNamedSse.mockImplementationOnce(
        () => new Promise((resolve) => { resolveCopilot = resolve })
      )
      act(() => {
        void result.current.askCopilot('help with complexity')
      })
      expect(streamNamedSse).toHaveBeenCalledTimes(1)
      expect(streamNamedSse.mock.calls[0][0]).toBe('liveCopilot')

      // Returning to visible while copilot is busy must NOT fire IDLE_TRIGGER
      act(() => {
        setVisibilityState('visible')
      })
      expect(streamNamedSse).toHaveBeenCalledTimes(1)

      // Finish copilot stream, hide again, wait 95s, return to visible -> IDLE_TRIGGER fires
      await act(async () => {
        resolveCopilot()
        await Promise.resolve()
      })
      act(() => {
        setVisibilityState('hidden')
      })
      act(() => {
        vi.advanceTimersByTime(95_000)
      })
      expect(streamNamedSse).toHaveBeenCalledTimes(1)

      await act(async () => {
        setVisibilityState('visible')
        await Promise.resolve()
      })
      expect(streamNamedSse).toHaveBeenCalledTimes(2)
      expect(streamNamedSse.mock.calls[1][0]).toBe('liveTurn')
      expect(streamNamedSse.mock.calls[1][2]).toMatchObject({ trigger: 'IDLE_TRIGGER' })
    } finally {
      setVisibilityState('visible')
      vi.useRealTimers()
    }
  })

  it('re-anchors clock on state_sync and resets on reset()', async () => {
    vi.useFakeTimers()
    try {
      setVisibilityState('visible')
      const { result } = renderHook(() => useLiveInterview())

      await act(async () => {
        await result.current.resumeFrom({
          ...activeState('active'),
          remaining_sec: 2700,
          duration_sec: 2700,
        })
      })

      streamNamedSse.mockImplementationOnce(async (_name, _params, _body, { onEvent }) => {
        onEvent('state_sync', { phase: 'CORE_TASK', remaining_sec: 1500 })
      })

      await act(async () => {
        result.current.send('ready to code')
      })

      expect(result.current.getRemainingSec()).toBe(1500)
      expect(result.current.clock()).toBe('20:00')

      act(() => {
        vi.advanceTimersByTime(5000)
      })
      expect(result.current.getRemainingSec()).toBe(1495)

      act(() => {
        result.current.reset()
      })
      expect(result.current.getRemainingSec()).toBe(2700)
    } finally {
      setVisibilityState('visible')
      vi.useRealTimers()
    }
  })
})

describe('useLiveInterview copilot error handling and prompt rollback', () => {
  const makeHttpError = (status, detail) =>
    Object.assign(new Error(`HTTP ${status}`), {
      status,
      response: { status, data: { detail } },
    })

  it.each([
    ['pacing', 'Please wait 2s between copilot messages.'],
    ['session cap', 'This live session has reached its copilot call limit.'],
    ['concurrency', 'A copilot request is already in progress for this session.'],
  ])(
    'surfaces HTTP 429 %s detail in copilotNotice, announces it, isolates interviewer notice, and rolls back prompt',
    async (_label, detail) => {
      const { result } = renderHook(() => useLiveInterview())

      await act(async () => {
        await result.current.resumeFrom(activeState('active'))
      })

      streamNamedSse.mockRejectedValueOnce(makeHttpError(429, detail))

      await act(async () => {
        await result.current.askCopilot('Can I use collections.deque instead?')
      })

      expect(result.current.copilotNotice).toBe(detail)
      expect(result.current.announcement).toBe(detail)
      expect(result.current.notice).toBe('')
      expect(result.current.copilot).toEqual([])
      expect(result.current.copilotDraft).toBe('Can I use collections.deque instead?')
      expect(result.current.copilotBusy).toBe(false)
    }
  )

  it('rolls back optimistic prompt and restores draft on pre-stream SSE error frame', async () => {
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    streamNamedSse.mockImplementationOnce(async (_name, _params, _body, { onEvent }) => {
      onEvent('error', { message: 'The assistant is unreachable right now.' })
    })

    await act(async () => {
      await result.current.askCopilot('How does heapq work?')
    })

    expect(result.current.copilotNotice).toBe('The assistant is unreachable right now.')
    expect(result.current.announcement).toBe('The assistant is unreachable right now.')
    expect(result.current.notice).toBe('')
    expect(result.current.copilot).toEqual([])
    expect(result.current.copilotDraft).toBe('How does heapq work?')
  })

  it('preserves partial assistant reply and user message if SSE error arrives after tokens', async () => {
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    streamNamedSse.mockImplementationOnce(async (_name, _params, _body, { onEvent }) => {
      onEvent('token', { delta: 'Use a min-heap ' })
      onEvent('token', { delta: 'with heapq.heappush.' })
      onEvent('error', { message: 'The assistant is unreachable right now.' })
    })

    await act(async () => {
      await result.current.askCopilot('How does heapq work?')
    })

    expect(result.current.copilotNotice).toBe('The assistant is unreachable right now.')
    expect(result.current.announcement).toBe('The assistant is unreachable right now.')
    expect(result.current.notice).toBe('')
    expect(result.current.copilot).toHaveLength(2)
    expect(result.current.copilot[0]).toMatchObject({ role: 'user', text: 'How does heapq work?' })
    expect(result.current.copilot[1]).toMatchObject({
      role: 'assistant',
      text: 'Use a min-heap with heapq.heappush.',
    })
    expect(result.current.copilotDraft).toBe('')
  })

  it('rolls back optimistic prompt and uses fallback copy on network error', async () => {
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    streamNamedSse.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    await act(async () => {
      await result.current.askCopilot('Check edge cases for empty input')
    })

    expect(result.current.copilotNotice).toBe('The AI assistant is unreachable right now.')
    expect(result.current.announcement).toBe('The AI assistant is unreachable right now.')
    expect(result.current.notice).toBe('')
    expect(result.current.copilot).toEqual([])
    expect(result.current.copilotDraft).toBe('Check edge cases for empty input')
  })

  it('does not overwrite copilotDraft during rollback if candidate already typed a new prompt', async () => {
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    let rejectStream
    streamNamedSse.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectStream = reject })
    )

    let pendingPromise
    act(() => {
      pendingPromise = result.current.askCopilot('original prompt')
    })

    act(() => {
      result.current.setCopilotDraft('new prompt in progress')
    })

    await act(async () => {
      rejectStream(makeHttpError(429, 'Please wait 2s between copilot messages.'))
      await pendingPromise
    })

    expect(result.current.copilot).toEqual([])
    expect(result.current.copilotDraft).toBe('new prompt in progress')
    expect(result.current.copilotNotice).toBe('Please wait 2s between copilot messages.')
  })

  it('clears copilotNotice on next askCopilot, resumeFrom, and reset, and ignores AbortError', async () => {
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    streamNamedSse.mockRejectedValueOnce(makeHttpError(429, 'Please wait 2s between copilot messages.'))
    await act(async () => {
      await result.current.askCopilot('first')
    })
    expect(result.current.copilotNotice).toBe('Please wait 2s between copilot messages.')

    // Cleared at start of next askCopilot
    streamNamedSse.mockImplementationOnce(async (_name, _params, _body, { onEvent }) => {
      onEvent('token', { delta: 'ok' })
    })
    await act(async () => {
      await result.current.askCopilot('second')
    })
    expect(result.current.copilotNotice).toBe('')

    // Cleared in resumeFrom
    act(() => {
      result.current.notifyCopilot('stale error')
    })
    expect(result.current.copilotNotice).toBe('stale error')
    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })
    expect(result.current.copilotNotice).toBe('')

    // Cleared in reset
    act(() => {
      result.current.notifyCopilot('another error')
      result.current.setCopilotDraft('draft text')
    })
    act(() => {
      result.current.reset()
    })
    expect(result.current.copilotNotice).toBe('')
    expect(result.current.copilotDraft).toBe('')

    // AbortError does not set copilotNotice or roll back
    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })
    const abortErr = new Error('Aborted')
    abortErr.name = 'AbortError'
    streamNamedSse.mockRejectedValueOnce(abortErr)
    await act(async () => {
      await result.current.askCopilot('aborted prompt')
    })
    expect(result.current.copilotNotice).toBe('')
    expect(result.current.copilot).toHaveLength(1)
    expect(result.current.copilot[0]).toMatchObject({ role: 'user', text: 'aborted prompt' })
  })
})

describe('useLiveInterview fallback voice state and transcribing feedback', () => {
  it('keeps listening and micOn false and surfaces error notice when fallback mic start fails', async () => {
    const recorder = makeRecorderMock()
    recorder.startRecording.mockImplementation(async () => {
      recorder.errorRef.current = 'Microphone access denied or unavailable.'
      return false
    })
    mockUseAudioRecorder.mockReturnValue(recorder)

    const { result } = renderHook(() => useLiveInterview())
    expect(result.current.sttSupported).toBe(false)

    await act(async () => {
      result.current.toggleMic()
      await Promise.resolve()
    })

    expect(recorder.startRecording).toHaveBeenCalledTimes(1)
    expect(result.current.listening).toBe(false)
    expect(result.current.micOn).toBe(false)
    expect(result.current.voiceStatus).toBe('idle')
    expect(result.current.notice).toBe('Microphone access denied or unavailable.')

    // Retrying toggleMic is not trapped and invokes startRecording again
    await act(async () => {
      result.current.toggleMic()
      await Promise.resolve()
    })
    expect(recorder.startRecording).toHaveBeenCalledTimes(2)
  })

  it('submits the transcript and shows a 55-second notice when onLimit fires', async () => {
    let capturedOnLimit
    const recorder = makeRecorderMock()
    recorder.startRecording.mockImplementation(async (_onLive, onLimit) => {
      capturedOnLimit = onLimit
      return true
    })
    mockUseAudioRecorder.mockReturnValue(recorder)

    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    await act(async () => {
      result.current.toggleMic()
      await Promise.resolve()
    })
    expect(result.current.listening).toBe(true)
    expect(result.current.micOn).toBe(true)

    await act(async () => {
      capturedOnLimit({ success: true, text: 'I store seen values in a hash map.' })
      await Promise.resolve()
    })

    expect(result.current.listening).toBe(false)
    expect(result.current.micOn).toBe(false)
    expect(result.current.notice).toBe(
      '55-second recording limit reached. Sending your transcribed answer.'
    )
    expect(streamNamedSse).toHaveBeenCalledWith(
      'liveTurn',
      { sessionId: 'sess-9' },
      expect.objectContaining({
        trigger: 'USER_MESSAGE',
        text: 'I store seen values in a hash map.',
      }),
      expect.any(Object)
    )
  })

  it('surfaces transcription error when onLimit fails', async () => {
    let capturedOnLimit
    const recorder = makeRecorderMock()
    recorder.startRecording.mockImplementation(async (_onLive, onLimit) => {
      capturedOnLimit = onLimit
      return true
    })
    mockUseAudioRecorder.mockReturnValue(recorder)

    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      result.current.toggleMic()
      await Promise.resolve()
    })

    await act(async () => {
      capturedOnLimit({
        success: false,
        error: 'Voice transcription is not configured right now. Please type your response instead.',
      })
    })

    expect(result.current.listening).toBe(false)
    expect(result.current.micOn).toBe(false)
    expect(result.current.notice).toBe(
      'Voice transcription is not configured right now. Please type your response instead.'
    )
  })

  it('routes barge-in interrupt to fallback recorder instead of BrowserSTT when SpeechRecognition is absent', async () => {
    const recorder = makeRecorderMock()
    mockUseAudioRecorder.mockReturnValue(recorder)

    let resolveStream
    streamNamedSse.mockImplementationOnce(
      () => new Promise((resolve) => { resolveStream = resolve })
    )

    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    // Start an interviewer turn so streamingRef is true (presence === 'thinking')
    act(() => {
      result.current.send('Hello')
    })
    expect(result.current.presence).toBe('thinking')

    // Interrupt via toggleMic on a fallback browser
    await act(async () => {
      result.current.toggleMic()
      await Promise.resolve()
    })

    expect(recorder.startRecording).toHaveBeenCalledTimes(1)
    expect(result.current.notice).not.toMatch(/not supported in this browser/i)
    expect(result.current.listening).toBe(true)
    expect(result.current.micOn).toBe(true)

    await act(async () => {
      resolveStream?.()
      await Promise.resolve()
    })
  })

  it('exposes voiceStatus from groqRecorder and ignores toggleMic during starting and transcribing', async () => {
    let currentRecorder = makeRecorderMock({ status: 'starting' })
    mockUseAudioRecorder.mockImplementation(() => currentRecorder)

    const { result, rerender } = renderHook(() => useLiveInterview())
    expect(result.current.voiceStatus).toBe('starting')

    act(() => {
      result.current.toggleMic()
    })
    expect(currentRecorder.startRecording).not.toHaveBeenCalled()
    expect(currentRecorder.stopRecording).not.toHaveBeenCalled()

    currentRecorder = makeRecorderMock({ status: 'transcribing' })
    rerender()
    expect(result.current.voiceStatus).toBe('transcribing')
    expect(result.current.listening).toBe(false)
    expect(result.current.micOn).toBe(false)

    act(() => {
      result.current.toggleMic()
    })
    expect(currentRecorder.startRecording).not.toHaveBeenCalled()
    expect(currentRecorder.stopRecording).not.toHaveBeenCalled()
  })

  it('calls clearRecorder on endInterview and reset', async () => {
    const recorder = makeRecorderMock()
    mockUseAudioRecorder.mockReturnValue(recorder)
    api.post.mockResolvedValue({ data: { session_id: 'sess-9', status: 'evaluating' } })

    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    await act(async () => {
      await result.current.endInterview()
    })
    expect(recorder.clearRecorder).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.reset()
    })
    expect(recorder.clearRecorder).toHaveBeenCalledTimes(2)
  })
})

describe('useLiveInterview pause lifecycle, fast autosave, draft recovery, and wrap-up', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('persists code with 300ms debounced localStorage draft and 2s debounced CODE_SNAPSHOT and recovers unsaved draft on reload', async () => {
    vi.useFakeTimers()
    try {
      api.post.mockResolvedValue({ data: { ok: true } })
      const { result, unmount } = renderHook(() => useLiveInterview())

      await act(async () => {
        await result.current.resumeFrom(activeState('active'))
      })

      act(() => {
        result.current.onCodeChange('def is_allowed(u): return True')
      })

      // Local draft write is debounced by 300ms to avoid per-keystroke localStorage writes.
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toBeNull()
      expect(api.post).not.toHaveBeenCalled()

      act(() => {
        vi.advanceTimersByTime(300)
      })

      // Draft is persisted under session-scoped localStorage key before 2s CODE_SNAPSHOT fires.
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toContain('def is_allowed')
      expect(api.post).not.toHaveBeenCalled()

      // Simulate an immediate reload before the 2s debounce fires.
      unmount()
      const { result: reloaded } = renderHook(() => useLiveInterview())
      await act(async () => {
        await reloaded.current.resumeFrom(activeState('active'))
      })
      expect(reloaded.current.codeByLang.python).toBe('def is_allowed(u): return True')

      // Advance 2 seconds: debounced CODE_SNAPSHOT fires and clears the local draft.
      await act(async () => {
        vi.advanceTimersByTime(2000)
        await Promise.resolve()
      })

      expect(api.post).toHaveBeenCalledWith('/api/live-interview/sess-9/events', {
        events: [
          expect.objectContaining({
            type: 'CODE_SNAPSHOT',
            code: 'def is_allowed(u): return True',
            language: 'python',
          }),
        ],
      })
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toBeNull()
      expect(reloaded.current.saveStatus).toBe('saved')
    } finally {
      vi.useRealTimers()
    }
  })

  it('flushes pending localStorage draft immediately on pagehide, selectLanguage, pauseSession, and failed endInterview', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true })
    try {
      const { result } = renderHook(() => useLiveInterview())
      await act(async () => {
        await result.current.resumeFrom(activeState('active'))
      })

      // 1) pagehide flushes pending draft before 300ms debounce window
      act(() => {
        result.current.onCodeChange('pagehide_code = 1')
      })
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toBeNull()
      window.dispatchEvent(new Event('pagehide'))
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toContain('pagehide_code = 1')

      // 2) selectLanguage flushes pending draft for the previous language
      window.localStorage.clear()
      act(() => {
        result.current.onCodeChange('py_before_switch = 2')
      })
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toBeNull()
      act(() => {
        result.current.selectLanguage('javascript')
      })
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toContain('py_before_switch = 2')

      // 3) pauseSession flushes pending local draft even if snapshot fails
      window.localStorage.clear()
      api.post
        .mockRejectedValueOnce(new Error('snapshot failed'))
        .mockResolvedValueOnce({ data: { session_id: 'sess-9', status: 'paused', remaining_sec: 1500 } })
        .mockResolvedValueOnce({ data: { session_id: 'sess-9', status: 'active', remaining_sec: 1500 } })
      act(() => {
        result.current.onCodeChange('const beforePause = 3')
      })
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toBeNull()
      await act(async () => {
        await result.current.pauseSession()
      })
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toContain('const beforePause = 3')

      await act(async () => {
        await result.current.resumeSession()
      })

      // 4) endInterview flushes pending local draft before /end so network failures preserve it
      window.localStorage.clear()
      api.post.mockRejectedValueOnce(new Error('end failed'))
      act(() => {
        result.current.onCodeChange('const beforeEnd = 4')
      })
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toBeNull()
      await act(async () => {
        await expect(result.current.endInterview()).rejects.toThrow('end failed')
      })
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toContain('const beforeEnd = 4')
    } finally {
      fetchSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('flushes dirty code with keepalive fetch on pagehide and registers beforeunload warning', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true })
    try {
      const { result } = renderHook(() => useLiveInterview())
      await act(async () => {
        await result.current.resumeFrom(activeState('active'))
      })

      act(() => {
        result.current.onCodeChange('x = 42')
      })

      const unloadEvent = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(unloadEvent)
      expect(unloadEvent.defaultPrevented).toBe(true)

      window.dispatchEvent(new Event('pagehide'))
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/live-interview/sess-9/events',
        expect.objectContaining({
          method: 'POST',
          keepalive: true,
        })
      )
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('pauses and resumes cleanly, freezing the clock and blocking mic/idle while paused', async () => {
    const recorder = makeRecorderMock()
    mockUseAudioRecorder.mockReturnValue(recorder)
    api.post
      .mockResolvedValueOnce({ data: { ok: true } }) // flush CODE_SNAPSHOT
      .mockResolvedValueOnce({ data: { session_id: 'sess-9', status: 'paused', remaining_sec: 1694 } }) // /pause
      .mockResolvedValueOnce({ data: { session_id: 'sess-9', status: 'active', remaining_sec: 1694 } }) // /resume

    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    act(() => {
      result.current.onCodeChange('x = 99')
    })

    await act(async () => {
      const ok = await result.current.pauseSession()
      expect(ok).toBe(true)
    })

    expect(api.post).toHaveBeenNthCalledWith(
      1,
      '/api/live-interview/sess-9/events',
      expect.any(Object)
    )
    expect(api.post).toHaveBeenNthCalledWith(2, '/api/live-interview/sess-9/pause')
    expect(result.current.paused).toBe(true)
    expect(result.current.getRemainingSec()).toBe(1694)
    expect(recorder.clearRecorder).toHaveBeenCalled()

    // Mic toggle is ignored while paused.
    act(() => {
      result.current.toggleMic()
    })
    expect(recorder.startRecording).not.toHaveBeenCalled()

    await act(async () => {
      const ok = await result.current.resumeSession()
      expect(ok).toBe(true)
    })
    expect(api.post).toHaveBeenNthCalledWith(3, '/api/live-interview/sess-9/resume')
    expect(result.current.paused).toBe(false)
    expect(result.current.getRemainingSec()).toBe(1694)
  })

  it('transitions to wrapUp on turn_complete with phase_ended: true and on clock reaching 00:00', async () => {
    streamNamedSse.mockImplementationOnce(async (_name, _params, _body, { onEvent }) => {
      onEvent('token', { delta: 'Thanks for your time!' })
      onEvent('turn_complete', { turn_id: '12', phase_ended: true })
    })

    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    await act(async () => {
      result.current.send('That wraps up my solution.')
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(result.current.wrapUp).toBe(true)
    })
    expect(result.current.wrapUpReason).toBe('phase_ended')

    // Also verify 00:00 time expiration sets wrapUpReason = 'time_expired'.
    const { result: expiredHook } = renderHook(() => useLiveInterview())
    await act(async () => {
      await expiredHook.current.resumeFrom({ ...activeState('active'), remaining_sec: 0 })
    })
    expect(expiredHook.current.wrapUp).toBe(true)
    expect(expiredHook.current.wrapUpReason).toBe('time_expired')
    expect(expiredHook.current.interactionLocked).toBe(true)
    expect(expiredHook.current.lockReason).toBe('wrap_up')
  })

  it('exposes centralized interactionLocked and lockReason and returns booleans from send and askCopilot', async () => {
    api.post.mockResolvedValue({ data: { session_id: 'sess-9', status: 'paused', remaining_sec: 1694 } })
    const { result } = renderHook(() => useLiveInterview())

    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })
    expect(result.current.interactionLocked).toBe(false)
    expect(result.current.lockReason).toBeNull()

    // Active state accepts sends and copilot prompts.
    let sendAccepted
    await act(async () => {
      sendAccepted = result.current.send('Here is my approach')
      await Promise.resolve()
    })
    expect(sendAccepted).toBe(true)

    let copilotAccepted
    await act(async () => {
      copilotAccepted = await result.current.askCopilot('What is the time complexity?')
    })
    expect(copilotAccepted).toBe(true)

    // Paused state locks interaction and rejects sends/copilot prompts with false.
    await act(async () => {
      await result.current.pauseSession()
    })
    expect(result.current.interactionLocked).toBe(true)
    expect(result.current.lockReason).toBe('paused')
    expect(result.current.send('Should be blocked')).toBe(false)
    await expect(result.current.askCopilot('Should be blocked')).resolves.toBe(false)
  })

  it('awaits POST /pause before aborting active streams and routes failure to pauseError instead of notice', async () => {
    let capturedTurnSignal
    let resolveTurnStream
    streamNamedSse.mockImplementationOnce(
      (_name, _params, _body, { signal }) =>
        new Promise((resolve) => {
          capturedTurnSignal = signal
          resolveTurnStream = resolve
        })
    )

    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      await result.current.resumeFrom(activeState('active'))
    })

    // Start an in-flight interviewer turn stream.
    act(() => {
      result.current.send('Streaming answer')
    })
    expect(result.current.presence).toBe('thinking')
    expect(capturedTurnSignal.aborted).toBe(false)

    // Fail POST /pause: stream must NOT be aborted, session stays active, and pauseError is populated.
    api.post.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Pause endpoint temporarily unavailable.' } },
    })
    let pauseOk
    await act(async () => {
      pauseOk = await result.current.pauseSession()
    })
    expect(pauseOk).toBe(false)
    expect(capturedTurnSignal.aborted).toBe(false)
    expect(result.current.paused).toBe(false)
    expect(result.current.pauseError).toBe('Pause endpoint temporarily unavailable.')
    expect(result.current.notice).toBe('')

    // Succeed POST /pause: stream is aborted only after server confirmation.
    api.post.mockResolvedValueOnce({
      data: { session_id: 'sess-9', status: 'paused', remaining_sec: 2600 },
    })
    await act(async () => {
      pauseOk = await result.current.pauseSession()
    })
    expect(pauseOk).toBe(true)
    expect(capturedTurnSignal.aborted).toBe(true)
    expect(result.current.paused).toBe(true)
    expect(result.current.pauseError).toBe('')

    await act(async () => {
      resolveTurnStream?.()
      await Promise.resolve()
    })
  })

  it('rejects whiteboard/code edits while pause is awaiting and flushes pending strokes first', async () => {
    let resolveSnapshot
    api.post.mockResolvedValue({
      data: { session_id: 'sess-9', status: 'paused', remaining_sec: 2500 },
    })
    api.post.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve
        })
    )
    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      await result.current.resumeFrom({
        ...activeState('active'),
        mode: 'discussion',
        language: 'notes',
        initial_code: {},
        code: 'notes',
        whiteboard: { scene_json: '', summary: '', element_count: 0 },
      })
    })

    let pendingScene = null
    act(() => {
      result.current.registerWhiteboardFlush(() => {
        if (!pendingScene) return
        const next = pendingScene
        pendingScene = null
        result.current.onWhiteboardChange(next.sceneJson, next.summary, next.elementCount)
      })
    })

    pendingScene = {
      sceneJson: '{"version":1,"elements":[{"id":"before-pause","type":"rectangle"}]}',
      summary: 'Components: Queue',
      elementCount: 1,
    }
    act(() => {
      result.current.onCodeChange('draft = 1')
    })

    let pausePromise
    act(() => {
      pausePromise = result.current.pauseSession()
    })
    expect(result.current.interactionLocked).toBe(true)
    expect(result.current.pauseBusy).toBe(true)

    // Late stroke drawn while the pause snapshot request is still in flight must
    // be ignored so it cannot be dropped after /pause locks the workspace.
    act(() => {
      result.current.onCodeChange('dropped = 2')
      result.current.onWhiteboardChange(
        '{"version":1,"elements":[{"id":"during-pause","type":"rectangle"}]}',
        'Components: Late',
        1
      )
    })
    expect(result.current.getCode('notes') ?? result.current.getCode()).toBe('draft = 1')

    await act(async () => {
      resolveSnapshot({ data: { ok: true } })
      await Promise.resolve()
    })
    expect(api.post).toHaveBeenCalledWith('/api/live-interview/sess-9/events', {
      events: [
        expect.objectContaining({ type: 'CODE_SNAPSHOT', code: 'draft = 1' }),
        {
          type: 'WHITEBOARD_SNAPSHOT',
          scene_json: '{"version":1,"elements":[{"id":"before-pause","type":"rectangle"}]}',
          summary: 'Components: Queue',
          element_count: 1,
        },
      ],
    })
    expect(api.post).toHaveBeenCalledWith('/api/live-interview/sess-9/pause')
    await act(async () => {
      await pausePromise
    })
    expect(result.current.paused).toBe(true)
    expect(result.current.pauseBusy).toBe(false)
  })

  it('persists selectLanguage to local draft and CODE_SNAPSHOT and restores language on reload before snapshot lands', async () => {
    vi.useFakeTimers()
    try {
      api.post.mockResolvedValue({ data: { ok: true } })
      const { result, unmount } = renderHook(() => useLiveInterview())

      await act(async () => {
        await result.current.resumeFrom(activeState('active'))
      })
      expect(result.current.language).toBe('python')

      // Switch to JavaScript without editing code.
      act(() => {
        result.current.selectLanguage('javascript')
      })
      expect(result.current.language).toBe('javascript')
      expect(result.current.saveStatus).toBe('idle')
      const storedDraft = JSON.parse(window.localStorage.getItem('careersync:live-draft:sess-9'))
      expect(storedDraft).toMatchObject({ language: 'javascript', code: 'js' })
      expect(api.post).not.toHaveBeenCalled()

      // Simulate immediate page reload before the 2s debounce snapshot fires.
      unmount()
      const { result: reloaded } = renderHook(() => useLiveInterview())
      await act(async () => {
        await reloaded.current.resumeFrom(activeState('active'))
      })
      expect(reloaded.current.language).toBe('javascript')
      expect(reloaded.current.codeByLang.javascript).toBe('js')

      // Advance 2 seconds: debounced CODE_SNAPSHOT persists the new language to the server.
      await act(async () => {
        vi.advanceTimersByTime(2000)
        await Promise.resolve()
      })
      expect(api.post).toHaveBeenCalledWith('/api/live-interview/sess-9/events', {
        events: [
          expect.objectContaining({
            type: 'CODE_SNAPSHOT',
            language: 'javascript',
            code: 'js',
          }),
        ],
      })
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('fetchSession requests the specific session by ID', async () => {
    api.get.mockResolvedValueOnce({ data: activeState('active') })
    const { result } = renderHook(() => useLiveInterview())

    let data
    await act(async () => {
      data = await result.current.fetchSession('sess-9')
    })

    expect(api.get).toHaveBeenCalledWith('/api/live-interview/sess-9')
    expect(data.session_id).toBe('sess-9')
  })

  it('resumeSession triggers sendGreeting once when resuming a paused session with an empty transcript', async () => {
    api.post.mockResolvedValueOnce({
      data: { session_id: 'sess-9', status: 'active', remaining_sec: 2500 },
    })
    streamNamedSse.mockImplementationOnce(async (_name, _params, _body, { onEvent }) => {
      onEvent('token', { delta: 'Welcome to your interview!' })
      onEvent('turn_complete', { turn_id: '1' })
    })

    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      await result.current.resumeFrom(activeState('paused'))
    })
    expect(streamNamedSse).not.toHaveBeenCalled()

    await act(async () => {
      const ok = await result.current.resumeSession()
      expect(ok).toBe(true)
    })

    await waitFor(() => {
      expect(result.current.transcript).toHaveLength(1)
    })
    expect(streamNamedSse).toHaveBeenCalledTimes(1)
    expect(streamNamedSse.mock.calls[0][0]).toBe('liveTurn')
    expect(streamNamedSse.mock.calls[0][2]).toMatchObject({ trigger: 'USER_MESSAGE', text: '' })
    expect(result.current.transcript[0].text).toBe('Welcome to your interview!')
  })

  it('resumeSession does not sendGreeting when transcript already has turns or remaining time is zero', async () => {
    api.post
      .mockResolvedValueOnce({
        data: { session_id: 'sess-9', status: 'active', remaining_sec: 2500 },
      })
      .mockResolvedValueOnce({
        data: { session_id: 'sess-9', status: 'active', remaining_sec: 0 },
      })

    const { result } = renderHook(() => useLiveInterview())
    await act(async () => {
      await result.current.resumeFrom({
        ...activeState('paused'),
        transcript: [{ role: 'interviewer', text: 'Already greeted.', ts: '00:01' }],
      })
    })
    await act(async () => {
      await result.current.resumeSession()
    })
    expect(streamNamedSse).not.toHaveBeenCalled()

    const { result: expiredHook } = renderHook(() => useLiveInterview())
    await act(async () => {
      await expiredHook.current.resumeFrom(activeState('paused'))
    })
    await act(async () => {
      await expiredHook.current.resumeSession()
    })
    expect(streamNamedSse).not.toHaveBeenCalled()
    expect(expiredHook.current.wrapUp).toBe(true)
  })
})

describe('useLiveInterview frame-batched streaming stores', () => {
  it('batches multiple interviewer tokens per animation frame and commits transcript once on completion', async () => {
    const rafCallbacks = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
      let emitEvent
      let resolveStream
      streamNamedSse.mockImplementationOnce(
        (_name, _params, _body, { onEvent }) =>
          new Promise((resolve) => {
            emitEvent = onEvent
            resolveStream = resolve
          })
      )

      const { result } = renderHook(() => useLiveInterview())
      await act(async () => {
        await result.current.resumeFrom(activeState('active'))
      })

      const listener = vi.fn()
      const unsubscribe = result.current.subscribeTurnStream(listener)

      act(() => {
        result.current.send('Hello interviewer')
      })

      // Candidate turn is added, interviewer turn is NOT in transcript yet
      expect(result.current.transcript).toHaveLength(1)

      // Emit 5 tokens in the same frame — only 1 rAF should be scheduled
      act(() => {
        emitEvent('token', { delta: 'Great ' })
        emitEvent('token', { delta: 'question! ' })
        emitEvent('token', { delta: 'Let us ' })
        emitEvent('token', { delta: 'walk ' })
        emitEvent('token', { delta: 'through it.' })
      })
      expect(rafCallbacks).toHaveLength(1)
      expect(listener).toHaveBeenCalledTimes(0)
      expect(result.current.transcript).toHaveLength(1)

      // Flush the single animation frame -> listener notified once with accumulated text
      act(() => {
        rafCallbacks.shift()(16)
      })
      expect(listener).toHaveBeenCalledTimes(1)
      expect(result.current.getTurnStreamSnapshot()).toMatchObject({
        text: 'Great question! Let us walk through it.',
      })
      expect(result.current.transcript).toHaveLength(1)

      // Complete stream -> clears stream snapshot and commits finalized turn once
      await act(async () => {
        emitEvent('turn_complete', { turn_id: '7', phase_ended: false })
        resolveStream()
        await Promise.resolve()
      })

      expect(result.current.getTurnStreamSnapshot()).toBeNull()
      expect(result.current.transcript).toHaveLength(2)
      expect(result.current.transcript[1]).toMatchObject({
        role: 'interviewer',
        text: 'Great question! Let us walk through it.',
      })

      unsubscribe()
    } finally {
      rafSpy.mockRestore()
      cafSpy.mockRestore()
    }
  })

  it('commits partial interviewer turn on abort and clears pending stream on reset', async () => {
    const rafCallbacks = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
      let emitEvent
      let rejectStream
      streamNamedSse.mockImplementationOnce(
        (_name, _params, _body, { onEvent }) =>
          new Promise((_resolve, reject) => {
            emitEvent = onEvent
            rejectStream = reject
          })
      )

      const { result } = renderHook(() => useLiveInterview())
      await act(async () => {
        await result.current.resumeFrom(activeState('active'))
      })

      act(() => {
        result.current.send('Start explanation')
      })
      act(() => {
        emitEvent('token', { delta: 'Partial reply before interrupt' })
        rafCallbacks.shift()(16)
      })
      expect(result.current.getTurnStreamSnapshot()?.text).toBe('Partial reply before interrupt')

      const abortErr = new Error('Aborted')
      abortErr.name = 'AbortError'
      await act(async () => {
        rejectStream(abortErr)
        await Promise.resolve()
      })

      expect(result.current.getTurnStreamSnapshot()).toBeNull()
      expect(result.current.transcript).toHaveLength(2)
      expect(result.current.transcript[1]).toMatchObject({
        role: 'interviewer',
        text: 'Partial reply before interrupt',
      })
    } finally {
      rafSpy.mockRestore()
      cafSpy.mockRestore()
    }
  })

  it('persists debounced WHITEBOARD_SNAPSHOT events, recovers local drafts, and sends final_whiteboard on end', async () => {
    vi.useFakeTimers()
    try {
      api.post.mockResolvedValue({ data: { ok: true } })
      const sceneV1 = JSON.stringify({
        version: 1,
        elements: [{ id: 'r1', type: 'rectangle', x: 10, y: 10 }],
      })
      const sceneV2 = JSON.stringify({
        version: 1,
        elements: [
          { id: 'r1', type: 'rectangle', x: 10, y: 10 },
          { id: 'r2', type: 'rectangle', x: 200, y: 10 },
        ],
      })

      const { result } = renderHook(() => useLiveInterview())
      await act(async () => {
        await result.current.resumeFrom({
          ...activeState('active'),
          mode: 'discussion',
          language: 'notes',
          initial_code: {},
          code: 'initial notes',
          whiteboard: {
            scene_json: sceneV1,
            summary: 'Components: Gateway',
            element_count: 1,
          },
        })
      })

      expect(result.current.whiteboardScene).toBe(sceneV1)
      expect(result.current.getWhiteboardScene()).toBe(sceneV1)

      // Mutate whiteboard -> debounces local draft (300ms) and WHITEBOARD_SNAPSHOT (2000ms).
      act(() => {
        result.current.onWhiteboardChange(sceneV2, 'Components: Gateway, Queue', 2)
      })
      expect(result.current.whiteboardScene).toBe(sceneV2)
      expect(result.current.getWhiteboardScene()).toBe(sceneV2)
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toBeNull()

      act(() => {
        vi.advanceTimersByTime(300)
      })
      const draftRaw = window.localStorage.getItem('careersync:live-draft:sess-9')
      expect(draftRaw).toContain('Components: Gateway, Queue')

      await act(async () => {
        vi.advanceTimersByTime(1_800)
        await Promise.resolve()
      })

      expect(api.post).toHaveBeenCalledWith('/api/live-interview/sess-9/events', {
        events: [
          {
            type: 'WHITEBOARD_SNAPSHOT',
            scene_json: sceneV2,
            summary: 'Components: Gateway, Queue',
            element_count: 2,
          },
        ],
      })

      // Ending a discussion session posts final_whiteboard alongside final_code.
      await act(async () => {
        await result.current.endInterview()
      })
      expect(api.post).toHaveBeenLastCalledWith('/api/live-interview/sess-9/end', {
        final_code: 'initial notes',
        final_whiteboard: {
          scene_json: sceneV2,
          summary: 'Components: Gateway, Queue',
          element_count: 2,
        },
      })
    } finally {
      window.localStorage.removeItem('careersync:live-draft:sess-9')
      vi.useRealTimers()
    }
  })

  it('invokes registered whiteboard flush before pauseSession, pagehide, and endInterview', async () => {
    vi.useFakeTimers()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true })
    try {
      api.post.mockResolvedValue({ data: { remaining_sec: 2600 } })
      const { result } = renderHook(() => useLiveInterview())
      await act(async () => {
        await result.current.resumeFrom({
          ...activeState('active'),
          mode: 'discussion',
          language: 'notes',
          initial_code: {},
          code: 'notes',
          whiteboard: { scene_json: '', summary: '', element_count: 0 },
        })
      })

      let pendingScene = null
      act(() => {
        result.current.registerWhiteboardFlush(() => {
          if (!pendingScene) return
          const next = pendingScene
          pendingScene = null
          result.current.onWhiteboardChange(next.sceneJson, next.summary, next.elementCount)
        })
      })

      // 1. Pending stroke flushed on pauseSession -> sent in WHITEBOARD_SNAPSHOT before /pause.
      pendingScene = {
        sceneJson: '{"version":1,"elements":[{"id":"p1","type":"rectangle"}]}',
        summary: 'Components: Cache',
        elementCount: 1,
      }
      await act(async () => {
        await result.current.pauseSession()
      })
      expect(api.post).toHaveBeenCalledWith('/api/live-interview/sess-9/events', {
        events: [
          {
            type: 'WHITEBOARD_SNAPSHOT',
            scene_json: '{"version":1,"elements":[{"id":"p1","type":"rectangle"}]}',
            summary: 'Components: Cache',
            element_count: 1,
          },
        ],
      })

      // Resume so pagehide and endInterview can flush new strokes.
      await act(async () => {
        await result.current.resumeSession()
      })

      // 2. Pending stroke flushed on pagehide -> persisted to localStorage and keepalive fetch.
      pendingScene = {
        sceneJson: '{"version":1,"elements":[{"id":"p2","type":"rectangle"}]}',
        summary: 'Components: Queue',
        elementCount: 1,
      }
      act(() => {
        window.dispatchEvent(new Event('pagehide'))
      })
      expect(window.localStorage.getItem('careersync:live-draft:sess-9')).toContain(
        'Components: Queue'
      )
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/live-interview/sess-9/events'),
        expect.objectContaining({
          keepalive: true,
          body: expect.stringContaining('Components: Queue'),
        })
      )

      // 3. Pending stroke flushed on endInterview -> included in final_whiteboard.
      pendingScene = {
        sceneJson: '{"version":1,"elements":[{"id":"p3","type":"rectangle"}]}',
        summary: 'Components: Worker',
        elementCount: 1,
      }
      await act(async () => {
        await result.current.endInterview()
      })
      expect(api.post).toHaveBeenLastCalledWith('/api/live-interview/sess-9/end', {
        final_code: 'notes',
        final_whiteboard: {
          scene_json: '{"version":1,"elements":[{"id":"p3","type":"rectangle"}]}',
          summary: 'Components: Worker',
          element_count: 1,
        },
      })
    } finally {
      window.localStorage.removeItem('careersync:live-draft:sess-9')
      fetchSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})

