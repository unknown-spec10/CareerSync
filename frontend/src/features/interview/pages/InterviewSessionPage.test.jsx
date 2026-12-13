import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../hooks/useLiveInterview', () => ({ default: vi.fn() }))
vi.mock('../components/EditorPane', () => ({ default: () => <div>EDITOR_PANE</div> }))
vi.mock('../components/CopilotPanel', () => ({ default: () => <div>COPILOT_PANEL</div> }))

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

  it('keeps the announcement live region visually hidden', async () => {
    useLiveInterview.mockReturnValue(liveState({ announcement: 'Next question' }))
    const { container } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    const region = container.querySelector('[aria-live="polite"]')
    expect(region).not.toBeNull()
    expect(region).toHaveClass('sr-only')
    expect(region).not.toHaveClass('visually-hidden')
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

  it('renders the editor in coding mode', async () => {
    useLiveInterview.mockReturnValue(liveState())
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )
    expect(await screen.findByText('Design a Sliding-Window Rate Limiter')).toBeInTheDocument()
    expect(await screen.findByText('EDITOR_PANE')).toBeInTheDocument()
  })

  it('discussion mode uses the scratchpad and never mounts the editor, copilot or Run', async () => {
    useLiveInterview.mockReturnValue(liveState({
      mode: 'discussion',
      language: 'notes',
      codeByLang: { notes: 'requirements: idempotent retries' },
      // Even a stale execution flag must not resurrect Run in this mode.
      executionEnabled: true,
      session: {
        session_id: 'sess-9',
        problem: {
          id: 'rag-pipeline-architecture',
          title: 'Design a RAG Pipeline',
          statement: 'Design it.',
          difficulty: 'medium',
          mode: 'discussion',
        },
        duration_sec: 2400,
        mode: 'discussion',
        role: { source: 'manual', title: 'ML / AI Engineer', company: null, skills: [] },
      },
    }))
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    const notes = await screen.findByLabelText('Design notes')
    expect(notes).toHaveValue('requirements: idempotent retries')
    expect(screen.queryByText('EDITOR_PANE')).not.toBeInTheDocument()
    expect(screen.queryByText('COPILOT_PANEL')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Programming language')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Run Code/ })).not.toBeInTheDocument()
    expect(screen.getByText(/ML \/ AI Engineer/)).toBeInTheDocument()
  })
})
