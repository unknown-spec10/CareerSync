import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../hooks/useLiveInterview', () => ({ default: vi.fn() }))
vi.mock('../components/EditorPane', () => ({ default: () => null }))

import useLiveInterview from '../hooks/useLiveInterview'
import InterviewSessionPage from './InterviewSessionPage'

const activeState = (status) => ({
  status,
  session_id: 'sess-9',
  problem: { id: 'rate-limiter', title: 'Design a Sliding-Window Rate Limiter', statement: 'Design it.', difficulty: 'medium' },
  initial_code: { python: '', javascript: '', cpp: '' },
  language: 'python',
  code: '',
  phase: 'INTRO',
  remaining_sec: 2700,
  duration_sec: 2700,
  transcript: [],
  execution_enabled: false,
})

function liveState(overrides = {}) {
  return {
    session: { session_id: 'sess-9', problem: activeState('active').problem, duration_sec: 2700 },
    phase: 'INTRO',
    remainingSec: 2700,
    presence: 'listening',
    transcript: [],
    copilot: [],
    copilotBusy: false,
    codeByLang: { python: '', javascript: '', cpp: '' },
    language: 'python',
    runResult: null,
    running: false,
    micOn: false,
    speakerOn: true,
    notice: '',
    announcement: '',
    ended: false,
    queuedCount: 0,
    listening: false,
    interim: '',
    draft: '',
    setDraft: vi.fn(),
    executionEnabled: false,
    activity: vi.fn(),
    toggleMic: vi.fn(),
    toggleSpeaker: vi.fn(),
    send: vi.fn(),
    runCode: vi.fn(),
    askCopilot: vi.fn(),
    copySnippet: vi.fn(),
    onCodeChange: vi.fn(),
    selectLanguage: vi.fn(),
    endInterview: vi.fn().mockResolvedValue('sess-9'),
    refreshActive: vi.fn().mockResolvedValue(activeState('created')),
    resumeFrom: vi.fn().mockResolvedValue(undefined),
    sendGreeting: vi.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('InterviewSessionPage (live workspace)', () => {
  it('resumes via refreshActive/resumeFrom and greets on an empty transcript', async () => {
    const state = liveState()
    useLiveInterview.mockReturnValue(state)
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )
    expect(await screen.findByText('Design a Sliding-Window Rate Limiter')).toBeInTheDocument()
    expect(state.resumeFrom).toHaveBeenCalledWith(expect.objectContaining({ status: 'created' }))
    expect(state.sendGreeting).toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /Run Code/ })).not.toBeInTheDocument()
  })

  it('shows Run Code when execution is enabled', async () => {
    useLiveInterview.mockReturnValue(liveState({ executionEnabled: true }))
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )
    expect(await screen.findByRole('button', { name: /Run Code/ })).toBeInTheDocument()
  })
})
