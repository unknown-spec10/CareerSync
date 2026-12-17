import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../hooks/useLiveInterview', () => ({ default: vi.fn() }))
vi.mock('../components/EditorPane', () => ({ default: () => <div>EDITOR_PANE</div> }))
vi.mock('../components/WhiteboardPane', () => ({
  default: ({ sceneJson }) => <div data-testid="mock-whiteboard">{sceneJson || 'EMPTY_BOARD'}</div>,
}))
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
    expect(screen.getByRole('tab', { name: 'Whiteboard' })).toBeInTheDocument()
  })

  it('switches between Problem Statement, Scratchpad, and Whiteboard in discussion mode without losing state, and hides Whiteboard in coding mode', async () => {
    const user = userEvent.setup()
    const savedScene = '{"version":1,"elements":[{"id":"r1","type":"rectangle"}]}'

    // Coding mode never renders the Whiteboard tab.
    useLiveInterview.mockReturnValue(liveState())
    const { unmount } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )
    expect(await screen.findByText('EDITOR_PANE')).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Whiteboard' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('mock-whiteboard')).not.toBeInTheDocument()
    unmount()

    // Discussion mode switches across Problem Statement, Scratchpad, and Whiteboard cleanly.
    useLiveInterview.mockReturnValue(
      liveState({
        mode: 'discussion',
        language: 'notes',
        codeByLang: { notes: 'API -> Queue -> Worker' },
        whiteboardScene: savedScene,
        onWhiteboardChange: vi.fn(),
        session: {
          session_id: 'sess-9',
          problem: {
            id: 'notification-webhook-system',
            title: 'Notification & Webhook System',
            statement: 'Design a reliable webhook delivery system.',
            difficulty: 'medium',
            mode: 'discussion',
          },
          duration_sec: 2700,
          mode: 'discussion',
        },
      })
    )
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(await screen.findByLabelText('Design notes')).toHaveValue('API -> Queue -> Worker')

    await user.click(screen.getByRole('tab', { name: 'Whiteboard' }))
    expect(await screen.findByTestId('mock-whiteboard')).toHaveTextContent(savedScene)

    await user.click(screen.getByRole('tab', { name: 'Problem Statement' }))
    expect(screen.getByText(/reliable webhook delivery system/i)).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Scratchpad' }))
    expect(screen.getByLabelText('Design notes')).toHaveValue('API -> Queue -> Worker')
  })

  it('keeps end dialog open with inline error and retry button when endInterview fails', async () => {
    const user = userEvent.setup()
    // jsdom lacks native HTMLDialogElement.showModal/close; stub them so dialog visibility reflects open state.
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open')
      this.dispatchEvent(new Event('close'))
    }

    const endInterview = vi
      .fn()
      .mockRejectedValueOnce({ response: { data: { detail: 'Network unreachable' } } })
      .mockResolvedValueOnce('sess-9')
    useLiveInterview.mockReturnValue(liveState({ endInterview }))

    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
          <Route path="/dashboard/interview/results/:sessionId" element={<div>RESULTS_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    await user.click(await screen.findByRole('button', { name: 'End Interview' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveAttribute('open')

    await user.click(within(dialog).getByRole('button', { name: 'End & Evaluate' }))

    // Failure keeps the student in Interview with an inline error and retry button.
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Network unreachable')
    expect(dialog).toHaveAttribute('open')
    expect(screen.queryByText('RESULTS_MARKER')).not.toBeInTheDocument()

    // Retrying succeeds and navigates to results.
    await user.click(within(dialog).getByRole('button', { name: /Retry End & Evaluate/i }))
    expect(await screen.findByText('RESULTS_MARKER')).toBeInTheDocument()
    expect(endInterview).toHaveBeenCalledTimes(2)
  })

  it('keeps mic controls focusable with aria-disabled and persistent status during starting and transcribing', async () => {
    const user = userEvent.setup()
    const toggleMic = vi.fn()
    const send = vi.fn()

    useLiveInterview.mockReturnValue(
      liveState({
        voiceStatus: 'starting',
        micOn: false,
        listening: false,
        toggleMic,
        send,
      })
    )

    const { rerender } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    const startingButtons = await screen.findAllByRole('button', { name: /Requesting mic…/i })
    expect(startingButtons.length).toBeGreaterThanOrEqual(2)
    for (const btn of startingButtons) {
      expect(btn).not.toBeDisabled()
      expect(btn).toHaveAttribute('aria-disabled', 'true')
      expect(btn).toHaveAttribute('aria-busy', 'true')
    }
    expect(screen.getAllByRole('status').some((el) => /Requesting mic…/i.test(el.textContent))).toBe(true)

    // Focus the header mic button and confirm focus is retained and clicks are ignored while busy
    const [headerMicButton, panelMicButton] = startingButtons
    headerMicButton.focus()
    expect(headerMicButton).toHaveFocus()
    await user.click(headerMicButton)
    await user.click(panelMicButton)
    expect(toggleMic).not.toHaveBeenCalled()

    // Focus stays on the header mic button across the starting -> transcribing transition
    headerMicButton.focus()
    expect(headerMicButton).toHaveFocus()

    // Switch to transcribing state
    useLiveInterview.mockReturnValue(
      liveState({
        voiceStatus: 'transcribing',
        micOn: false,
        listening: false,
        notice: '55-second recording limit reached. Sending your transcribed answer.',
        toggleMic,
        send,
      })
    )
    rerender(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(headerMicButton).toHaveFocus()
    const transcribingButtons = screen.getAllByRole('button', { name: /Transcribing…/i })
    expect(transcribingButtons.length).toBeGreaterThanOrEqual(2)
    for (const btn of transcribingButtons) {
      expect(btn).not.toBeDisabled()
      expect(btn).toHaveAttribute('aria-disabled', 'true')
      expect(btn).toHaveAttribute('aria-busy', 'true')
    }
    expect(screen.getAllByRole('status').some((el) => /Transcribing…/i.test(el.textContent))).toBe(true)
    expect(
      screen.getByText('55-second recording limit reached. Sending your transcribed answer.')
    ).toBeInTheDocument()

    // Text composer stays active while transcribing
    const input = screen.getByLabelText('Interview response')
    expect(input).not.toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    expect(send).toHaveBeenCalledTimes(1)
    expect(toggleMic).not.toHaveBeenCalled()

    // Switching to the AI Assistant tab unmounts InterviewerPanel but keeps the voice status live region
    await user.click(screen.getByRole('tab', { name: /AI Assistant/i }))
    expect(screen.getByText('COPILOT_PANEL')).toBeInTheDocument()
    expect(screen.getAllByRole('status').some((el) => /Transcribing…/i.test(el.textContent))).toBe(true)
  })

  it('renders the paused workspace overlay and header controls and skips auto-greeting when paused', async () => {
    const user = userEvent.setup()
    const resumeSession = vi.fn().mockResolvedValue(true)
    const state = liveState({
      paused: true,
      remainingSec: 1694,
      saveStatus: 'saved',
      resumeSession,
      refreshActive: vi.fn().mockResolvedValue(activeState('paused')),
    })
    useLiveInterview.mockReturnValue(state)

    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(await screen.findByRole('heading', { name: 'Interview paused' })).toBeInTheDocument()
    expect(screen.getAllByText('28:14').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('Saved just now')).toBeInTheDocument()
    expect(state.sendGreeting).not.toHaveBeenCalled()

    // Mic toggle is disabled while paused.
    expect(screen.getByRole('button', { name: /Microphone paused/i })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Resume interview' }))
    expect(resumeSession).toHaveBeenCalledTimes(1)
  })

  it('auto-opens the Interview complete dialog when wrapUp is true instead of End interview early?', async () => {
    const user = userEvent.setup()
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open')
      this.dispatchEvent(new Event('close'))
    }

    const endInterview = vi.fn().mockResolvedValue('sess-9')
    useLiveInterview.mockReturnValue(
      liveState({
        wrapUp: true,
        wrapUpReason: 'phase_ended',
        remainingSec: 0,
        endInterview,
      })
    )

    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
          <Route path="/dashboard/interview/results/:sessionId" element={<div>RESULTS_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAttribute('open')
    expect(within(dialog).getByText('Interview complete')).toBeInTheDocument()
    expect(within(dialog).queryByText('End interview early?')).not.toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'End & Evaluate' }))
    expect(await screen.findByText('RESULTS_MARKER')).toBeInTheDocument()
    expect(endInterview).toHaveBeenCalledTimes(1)
  })
})
