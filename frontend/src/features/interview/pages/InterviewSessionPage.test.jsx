import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import InterviewSessionPage from './InterviewSessionPage'
import useInterviewSession from '../hooks/useInterviewSession'

vi.mock('../hooks/useInterviewSession', () => ({
  default: vi.fn(),
}))

vi.mock('../hooks/useAudioRecorder', () => ({
  default: () => ({
    status: 'idle',
    error: null,
    recordTime: 0,
    recordLimit: 55,
    recordLimitHit: false,
    micStream: null,
    isSpeechSupported: false,
    startRecording: vi.fn(),
    stopRecording: vi.fn(),
    clearRecorder: vi.fn(),
  }),
  MAX_RECORD_SECONDS: 55,
}))

const baseSession = (overrides = {}) => ({
  interviewerPersona: 'Friendly Senior Engineer',
  sessionId: null,
  currentQuestion: null,
  questionNumber: 1,
  totalQuestions: 10,
  isSubmitting: false,
  isComplete: false,
  hint: null,
  hintStreaming: false,
  hintError: null,
  lastAnswerId: null,
  retryAfter: null,
  error: null,
  voiceMode: false,
  questions: [],
  currentIndex: 0,
  recoverSession: vi.fn(),
  submitAnswer: vi.fn(),
  streamHint: vi.fn(),
  navigateToQuestion: vi.fn(),
  finishSession: vi.fn(),
  quitSession: vi.fn(),
  ...overrides,
})

const renderSession = (sessionId = 'sess-1') =>
  render(
    <MemoryRouter initialEntries={[`/dashboard/interview/${sessionId}`]}>
      <Routes>
        <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
        <Route path="/dashboard/interview" element={<div>Setup page marker</div>} />
      </Routes>
    </MemoryRouter>
  )

const activeSession = (overrides = {}) =>
  baseSession({
    sessionId: 'sess-1',
    activeSessionId: 'sess-1',
    currentQuestion: { id: 'q1', text: 'What is REST?', skill_tag: 'API' },
    questions: [{ id: 'q1', text: 'What is REST?', question_number: 1, total_questions: 1, user_answer: null }],
    recoverSession: vi.fn().mockResolvedValue({ success: true }),
    ...overrides,
  })

