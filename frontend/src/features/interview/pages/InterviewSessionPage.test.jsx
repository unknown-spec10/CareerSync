import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'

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
    fetchSession: overrides.fetchSession || overrides.refreshActive || vi.fn().mockResolvedValue(activeState('created')),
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

    const notes = await screen.findByLabelText('Scratchpad', { selector: 'textarea' })
    expect(notes.tagName).toBe('TEXTAREA')
    expect(notes).not.toHaveAttribute('aria-label')
    expect(screen.getByRole('textbox', { name: 'Scratchpad' })).toBe(notes)
    expect(notes).toHaveValue('requirements: idempotent retries')
    expect(screen.queryByText('EDITOR_PANE')).not.toBeInTheDocument()
    expect(screen.queryByText('COPILOT_PANEL')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Programming language')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Run Code/ })).not.toBeInTheDocument()
    expect(screen.getByText(/ML \/ AI Engineer/)).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Whiteboard' })).toBeInTheDocument()
  })

  it('behavioral mode uses the STAR scratchpad and never mounts editor, whiteboard, copilot, or Run', async () => {
    useLiveInterview.mockReturnValue(liveState({
      mode: 'behavioral',
      language: 'notes',
      phase: 'CORE_TASK',
      codeByLang: { notes: 'Situation: Q3 roadmap clash' },
      executionEnabled: true,
      session: {
        session_id: 'sess-10',
        problem: {
          id: 'cross-functional-roadmap-conflict',
          title: 'Resolve a Cross-Functional Roadmap Conflict',
          statement: 'Tell me about a time you aligned competing roadmaps.',
          difficulty: 'medium',
          mode: 'behavioral',
        },
        duration_sec: 1800,
        mode: 'behavioral',
        role: { source: 'manual', title: 'Product Manager', company: null, skills: [] },
      },
    }))
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-10']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    const notes = await screen.findByLabelText('STAR Scratchpad')
    expect(notes.tagName).toBe('TEXTAREA')
    expect(notes).not.toHaveAttribute('aria-label')
    expect(screen.getByRole('textbox', { name: 'STAR Scratchpad' })).toBe(notes)
    expect(notes).toHaveValue('Situation: Q3 roadmap clash')
    expect(notes).toHaveAttribute('placeholder', expect.stringContaining('Situation'))
    expect(notes).toHaveAttribute('placeholder', expect.stringContaining('Action'))
    expect(screen.queryByText('EDITOR_PANE')).not.toBeInTheDocument()
    expect(screen.queryByText('COPILOT_PANEL')).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Whiteboard' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('mock-whiteboard')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Programming language')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Run Code/ })).not.toBeInTheDocument()
    expect(screen.getByText(/Behavioral \(STAR\)/)).toBeInTheDocument()
    expect(screen.getByText(/Phase: STAR story/)).toBeInTheDocument()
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

    expect(await screen.findByLabelText('Scratchpad', { selector: 'textarea' })).toHaveValue('API -> Queue -> Worker')

    await user.click(screen.getByRole('tab', { name: 'Whiteboard' }))
    expect(await screen.findByTestId('mock-whiteboard')).toHaveTextContent(savedScene)

    await user.click(screen.getByRole('tab', { name: 'Problem Statement' }))
    expect(screen.getByText(/reliable webhook delivery system/i)).toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Scratchpad' }))
    expect(screen.getByLabelText('Scratchpad', { selector: 'textarea' })).toHaveValue('API -> Queue -> Worker')
  })

  it('keeps end dialog open with inline error and retry button when endInterview fails', async () => {
    const user = userEvent.setup()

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

  it('renders paused overlay as a modal dialog with focus trap, inert background, and focus restoration on resume', async () => {
    const user = userEvent.setup()
    const baseState = liveState({
      paused: true,
      interactionLocked: true,
      lockReason: 'paused',
      executionEnabled: true,
      remainingSec: 1694,
      saveStatus: 'saved',
      refreshActive: vi.fn().mockResolvedValue(activeState('paused')),
    })
    useLiveInterview.mockReturnValue(baseState)

    const { container, rerender } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    const pauseDialog = await screen.findByRole('dialog', { name: 'Interview paused' })
    expect(pauseDialog).toHaveAttribute('aria-modal', 'true')

    const resumeBtn = within(pauseDialog).getByRole('button', { name: 'Resume interview' })
    const endBtn = within(pauseDialog).getByRole('button', { name: 'End & Evaluate' })
    expect(resumeBtn).toHaveFocus()

    // Background workspace and sidebar wrapper is marked inert and aria-hidden.
    const inertWrapper = container.querySelector('[inert]')
    expect(inertWrapper).not.toBeNull()
    expect(inertWrapper).toHaveAttribute('aria-hidden', 'true')

    // Language selector and Run Code button are disabled while paused.
    expect(container.querySelector('select[aria-label="Programming language"]')).toBeDisabled()
    expect(container.querySelector('button[aria-label="Send message"]')).toBeDisabled()

    // Tab cycles strictly between buttons inside the paused dialog.
    await user.tab()
    expect(endBtn).toHaveFocus()
    await user.tab()
    expect(resumeBtn).toHaveFocus()
    await user.tab({ shift: true })
    expect(endBtn).toHaveFocus()

    // Resuming restores focus deterministically to the header Pause button.
    useLiveInterview.mockReturnValue(
      liveState({
        paused: false,
        interactionLocked: false,
        lockReason: null,
        executionEnabled: true,
        remainingSec: 1694,
      })
    )
    rerender(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(screen.queryByRole('dialog', { name: 'Interview paused' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pause' })).toHaveFocus()
  })

  it('displays dismissible workspace-wide pauseError banner even while viewing the AI Assistant tab', async () => {
    const user = userEvent.setup()
    const setPauseError = vi.fn()
    useLiveInterview.mockReturnValue(
      liveState({
        pauseError: 'Could not pause the interview. Please try again.',
        setPauseError,
      })
    )

    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    // Switch to the AI Assistant tab.
    await user.click(await screen.findByRole('tab', { name: /AI Assistant/i }))
    expect(screen.getByText('COPILOT_PANEL')).toBeInTheDocument()

    const alert = screen
      .getAllByRole('alert')
      .find((el) => el.textContent.includes('Could not pause the interview. Please try again.'))
    expect(alert).toBeDefined()

    await user.click(screen.getByRole('button', { name: 'Dismiss session error' }))
    expect(setPauseError).toHaveBeenCalledWith('')
  })

  it('shows persistent wrap-up banner after dismissing the end modal while keeping mutation controls locked', async () => {
    const user = userEvent.setup()

    useLiveInterview.mockReturnValue(
      liveState({
        wrapUp: true,
        wrapUpReason: 'time_expired',
        interactionLocked: true,
        lockReason: 'wrap_up',
        executionEnabled: true,
        remainingSec: 0,
      })
    )

    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAttribute('open')

    // Dismiss the wrap-up modal to review work.
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    // Persistent wrap-up banner appears with Submit for Evaluation button.
    const submitBtn = screen.getByRole('button', { name: 'Submit for Evaluation' })
    expect(submitBtn).toBeInTheDocument()

    // Mutation controls stay visibly disabled during wrap-up review.
    expect(screen.getByLabelText('Programming language')).toBeDisabled()
    expect(screen.getByRole('button', { name: /Run Code/ })).toBeDisabled()
    expect(screen.getByLabelText('Interview response')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()

    // Clicking Submit for Evaluation reopens the end dialog.
    await user.click(submitBtn)
    expect(screen.getByRole('dialog')).toHaveAttribute('open')
  })

  it('prevents dismissing the end dialog via the header close button while ending is in flight', async () => {
    const user = userEvent.setup()
    let resolveEnd
    const endInterview = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveEnd = resolve
        })
    )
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
    expect(within(dialog).getByRole('button', { name: 'Ending…' })).toBeDisabled()

    // Clicking the header close button must not dismiss while ending is true.
    await user.click(within(dialog).getByRole('button', { name: 'Close dialog' }))
    expect(screen.getByRole('dialog')).toHaveAttribute('open')

    resolveEnd('sess-9')
    expect(await screen.findByText('RESULTS_MARKER')).toBeInTheDocument()
  })

  it('shows the workspace loading skeleton while session is null and never flashes the dead-end message', async () => {
    let resolveFetch
    const fetchSession = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        })
    )
    const resumeFrom = vi.fn().mockResolvedValue(undefined)
    const sendGreeting = vi.fn()
    const state = liveState({
      session: null,
      fetchSession,
      resumeFrom,
      sendGreeting,
    })
    useLiveInterview.mockReturnValue(state)

    const { rerender } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(screen.getByText('Loading interview workspace…')).toBeInTheDocument()
    expect(screen.queryByText(/No active session/i)).not.toBeInTheDocument()
    expect(fetchSession).toHaveBeenCalledWith('sess-9')

    // Once hydration resolves and the hook populates session, the live workspace renders cleanly.
    useLiveInterview.mockReturnValue(
      liveState({
        fetchSession,
        resumeFrom,
        sendGreeting,
      })
    )
    resolveFetch(activeState('active'))
    rerender(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(await screen.findByText('Design a Sliding-Window Rate Limiter')).toBeInTheDocument()
    expect(screen.queryByText(/No active session/i)).not.toBeInTheDocument()
    expect(resumeFrom).toHaveBeenCalledWith(expect.objectContaining({ session_id: 'sess-9', status: 'active' }))
    expect(sendGreeting).toHaveBeenCalledTimes(1)
  })

  it('stays on the session route with a recovery card on transient 500 error and recovers on Retry connection', async () => {
    const user = userEvent.setup()
    const fetchSession = vi
      .fn()
      .mockRejectedValueOnce({ response: { status: 500, data: { detail: 'Internal Server Error' } } })
      .mockResolvedValueOnce(activeState('active'))
    const resumeFrom = vi.fn().mockResolvedValue(undefined)
    const sendGreeting = vi.fn()

    useLiveInterview.mockReturnValue(
      liveState({
        session: null,
        fetchSession,
        resumeFrom,
        sendGreeting,
      })
    )

    const { rerender } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
          <Route path="/dashboard/interview" element={<div>LOBBY_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    expect(
      await screen.findByRole('heading', { name: "Couldn't reconnect to your interview" })
    ).toBeInTheDocument()
    expect(screen.queryByText('LOBBY_MARKER')).not.toBeInTheDocument()
    expect(screen.queryByText(/\b500\b/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back to lobby' })).toBeInTheDocument()

    // Prepare hydrated session state for retry success.
    useLiveInterview.mockReturnValue(
      liveState({
        fetchSession,
        resumeFrom,
        sendGreeting,
      })
    )
    await user.click(screen.getByRole('button', { name: 'Retry connection' }))
    rerender(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
          <Route path="/dashboard/interview" element={<div>LOBBY_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    expect(await screen.findByText('Design a Sliding-Window Rate Limiter')).toBeInTheDocument()
    expect(fetchSession).toHaveBeenCalledTimes(2)
    expect(resumeFrom).toHaveBeenCalledTimes(1)
  })

  it('redirects ready and evaluating sessions directly to the results debrief route', async () => {
    for (const terminalStatus of ['ready', 'evaluating']) {
      useLiveInterview.mockReturnValue(
        liveState({
          session: null,
          fetchSession: vi.fn().mockResolvedValue(activeState(terminalStatus)),
        })
      )

      const { unmount } = render(
        <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
          <Routes>
            <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
            <Route path="/dashboard/interview/results/:sessionId" element={<div>RESULTS_DEBRIEF</div>} />
          </Routes>
        </MemoryRouter>
      )

      expect(await screen.findByText('RESULTS_DEBRIEF')).toBeInTheDocument()
      unmount()
    }
  })

  it('renders the unavailable state for 404 and abandoned sessions with Back to lobby and optional active resume', async () => {
    const user = userEvent.setup()

    // 404 with no other active session -> unavailable card with Back to lobby.
    useLiveInterview.mockReturnValue(
      liveState({
        session: null,
        fetchSession: vi.fn().mockRejectedValueOnce({ response: { status: 404 } }),
        refreshActive: vi.fn().mockResolvedValueOnce({ status: 'none' }),
      })
    )

    const { unmount } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/missing-1']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
          <Route path="/dashboard/interview" element={<div>LOBBY_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    expect(
      await screen.findByRole('heading', { name: 'Interview session unavailable' })
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Back to lobby' }))
    expect(await screen.findByText('LOBBY_MARKER')).toBeInTheDocument()
    unmount()

    // Abandoned session when another active session exists -> offers Resume active interview.
    useLiveInterview.mockReturnValue(
      liveState({
        session: null,
        fetchSession: vi.fn().mockResolvedValueOnce({
          ...activeState('abandoned'),
          session_id: 'old-sess',
        }),
        refreshActive: vi.fn().mockResolvedValueOnce({
          ...activeState('active'),
          session_id: 'live-sess-2',
        }),
      })
    )

    render(
      <MemoryRouter initialEntries={['/dashboard/interview/old-sess']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
          <Route path="/dashboard/interview" element={<div>LOBBY_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    expect(
      await screen.findByRole('heading', { name: 'This interview session has ended' })
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resume active interview' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back to lobby' })).toBeInTheDocument()
  })

  it('triggers sendGreeting once when resuming a session paused before the opening greeting', async () => {
    const user = userEvent.setup()
    const sendGreeting = vi.fn()
    const resumeSession = vi.fn(async () => {
      sendGreeting()
      return true
    })

    useLiveInterview.mockReturnValue(
      liveState({
        paused: true,
        transcript: [],
        fetchSession: vi.fn().mockResolvedValue(activeState('paused')),
        resumeSession,
        sendGreeting,
      })
    )

    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(await screen.findByRole('heading', { name: 'Interview paused' })).toBeInTheDocument()
    expect(sendGreeting).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Resume interview' }))
    expect(resumeSession).toHaveBeenCalledTimes(1)
    expect(sendGreeting).toHaveBeenCalledTimes(1)
  })

  it('passes session mode in route state when redirecting terminal sessions or ending an interview', async () => {
    const user = userEvent.setup()
    let capturedState = null

    function ResultsSpy() {
      const location = useLocation()
      capturedState = location.state
      return <div>RESULTS_WITH_STATE</div>
    }

    // Terminal redirect from /dashboard/interview/:sessionId
    useLiveInterview.mockReturnValue(
      liveState({
        session: null,
        fetchSession: vi.fn().mockResolvedValue({
          ...activeState('evaluating'),
          mode: 'discussion',
        }),
      })
    )

    const { unmount } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
          <Route path="/dashboard/interview/results/:sessionId" element={<ResultsSpy />} />
        </Routes>
      </MemoryRouter>
    )

    expect(await screen.findByText('RESULTS_WITH_STATE')).toBeInTheDocument()
    expect(capturedState).toEqual({ mode: 'discussion' })
    unmount()

    // Ending an active behavioral session
    capturedState = null
    useLiveInterview.mockReturnValue(
      liveState({
        mode: 'behavioral',
        session: {
          session_id: 'sess-10',
          mode: 'behavioral',
          problem: {
            id: 'conflict',
            title: 'Resolve Roadmap Conflict',
            statement: 'Tell me about a conflict.',
            difficulty: 'medium',
            mode: 'behavioral',
          },
          duration_sec: 1800,
        },
        endInterview: vi.fn().mockResolvedValue('sess-10'),
        fetchSession: vi.fn().mockResolvedValue({
          ...activeState('active'),
          session_id: 'sess-10',
          mode: 'behavioral',
        }),
      })
    )

    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-10']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
          <Route path="/dashboard/interview/results/:sessionId" element={<ResultsSpy />} />
        </Routes>
      </MemoryRouter>
    )

    await user.click(await screen.findByRole('button', { name: 'End Interview' }))
    const dialog = screen.getByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'End & Evaluate' }))

    expect(await screen.findByText('RESULTS_WITH_STATE')).toBeInTheDocument()
    expect(capturedState).toEqual({ mode: 'behavioral' })
  })

  it('omits coding-only skeleton tabs when mode is unknown or non-coding and adapts when mode is known', () => {
    const pendingFetch = vi.fn(() => new Promise(() => {}))

    // Unknown mode while session is null (even when hook defaults iv.mode to 'coding')
    useLiveInterview.mockReturnValue(
      liveState({
        session: null,
        mode: 'coding',
        fetchSession: pendingFetch,
      })
    )

    const { unmount: unmountUnknown } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-unknown']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(screen.getByText('Problem Statement')).toBeInTheDocument()
    expect(screen.getByText('Interviewer')).toBeInTheDocument()
    expect(screen.queryByText('Code Editor')).not.toBeInTheDocument()
    expect(screen.queryByText('AI Assistant')).not.toBeInTheDocument()
    expect(screen.queryByText('Scratchpad')).not.toBeInTheDocument()
    unmountUnknown()

    // Known discussion session during loading overlay
    useLiveInterview.mockReturnValue(
      liveState({
        mode: 'discussion',
        session: {
          session_id: 'sess-disc',
          mode: 'discussion',
          problem: { id: 'p1', title: 'Design Cache', statement: 'Design it.', mode: 'discussion' },
          duration_sec: 2700,
        },
        fetchSession: pendingFetch,
      })
    )

    const { unmount: unmountDiscussion } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-disc']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(screen.getByText('Problem Statement')).toBeInTheDocument()
    expect(screen.getByText('Scratchpad')).toBeInTheDocument()
    expect(screen.getByText('Whiteboard')).toBeInTheDocument()
    expect(screen.getByText('Interviewer')).toBeInTheDocument()
    expect(screen.queryByText('Code Editor')).not.toBeInTheDocument()
    expect(screen.queryByText('AI Assistant')).not.toBeInTheDocument()
    unmountDiscussion()

    // Known behavioral session during loading overlay
    useLiveInterview.mockReturnValue(
      liveState({
        mode: 'behavioral',
        session: {
          session_id: 'sess-beh',
          mode: 'behavioral',
          problem: { id: 'p2', title: 'Conflict Story', statement: 'Tell me.', mode: 'behavioral' },
          duration_sec: 1800,
        },
        fetchSession: pendingFetch,
      })
    )

    const { unmount: unmountBehavioral } = render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-beh']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(screen.getByText('Problem Statement')).toBeInTheDocument()
    expect(screen.getByText('Scratchpad')).toBeInTheDocument()
    expect(screen.getByText('Interviewer')).toBeInTheDocument()
    expect(screen.queryByText('Whiteboard')).not.toBeInTheDocument()
    expect(screen.queryByText('Code Editor')).not.toBeInTheDocument()
    expect(screen.queryByText('AI Assistant')).not.toBeInTheDocument()
    unmountBehavioral()

    // Known coding session preserves Code Editor and AI Assistant tabs
    useLiveInterview.mockReturnValue(
      liveState({
        mode: 'coding',
        session: {
          session_id: 'sess-code',
          mode: 'coding',
          problem: { id: 'p3', title: 'Two Sum', statement: 'Solve it.', mode: 'coding' },
          duration_sec: 2700,
        },
        fetchSession: pendingFetch,
      })
    )

    render(
      <MemoryRouter initialEntries={['/dashboard/interview/sess-code']}>
        <Routes>
          <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(screen.getByText('Problem Statement')).toBeInTheDocument()
    expect(screen.getByText('Code Editor')).toBeInTheDocument()
    expect(screen.getByText('Interviewer')).toBeInTheDocument()
    expect(screen.getByText('AI Assistant')).toBeInTheDocument()
  })
})
