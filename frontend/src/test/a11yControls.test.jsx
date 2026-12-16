import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

// One guard suite for the controls a screen reader cannot reach: the auth
// banners that reported an outcome silently, the password-visibility toggles
// that had no accessible name, the interview controls, and the learning-path
// card that was pointer-only. The boundary mocked is HTTP (plus the two
// interview hooks the session page needs to render its recorder).
vi.mock('../shared/api/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    defaults: { headers: { common: {} } },
  },
  API_BASE_URL: '',
  clearApiReadCache: vi.fn(),
}))

vi.mock('../features/interview/hooks/useLiveInterview', () => ({ default: vi.fn() }))
vi.mock('../features/interview/components/EditorPane', () => ({ default: () => null }))
vi.mock('../features/interview/hooks/useAudioRecorder', () => ({
  default: vi.fn(),
  MAX_RECORD_SECONDS: 55,
}))

import api from '../shared/api/api'
import useLiveInterview from '../features/interview/hooks/useLiveInterview'
import useAudioRecorder from '../features/interview/hooks/useAudioRecorder'
import RegisterPage from '../features/auth/pages/RegisterPage'
import VerifyCodePage from '../features/auth/pages/VerifyCodePage'
import LoginPage from '../features/auth/pages/LoginPage'
import ResetPasswordPage from '../features/auth/pages/ResetPasswordPage'
import InterviewPage from '../features/interview/pages/InterviewPage'
import InterviewSessionPage from '../features/interview/pages/InterviewSessionPage'
import Interview from '../features/interview/components/Interview'
import MyLearningPathsPage from '../features/learning/pages/MyLearningPathsPage'
import App from '../app/App'

const recorderState = (overrides = {}) => ({
  status: 'idle',
  error: null,
  recordStartedAt: null,
  recordLimit: 55,
  recordLimitHit: false,
  micStream: null,
  isSpeechSupported: true,
  startRecording: vi.fn(),
  stopRecording: vi.fn(),
  clearRecorder: vi.fn(),
  ...overrides,
})

const liveState = (overrides = {}) => ({
  session: null,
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
  sttSupported: true,
  draft: '',
  setDraft: vi.fn(),
  executionEnabled: false,
  problems: [],
  ranked: [],
  roles: [],
  role: null,
  mode: 'coding',
  recommendedMode: 'coding',
  suggestedSlug: null,
  history: [],
  activity: vi.fn(),
  notify: vi.fn(),
  clock: vi.fn(() => '00:00'),
  join: vi.fn().mockResolvedValue({ session_id: 'sess-1' }),
  resumeFrom: vi.fn().mockResolvedValue(undefined),
  refreshActive: vi.fn().mockResolvedValue({ status: 'none' }),
  loadProblems: vi.fn().mockResolvedValue({ problems: [], execution_enabled: false, suggested_slug: null }),
  refreshHistory: vi.fn().mockResolvedValue([]),
  sendGreeting: vi.fn(),
  send: vi.fn(),
  toggleMic: vi.fn(),
  toggleSpeaker: vi.fn(),
  testVoice: vi.fn(),
  runCode: vi.fn(),
  askCopilot: vi.fn(),
  copySnippet: vi.fn(),
  onCodeChange: vi.fn(),
  selectLanguage: vi.fn(),
  endInterview: vi.fn().mockResolvedValue('sess-1'),
  reset: vi.fn(),
  ...overrides,
})

const renderAt = (ui, entries = ['/']) =>
  render(<MemoryRouter initialEntries={entries}>{ui}</MemoryRouter>)

beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  localStorage.clear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  // InterviewPage only needs lobby defaults; the session page overrides the
  // whole object per test.
  useLiveInterview.mockReturnValue(liveState())
  useAudioRecorder.mockReturnValue(recorderState())
})

