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
vi.mock('./useAudioRecorder', () => ({
  default: () => ({
    status: 'idle', error: null, recordStartedAt: null, recordLimit: 55,
    recordLimitHit: false, micStream: null, isSpeechSupported: false,
    startRecording: vi.fn(), stopRecording: vi.fn(), clearRecorder: vi.fn(),
  }),
}))

import api from '../../../shared/api/api'
import { invalidate } from '../../../shared/hooks/useCachedQuery'
import { streamNamedSse } from '../../../shared/api/streamNamedSse'
import useLiveInterview from './useLiveInterview'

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