describe('InterviewSessionPage — ended-session guidance (H6)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows the abandoned guidance for redirect:abandoned', async () => {
    useInterviewSession.mockReturnValue(
      baseSession({
        recoverSession: vi.fn().mockResolvedValue({ success: false, redirect: 'abandoned' }),
      })
    )
    renderSession()

    await screen.findByText('Session Abandoned')
    expect(screen.getByRole('button', { name: 'Start New Interview' })).toBeInTheDocument()
    expect(screen.queryByText('Session Not Found')).not.toBeInTheDocument()
  })

  it('shows the expired guidance for redirect:setup', async () => {
    useInterviewSession.mockReturnValue(
      baseSession({
        recoverSession: vi.fn().mockResolvedValue({ success: false, redirect: 'setup' }),
      })
    )
    renderSession()

    await screen.findByText('Session Expired')
    expect(screen.getByRole('button', { name: 'Start New Interview' })).toBeInTheDocument()
    expect(screen.queryByText('Session Not Found')).not.toBeInTheDocument()
  })

  it('keeps Session Not Found for never-started sessions', async () => {
    useInterviewSession.mockReturnValue(
      baseSession({
        recoverSession: vi.fn().mockResolvedValue({ success: false, notFound: true, error: 'Session not found.' }),
      })
    )
    renderSession()

    await screen.findByText('Session Not Found')
    expect(screen.queryByText('Session Abandoned')).not.toBeInTheDocument()
    expect(screen.queryByText('Session Expired')).not.toBeInTheDocument()
  })

  // Regression: a 5xx used to collapse into the "Session Not Found" screen with
  // no role="alert" and no detail, which misreported an outage as a missing
  // session.
  it('reports a server outage as an announced load error with detail and retry', async () => {
    const recoverSession = vi.fn().mockResolvedValue({
      success: false,
      notFound: false,
      error: 'Database unavailable',
    })
    useInterviewSession.mockReturnValue(baseSession({ recoverSession }))
    renderSession()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't Load Session")
    expect(alert).toHaveTextContent('Database unavailable')
    expect(screen.queryByText('Session Not Found')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /back to interview lobby/i })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(recoverSession).toHaveBeenCalledTimes(2))
    expect(screen.queryByText('Setup page marker')).not.toBeInTheDocument()
  })

  it('stays on the session page when quit fails instead of navigating away (H7)', async () => {
    const quitSession = vi.fn().mockResolvedValue({ success: false, error: 'Could not end session.' })
    useInterviewSession.mockReturnValue(
      activeSession({ quitSession })
    )
    renderSession()

    fireEvent.click(screen.getByRole('button', { name: /quit practice/i }))
    fireEvent.click(await screen.findByRole('button', { name: /leave session/i }))

    expect(quitSession).toHaveBeenCalled()
    // Failed quit must not navigate: the live session page stays rendered.
    expect(screen.queryByText('Setup page marker')).not.toBeInTheDocument()
    expect(await screen.findByText('Could not end session.')).toBeInTheDocument()
  })

  it('does not let Escape dismiss the strict exit confirmation', async () => {
    const quitSession = vi.fn().mockResolvedValue({ success: true })
    useInterviewSession.mockReturnValue(activeSession({ quitSession }))
    renderSession()

    fireEvent.click(screen.getByRole('button', { name: /quit practice/i }))

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Leave practice session?')
    expect(dialog).toHaveTextContent(/mark it as abandoned/i)
    expect(dialog).toHaveTextContent(/Practice Suspension Alert/i)
    expect(screen.getByRole('button', { name: 'Leave Session' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    // closedby="none": Esc is not a dismissal for a destructive confirm.
    expect(dialog).toHaveAttribute('closedby', 'none')

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(quitSession).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: /quit practice/i })).toBeInTheDocument()
  })

  it('keeps the destructive exit strict about backdrop and Esc dismissal', async () => {
    const quitSession = vi.fn().mockResolvedValue({ success: true })
    useInterviewSession.mockReturnValue(activeSession({ quitSession }))
    renderSession()

    fireEvent.click(screen.getByRole('button', { name: /quit practice/i }))
    const dialog = await screen.findByRole('dialog')

    // closedby="none": neither a backdrop press nor a close request dismisses.
    expect(dialog).toHaveAttribute('closedby', 'none')

    fireEvent.pointerDown(dialog)
    fireEvent.pointerUp(dialog)
    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(quitSession).not.toHaveBeenCalled()
  })

  it('disables the destructive confirm while the quit request is in flight', async () => {
    let resolveQuit
    const quitSession = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveQuit = resolve
        })
    )
    useInterviewSession.mockReturnValue(activeSession({ quitSession }))
    renderSession()

    fireEvent.click(screen.getByRole('button', { name: /quit practice/i }))
    fireEvent.click(await screen.findByRole('button', { name: /leave session/i }))

    const confirm = screen.getByRole('button', { name: /leave session/i })
    expect(confirm).toBeDisabled()
    expect(confirm).toHaveAttribute('aria-busy', 'true')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()

    await act(async () => {
      resolveQuit({ success: false, error: 'Could not end session.' })
    })

    // The failure still keeps the session page and reports the reason.
    expect(await screen.findByText('Could not end session.')).toBeInTheDocument()
  })

  it('ignores Escape while the quit request is in flight', async () => {
    let resolveQuit
    const quitSession = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveQuit = resolve
        })
    )
    useInterviewSession.mockReturnValue(activeSession({ quitSession }))
    renderSession()

    fireEvent.click(screen.getByRole('button', { name: /quit practice/i }))
    fireEvent.click(await screen.findByRole('button', { name: /leave session/i }))

    expect(screen.getByRole('dialog')).toHaveAttribute('closedby', 'none')
    fireEvent.keyDown(document, { key: 'Escape' })

    // The quit is already in flight: Esc must not close the dialog out from
    // under it, and it must not re-run the quit either.
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(quitSession).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveQuit({ success: false, error: 'Could not end session.' })
    })

    // Once the request settles the page owns the dialog: it closes itself and
    // reports the failure, so no half-dismissed dialog is left behind.
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await screen.findByText('Could not end session.')).toBeInTheDocument()
    expect(quitSession).toHaveBeenCalledTimes(1)
  })

  it('confirms an early finish through the shared dialog with the same copy', async () => {
    const finishSession = vi.fn().mockResolvedValue({ success: true })
    useInterviewSession.mockReturnValue(activeSession({ finishSession }))
    renderSession()

    fireEvent.click(screen.getByRole('button', { name: /finish practice early/i }))

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Finish Interview Early?')
    expect(dialog).toHaveTextContent(/any unanswered questions will be skipped/i)

    fireEvent.click(screen.getByRole('button', { name: /yes, finish early/i }))

    expect(finishSession).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
})