afterEach(() => {
  sessionStorage.clear()
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('auth pages — banners are announced', () => {
  it('RegisterPage reports a failed signup in a live alert', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'That email is already registered' } },
    })
    renderAt(<RegisterPage />, ['/register'])

    await user.type(screen.getByLabelText(/full name/i), 'Jane Smith')
    await user.type(screen.getByLabelText(/email address/i), 'jane@example.com')
    await user.type(screen.getByLabelText(/^password$/i), 'password123')
    await user.click(screen.getByRole('button', { name: /create account/i }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('That email is already registered')
  })

  it('RegisterPage announces the verification step it swaps the form for', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValueOnce({ data: {} })
    renderAt(<RegisterPage />, ['/register'])

    await user.type(screen.getByLabelText(/full name/i), 'Jane Smith')
    await user.type(screen.getByLabelText(/email address/i), 'jane@example.com')
    await user.type(screen.getByLabelText(/^password$/i), 'password123')
    await user.click(screen.getByRole('button', { name: /create account/i }))

    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent(/check your email/i)
  })

  it('VerifyCodePage reports a rejected code as an alert and a resend as a status', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'Invalid or expired verification code' } },
    })
    renderAt(
      <Routes>
        <Route path="/verify-code" element={<VerifyCodePage />} />
      </Routes>,
      ['/verify-code?email=student%40example.com']
    )

    await user.type(screen.getByPlaceholderText('Enter 6-digit code'), '000000')
    await user.click(screen.getByRole('button', { name: /verify code/i }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Invalid or expired verification code')

    api.post.mockResolvedValueOnce({ data: { message: 'New verification code sent!' } })
    await user.click(screen.getByRole('button', { name: /resend code/i }))

    const status = await screen.findByRole('status')
    expect(status).toHaveTextContent('New verification code sent!')
  })

  it('LoginPage announces the post-redirect success message', () => {
    renderAt(<Routes><Route path="/login" element={<LoginPage />} /></Routes>, [
      { pathname: '/login', state: { message: 'Email verified successfully! Please login.' } },
    ])

    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Email verified successfully! Please login.')
  })
})

describe('password visibility toggles', () => {
  it('LoginPage names its toggle and exposes the pressed state', async () => {
    const user = userEvent.setup()
    renderAt(<Routes><Route path="/login" element={<LoginPage />} /></Routes>, ['/login'])

    const password = screen.getByPlaceholderText('Enter your password')
    expect(password).toHaveAttribute('type', 'password')

    const show = screen.getByRole('button', { name: 'Show password' })
    expect(show).toHaveAttribute('aria-pressed', 'false')

    await user.click(show)

    expect(screen.getByRole('button', { name: 'Hide password' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(password).toHaveAttribute('type', 'text')
  })

  it('RegisterPage names its toggle and exposes the pressed state', async () => {
    const user = userEvent.setup()
    renderAt(<RegisterPage />, ['/register'])

    const password = screen.getByPlaceholderText('Min. 8 characters')
    await user.click(screen.getByRole('button', { name: 'Show password' }))

    expect(password).toHaveAttribute('type', 'text')
    expect(screen.getByRole('button', { name: 'Hide password' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })

  it('ResetPasswordPage gives the new and confirm toggles distinct names', async () => {
    const user = userEvent.setup()
    renderAt(<ResetPasswordPage />, ['/reset-password'])

    const newPassword = screen.getByLabelText('New Password')
    const confirmPassword = screen.getByLabelText('Confirm New Password')

    await user.click(screen.getByRole('button', { name: 'Show password' }))

    expect(newPassword).toHaveAttribute('type', 'text')
    // The two toggles are independent, and each one still names its own field.
    expect(confirmPassword).toHaveAttribute('type', 'password')
    expect(screen.getByRole('button', { name: 'Hide password' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(
      screen.getByRole('button', { name: 'Show confirmation password' })
    ).toHaveAttribute('aria-pressed', 'false')
  })
})

describe('interview controls', () => {
  it('InterviewPage history entries link to their results by problem name', async () => {
    const user = userEvent.setup()
    const row = {
      session_id: 'sess-1',
      problem_title: 'Design an LRU Cache',
      status: 'ready',
      overall_score: 0.8,
    }
    useLiveInterview.mockReturnValue(liveState({
      history: [row],
      refreshHistory: vi.fn().mockResolvedValue([row]),
    }))
    renderAt(
      <Routes>
        <Route path="/dashboard/interview" element={<InterviewPage />} />
        <Route
          path="/dashboard/interview/results/:sessionId"
          element={<div>RESULTS_MARKER</div>}
        />
      </Routes>,
      ['/dashboard/interview']
    )

    const link = await screen.findByRole('link', { name: /Design an LRU Cache/ })
    expect(screen.getByRole('button', { name: 'Start the interview' })).toBeInTheDocument()

    await user.click(link)

    expect(await screen.findByText('RESULTS_MARKER')).toBeInTheDocument()
  })

  it('InterviewPage mic check reports unsupported browsers accessibly', async () => {
    const user = userEvent.setup()
    renderAt(
      <Routes>
        <Route path="/dashboard/interview" element={<InterviewPage />} />
      </Routes>,
      ['/dashboard/interview']
    )

    await user.click(await screen.findByRole('button', { name: 'Test Mic' }))
    expect(await screen.findByText('Voice not supported in this browser')).toBeInTheDocument()
  })

  it('InterviewSessionPage shows recorder failures and named mic/speaker toggles', async () => {
    const activeState = {
      status: 'active',
      session_id: 'sess-1',
      problem: { id: 'rate-limiter', title: 'Design a Sliding-Window Rate Limiter', statement: 's', difficulty: 'medium' },
      initial_code: { python: '', javascript: '', cpp: '' },
      language: 'python',
      code: '',
      phase: 'INTRO',
      remaining_sec: 2700,
      duration_sec: 2700,
      transcript: [],
      execution_enabled: false,
    }
    useLiveInterview.mockReturnValue(liveState({
      notice: 'Microphone permission denied',
      session: {
        session_id: 'sess-1',
        problem: activeState.problem,
        duration_sec: 2700,
      },
      refreshActive: vi.fn().mockResolvedValue(activeState),
    }))

    renderAt(
      <Routes>
        <Route path="/dashboard/interview/:sessionId" element={<InterviewSessionPage />} />
      </Routes>,
      ['/dashboard/interview/sess-1']
    )

    expect(await screen.findByText('Microphone permission denied')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Enable Mic/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Toggle speaker' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'End Interview' })).toBeInTheDocument()
    // Run-less Phase 1: no Run Code button while execution is disabled.
    expect(screen.queryByRole('button', { name: /Run Code/ })).not.toBeInTheDocument()
  })

  it('Interview provides single-pointer resize buttons for problem/editor and workspace/sidebar panes in coding mode', async () => {
    const user = userEvent.setup()
    const iv = liveState({
      mode: 'coding',
      phase: 'CORE_TASK',
      session: {
        session_id: 'sess-1',
        problem: { id: 'rate-limiter', title: 'Design a Sliding-Window Rate Limiter', statement: 'Build a rate limiter.', difficulty: 'medium' },
        duration_sec: 2700,
      },
    })

    render(<Interview iv={iv} />)

    // Split resize controls stay hidden until Split view is enabled.
    expect(screen.queryByRole('group', { name: 'Resize problem and editor panes' })).not.toBeInTheDocument()
    expect(screen.queryByRole('separator', { name: 'Resize problem and editor panes' })).not.toBeInTheDocument()

    // Sidebar resize controls live outside the sidebar tablist and hide below lg like their divider.
    const sidebarTablist = screen.getByRole('tablist', { name: 'Sidebar mode' })
    expect(within(sidebarTablist).queryByRole('group')).toBeNull()

    const sidebarGroup = screen.getByRole('group', { name: 'Resize workspace and sidebar' })
    expect(sidebarGroup).toHaveClass('hidden', 'lg:inline-flex')

    const sidebarDivider = screen.getByRole('separator', { name: 'Resize workspace and sidebar' })
    expect(within(sidebarDivider).queryByRole('button')).toBeNull()
    expect(sidebarDivider).toHaveAttribute('aria-valuenow', '65')

    const narrowWorkspace = within(sidebarGroup).getByRole('button', { name: 'Narrow workspace pane' })
    const resetWorkspace = within(sidebarGroup).getByRole('button', { name: '65/35, Reset workspace and sidebar split' })
    const widenWorkspace = within(sidebarGroup).getByRole('button', { name: 'Widen workspace pane' })

    expect(resetWorkspace).toBeDisabled()
    expect(resetWorkspace).toHaveTextContent('65/35')

    // Widen to max (65 -> 75 -> 85) and verify clamping & disabled boundary state.
    await user.click(widenWorkspace)
    expect(sidebarDivider).toHaveAttribute('aria-valuenow', '75')
    expect(resetWorkspace).toBeEnabled()
    expect(resetWorkspace).toHaveTextContent('75/25')
    expect(resetWorkspace).toHaveAccessibleName('75/25, Reset workspace and sidebar split')
    expect(iv.activity).toHaveBeenCalled()

    await user.click(widenWorkspace)
    expect(sidebarDivider).toHaveAttribute('aria-valuenow', '85')
    expect(resetWorkspace).toHaveAccessibleName('85/15, Reset workspace and sidebar split')
    expect(widenWorkspace).toBeDisabled()

    // Reset back to default 65/35.
    await user.click(resetWorkspace)
    expect(sidebarDivider).toHaveAttribute('aria-valuenow', '65')
    expect(resetWorkspace).toBeDisabled()
    expect(resetWorkspace).toHaveAccessibleName('65/35, Reset workspace and sidebar split')
    expect(widenWorkspace).toBeEnabled()

    // Narrow to min (65 -> 55 -> 45 -> 40) and verify clamping & disabled boundary state.
    await user.click(narrowWorkspace)
    expect(sidebarDivider).toHaveAttribute('aria-valuenow', '55')
    await user.click(narrowWorkspace)
    expect(sidebarDivider).toHaveAttribute('aria-valuenow', '45')
    await user.click(narrowWorkspace)
    expect(sidebarDivider).toHaveAttribute('aria-valuenow', '40')
    expect(narrowWorkspace).toBeDisabled()

    // Existing keyboard resizing on the separator stays synchronized with the buttons.
    sidebarDivider.focus()
    await user.keyboard('{ArrowRight}')
    expect(sidebarDivider).toHaveAttribute('aria-valuenow', '42')
    expect(resetWorkspace).toHaveAccessibleName('42/58, Reset workspace and sidebar split')
    expect(narrowWorkspace).toBeEnabled()

    // Enable Split view and test problem/editor single-pointer resize buttons.
    await user.click(screen.getByRole('button', { name: 'Split' }))
    const splitGroup = screen.getByRole('group', { name: 'Resize problem and editor panes' })
    const splitDivider = screen.getByRole('separator', { name: 'Resize problem and editor panes' })
    expect(within(splitDivider).queryByRole('button')).toBeNull()
    expect(splitDivider).toHaveAttribute('aria-valuenow', '38')

    const narrowProblem = within(splitGroup).getByRole('button', { name: 'Narrow problem pane' })
    const resetProblem = within(splitGroup).getByRole('button', { name: '38/62, Reset problem and editor split' })
    const widenProblem = within(splitGroup).getByRole('button', { name: 'Widen problem pane' })

    expect(resetProblem).toBeDisabled()
    expect(resetProblem).toHaveTextContent('38/62')

    // Narrow to min (38 -> 28 -> 20).
    await user.click(narrowProblem)
    expect(splitDivider).toHaveAttribute('aria-valuenow', '28')
    expect(resetProblem).toBeEnabled()
    expect(resetProblem).toHaveAccessibleName('28/72, Reset problem and editor split')
    await user.click(narrowProblem)
    expect(splitDivider).toHaveAttribute('aria-valuenow', '20')
    expect(resetProblem).toHaveAccessibleName('20/80, Reset problem and editor split')
    expect(narrowProblem).toBeDisabled()

    // Reset to default 38.
    await user.click(resetProblem)
    expect(splitDivider).toHaveAttribute('aria-valuenow', '38')
    expect(resetProblem).toBeDisabled()
    expect(resetProblem).toHaveAccessibleName('38/62, Reset problem and editor split')

    // Widen to max (38 -> 48 -> 58 -> 68 -> 78 -> 80).
    for (const expected of ['48', '58', '68', '78', '80']) {
      await user.click(widenProblem)
      expect(splitDivider).toHaveAttribute('aria-valuenow', expected)
    }
    expect(widenProblem).toBeDisabled()

    // Dragging to a fractional percentage still clamps cleanly on step clicks.
    const splitContainer = splitDivider.parentElement
    vi.spyOn(splitContainer, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 1000,
      top: 0,
      height: 500,
      right: 1000,
      bottom: 500,
      x: 0,
      y: 0,
      toJSON: () => {},
    })
    fireEvent.pointerDown(splitDivider, { clientX: 246 })
    fireEvent.pointerMove(window, { clientX: 246 })
    fireEvent.pointerUp(window)
    expect(splitDivider).toHaveAttribute('aria-valuenow', '25')
    expect(resetProblem).toHaveTextContent('25/75')
    expect(resetProblem).toHaveAccessibleName('25/75, Reset problem and editor split')
    expect(narrowProblem).toBeEnabled()

    await user.click(narrowProblem)
    expect(splitDivider).toHaveAttribute('aria-valuenow', '20')
    expect(narrowProblem).toBeDisabled()
  })

  it('Interview uses scratchpad-accurate resize labels and keeps sidebar controls outside tablist in discussion mode', async () => {
    const user = userEvent.setup()
    const iv = liveState({
      mode: 'discussion',
      phase: 'CORE_TASK',
      codeByLang: { notes: 'Initial architecture notes' },
      session: {
        session_id: 'sess-2',
        problem: { id: 'news-feed', title: 'Design a News Feed', statement: 'Design a scalable news feed.', difficulty: 'hard' },
        duration_sec: 2700,
      },
    })

    render(<Interview iv={iv} />)

    const sidebarTablist = screen.getByRole('tablist', { name: 'Sidebar mode' })
    expect(within(sidebarTablist).getAllByRole('tab')).toHaveLength(1)
    expect(within(sidebarTablist).queryByRole('group')).toBeNull()

    const sidebarGroup = screen.getByRole('group', { name: 'Resize workspace and sidebar' })
    const sidebarDivider = screen.getByRole('separator', { name: 'Resize workspace and sidebar' })
    await user.click(within(sidebarGroup).getByRole('button', { name: 'Narrow workspace pane' }))
    expect(sidebarDivider).toHaveAttribute('aria-valuenow', '55')
    expect(within(sidebarGroup).getByRole('button', { name: '55/45, Reset workspace and sidebar split' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Split' }))
    const splitGroup = screen.getByRole('group', { name: 'Resize problem and scratchpad panes' })
    const splitDivider = screen.getByRole('separator', { name: 'Resize problem and scratchpad panes' })
    expect(splitDivider).toHaveAttribute('aria-valuenow', '38')
    expect(within(splitGroup).getByRole('button', { name: '38/62, Reset problem and scratchpad split' })).toBeDisabled()

    await user.click(within(splitGroup).getByRole('button', { name: 'Widen problem pane' }))
    expect(splitDivider).toHaveAttribute('aria-valuenow', '48')

    await user.click(within(splitGroup).getByRole('button', { name: '48/52, Reset problem and scratchpad split' }))
    expect(splitDivider).toHaveAttribute('aria-valuenow', '38')
    expect(within(splitGroup).getByRole('button', { name: '38/62, Reset problem and scratchpad split' })).toBeDisabled()
  })
})

describe('learning-path cards are reachable by keyboard', () => {
  const path = {
    id: 11,
    status: 'active',
    created_at: '2026-10-01T10:00:00Z',
    priority_skills: ['Python', 'SQL'],
    progress_percentage: 40,
    skill_gaps: {},
  }

  it('opens the path from a real link and keeps the row actions out of it', async () => {
    const user = userEvent.setup()
    sessionStorage.setItem('_secure_db_applicant_id', btoa(JSON.stringify(7)))
    api.get.mockResolvedValue({ data: [path] })

    renderAt(
      <Routes>
        <Route path="/dashboard/learning-paths" element={<MyLearningPathsPage />} />
        <Route
          path="/dashboard/learning-path/:pathId"
          element={<div>LEARNING_PATH_DETAIL</div>}
        />
      </Routes>,
      ['/dashboard/learning-paths']
    )

    const link = await screen.findByRole('link', { name: /python & sql learning path/i })
    expect(link).toHaveAttribute('href', '/dashboard/learning-path/11')
    // The toggle/delete buttons must stay outside the link: a button nested in
    // a link is invalid and its clicks would navigate.
    expect(within(link).queryByRole('button')).toBeNull()
    expect(screen.getByRole('button', { name: 'Delete learning path' })).toBeInTheDocument()

    await user.click(link)

    expect(await screen.findByText('LEARNING_PATH_DETAIL')).toBeInTheDocument()
  })
})

describe('skip link stacking', () => {
  it('renders the skip link fixed above the navbar and targeting #main-content', () => {
    window.history.pushState({}, '', '/')
    render(<App />)

    const skipLink = screen.getByRole('link', { name: 'Skip to main content' })
    expect(skipLink).toHaveAttribute('href', '#main-content')
    expect(skipLink).toHaveClass('sr-only', 'focus:not-sr-only', 'focus:fixed', 'focus:z-[60]')
    expect(skipLink).not.toHaveClass('focus:absolute', 'focus:z-50')
    expect(document.getElementById('main-content')).toBeInTheDocument()
  })
})
