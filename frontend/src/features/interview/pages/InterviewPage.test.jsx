import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../hooks/useLiveInterview', () => ({
  default: vi.fn(),
  clearLiveSessionDraft: vi.fn(),
}))
vi.mock('../../../shared/api/api', () => ({
  default: { post: vi.fn().mockResolvedValue({ data: {} }) },
}))
import api from '../../../shared/api/api'
import useLiveInterview, { clearLiveSessionDraft } from '../hooks/useLiveInterview'
import InterviewPage from './InterviewPage'

const RANKED = [
  {
    id: 'lru-cache',
    title: 'Design an LRU Cache',
    difficulty: 'medium',
    duration_sec: 2700,
    mode: 'coding',
    matched_skills: ['caching', 'redis'],
    match_strength: 'role',
    why: "Backend role — caching, redis are in this role's stack.",
  },
  {
    id: 'rate-limiter',
    title: 'Design a Sliding-Window Rate Limiter',
    difficulty: 'medium',
    duration_sec: 2700,
    mode: 'coding',
    matched_skills: [],
    match_strength: 'general',
    why: 'No stack tags matched — this is from the general practice set.',
  },
  {
    id: 'rag-pipeline-architecture',
    title: 'Design a RAG Pipeline',
    difficulty: 'medium',
    duration_sec: 2400,
    mode: 'discussion',
    matched_skills: [],
    match_strength: 'general',
    why: 'No stack tags matched — this is from the general practice set.',
  },
  {
    id: 'cross-functional-roadmap-conflict',
    title: 'Resolve a Cross-Functional Roadmap Conflict',
    difficulty: 'medium',
    duration_sec: 1800,
    mode: 'behavioral',
    matched_skills: ['priorities', 'trade-offs'],
    match_strength: 'role',
    why: 'Generalist role — behavioral practice covering priorities, trade offs.',
  },
]

const PROBLEMS = RANKED.map(({ id, title, difficulty, duration_sec, mode }) => ({
  id, title, difficulty, duration_sec, mode,
}))

const baseState = (overrides = {}) => ({
  mode: 'coding',
  role: { source: 'job', title: 'Backend Engineer', company: 'Acme', skills: ['Redis'] },
  roles: [{ name: 'Backend Engineer', families: ['backend'] }],
  recommendedMode: 'coding',
  ranked: RANKED,
  problems: PROBLEMS,
  executionEnabled: false,
  history: [],
  loadProblems: vi.fn().mockResolvedValue({
    problems: PROBLEMS,
    ranked: RANKED,
    role: { source: 'job', title: 'Backend Engineer', company: 'Acme', skills: ['Redis'] },
    recommended_mode: 'coding',
  }),
  refreshActive: vi.fn().mockResolvedValue({ status: 'none' }),
  refreshHistory: vi.fn().mockResolvedValue([]),
  join: vi.fn().mockResolvedValue({ session_id: 'sess-9' }),
  testVoice: vi.fn(),
  activity: vi.fn(),
  ...overrides,
})

function renderPage(entry = '/dashboard/interview') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/dashboard/interview" element={<InterviewPage />} />
        <Route path="/dashboard/interview/:sessionId" element={<div>WORKSPACE_MARKER</div>} />
      </Routes>
    </MemoryRouter>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  useLiveInterview.mockReturnValue(baseState())
})

describe('InterviewPage (role-first lobby)', () => {
  it('leads with the role, the mode and a ranked recommendation with its reason', async () => {
    renderPage()

    expect((await screen.findAllByText('Backend Engineer')).length).toBeGreaterThan(0)
    expect(screen.getByText(/from the job you opened/i)).toBeInTheDocument()
    expect(screen.getAllByText('Design an LRU Cache').length).toBeGreaterThan(0)
    expect(screen.getByText(/caching, redis are in this role's stack/i)).toBeInTheDocument()
    // Run-less Phase 1 note stays honest in the lobby.
    expect(screen.getByText(/without a Run button/)).toBeInTheDocument()
  })

  it('starts the recommended problem for the displayed role', async () => {
    const user = userEvent.setup()
    const state = baseState()
    useLiveInterview.mockReturnValue(state)
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Start the interview' }))

    expect(state.join).toHaveBeenCalledWith({
      problemSlug: 'lru-cache',
      language: 'python',
      jobId: null,
      roleTitle: 'Backend Engineer',
      roleSkills: ['Redis'],
    })
    expect(await screen.findByText('WORKSPACE_MARKER')).toBeInTheDocument()
  })

  it('passes a ?job= bridge entry to loadProblems', async () => {
    const state = baseState()
    useLiveInterview.mockReturnValue(state)
    renderPage('/dashboard/interview?job=12')

    expect((await screen.findAllByText('Backend Engineer')).length).toBeGreaterThan(0)
    expect(state.loadProblems).toHaveBeenCalledWith({ jobId: 12 })
  })

  it('switching to discussion re-ranks and hides the language picker', async () => {
    const user = userEvent.setup()
    renderPage()

    const toggle = await screen.findByRole('button', { name: /System design & discussion/i })
    await user.click(toggle)

    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByText('Design a RAG Pipeline').length).toBeGreaterThan(0)
    expect(screen.queryByLabelText('Programming language')).not.toBeInTheDocument()
    expect(screen.getByText(/Notes, not code/i)).toBeInTheDocument()
  })

  it('switching to Behavioral (STAR) updates expectations and hides the language picker', async () => {
    const user = userEvent.setup()
    renderPage()

    const toggle = await screen.findByRole('button', { name: /Behavioral \(STAR\)/i })
    await user.click(toggle)

    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByText('Resolve a Cross-Functional Roadmap Conflict').length).toBeGreaterThan(0)
    expect(screen.queryByLabelText('Programming language')).not.toBeInTheDocument()
    expect(screen.getByText(/One story, on its own clock/i)).toBeInTheDocument()
    expect(screen.getByText(/STAR follow-up probing/i)).toBeInTheDocument()
  })

  it('pre-selects behavioral mode and scenario from AI Guru practice link', async () => {
    renderPage('/dashboard/interview?problem=cross-functional-roadmap-conflict&mode=behavioral')

    const toggle = await screen.findByRole('button', { name: /Behavioral \(STAR\)/i })
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByText('Resolve a Cross-Functional Roadmap Conflict').length).toBeGreaterThan(0)
    expect(screen.queryByLabelText('Programming language')).not.toBeInTheDocument()
  })

  it('offers Resume by default and warns that abandoning forfeits the credits', async () => {
    const state = baseState({
      refreshActive: vi.fn().mockResolvedValue({
        status: 'active',
        session_id: 'sess-9',
        problem: { title: 'Design an LRU Cache' },
        role: { title: 'Backend Engineer' },
        mode: 'coding',
      }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    const banner = await screen.findByRole('status')
    expect(within(banner).getByText(/Design an LRU Cache/)).toBeInTheDocument()
    expect(within(banner).getByRole('link', { name: /Resume interview/i })).toHaveAttribute(
      'href',
      '/dashboard/interview/sess-9'
    )
    expect(within(banner).getByRole('button', { name: /Abandon & start new/i })).toBeInTheDocument()
    expect(within(banner).getByText(/10 credits are not\s+refunded/i)).toBeInTheDocument()
  })

  it('sends a profile-less student to set up a profile instead of claiming an empty bank', async () => {
    useLiveInterview.mockReturnValue(
      baseState({
        role: null,
        ranked: [],
        problems: [],
        needsProfile: true,
        loadProblems: vi.fn().mockResolvedValue(null),
      })
    )
    renderPage()

    expect(await screen.findByText('Add your resume to start')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Go to profile/i })).toHaveAttribute(
      'href',
      '/student/profile'
    )
    expect(screen.getByRole('button', { name: 'Start the interview' })).toBeDisabled()
    expect(screen.queryByText(/bank is empty/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Reload the page/i)).not.toBeInTheDocument()
  })

  it('reports failed lobby reads inline instead of claiming an empty problem bank or history', async () => {
    useLiveInterview.mockReturnValue(
      baseState({
        role: null,
        ranked: [],
        problems: [],
        history: [],
        problemsError: 'Live interview service unavailable',
        historyError: 'Live interview service unavailable',
      })
    )
    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Live interview service unavailable')
    expect(screen.getAllByText('Live interview service unavailable')).toHaveLength(1)
    expect(screen.queryByText('No interviews yet')).not.toBeInTheDocument()
    expect(screen.queryByText(/bank is empty/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument()
  })

  it('renders daily-cap reset notice with zero-credit links and omits See plans on daily-cap 402', async () => {
    const user = userEvent.setup()
    const resetAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString()
    const state = baseState({
      join: vi.fn().mockRejectedValue({
        response: {
          status: 402,
          data: {
            detail: {
              message: 'Daily usage limit reached (20/20 credits used today). Remaining today: 0',
              reason: 'daily_limit_reached',
              is_premium: false,
              can_upgrade_to_resolve: false,
              daily_reset_at: resetAt,
              next_refill_at: '2026-12-27T00:00:00Z',
              credits_used_today: 20,
              max_daily_credits: 20,
              remaining_today: 0,
            },
          },
        },
      }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Start the interview' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Daily usage limit reached')
    expect(alert).toHaveTextContent(/20 of 20 daily credits today/i)
    expect(alert).toHaveTextContent(/resets at/i)
    expect(within(alert).getByRole('link', { name: /review resume \(0 credits\)/i })).toHaveAttribute(
      'href',
      '/student/profile'
    )
    expect(within(alert).getByRole('link', { name: /browse jobs/i })).toHaveAttribute('href', '/jobs')
    expect(within(alert).queryByRole('link', { name: 'See plans' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start the interview' })).toBeDisabled()
  })

  it('renders an inline See plans link for Free Student insufficient credits on HTTP 402', async () => {
    const user = userEvent.setup()
    const state = baseState({
      join: vi.fn().mockRejectedValue({
        response: {
          status: 402,
          data: {
            detail: {
              message: 'Insufficient credits. Need 10, have 5.',
              reason: 'insufficient_credits',
              is_premium: false,
              can_upgrade_to_resolve: true,
              next_refill_at: '2026-12-27T00:00:00Z',
            },
          },
        },
      }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Start the interview' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Insufficient credits. Need 10, have 5.')
    const link = within(alert).getByRole('link', { name: 'See plans' })
    expect(link).toHaveAttribute('href', '/dashboard/upgrade')
  })

  it('omits See plans for Practice Pro insufficient credits on HTTP 402', async () => {
    const user = userEvent.setup()
    const state = baseState({
      join: vi.fn().mockRejectedValue({
        response: {
          status: 402,
          data: {
            detail: {
              message: 'Insufficient credits. Need 10, have 5.',
              reason: 'insufficient_credits',
              is_premium: true,
              can_upgrade_to_resolve: false,
              next_refill_at: '2026-12-27T00:00:00Z',
            },
          },
        },
      }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Start the interview' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/practice pro is active/i)
    expect(within(alert).queryByRole('link', { name: 'See plans' })).not.toBeInTheDocument()
  })

  it('omits the See plans link on non-402 join errors', async () => {
    const user = userEvent.setup()
    const state = baseState({
      join: vi.fn().mockRejectedValue({
        response: { status: 500, data: { detail: 'Interview engine temporarily unavailable' } },
      }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Start the interview' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Interview engine temporarily unavailable')
    expect(within(alert).queryByRole('link', { name: 'See plans' })).not.toBeInTheDocument()
  })

  it('pre-selects problem, mode, language, and role from retry query params', async () => {
    const user = userEvent.setup()
    const state = baseState()
    useLiveInterview.mockReturnValue(state)

    renderPage('/dashboard/interview?problem=rate-limiter&mode=coding&lang=javascript&role=Backend+Engineer')

    expect(await screen.findByDisplayValue('JavaScript')).toBeInTheDocument()
    expect(state.loadProblems).toHaveBeenCalledWith({ roleTitle: 'Backend Engineer' })

    await user.click(screen.getByRole('button', { name: 'Start the interview' }))
    expect(state.join).toHaveBeenCalledWith({
      problemSlug: 'rate-limiter',
      language: 'javascript',
      jobId: null,
      roleTitle: 'Backend Engineer',
      roleSkills: ['Redis'],
    })
  })

  it('safely ignores invalid retry query params and keeps normal defaults', async () => {
    const user = userEvent.setup()
    const state = baseState()
    useLiveInterview.mockReturnValue(state)

    renderPage('/dashboard/interview?problem=nonexistent&mode=invalid&lang=rust&job=notanumber')

    expect(await screen.findByDisplayValue('Python 3')).toBeInTheDocument()
    expect(state.loadProblems).toHaveBeenCalledWith({})

    await user.click(screen.getByRole('button', { name: 'Start the interview' }))
    expect(state.join).toHaveBeenCalledWith(
      expect.objectContaining({
        problemSlug: 'lru-cache',
        language: 'python',
      })
    )
  })

  it('shows View all when history exceeds five rows and filters sessions in the native modal', async () => {
    const user = userEvent.setup()
    const history = Array.from({ length: 7 }, (_, idx) => ({
      session_id: `sess-${idx + 1}`,
      status: idx === 6 ? 'abandoned' : 'ready',
      problem_id: idx === 5 ? 'rag-pipeline-architecture' : 'rate-limiter',
      problem_title: idx === 5 ? 'Design a RAG Pipeline' : `Problem #${idx + 1}`,
      difficulty: 'medium',
      mode: idx === 5 ? 'discussion' : 'coding',
      role_title: 'Backend Engineer',
      overall_score: idx === 6 ? null : 0.8,
      created_at: '2026-12-10T10:00:00Z',
    }))
    useLiveInterview.mockReturnValue(baseState({ history }))
    renderPage()

    const viewAllBtn = await screen.findByRole('button', { name: /View all \(7\)/i })
    await user.click(viewAllBtn)

    const dialog = screen.getByRole('dialog', { hidden: true })
    expect(within(dialog).getByText('All interviews')).toBeInTheDocument()
    expect(within(dialog).getByText('Showing 7 of 7')).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: /Problem #1/i })).toHaveAttribute(
      'href',
      '/dashboard/interview/results/sess-1'
    )
    expect(within(dialog).getByText('Problem #7').closest('a')).toBeNull()

    // Filter by discussion mode
    await user.selectOptions(within(dialog).getByLabelText('Filter by mode'), 'discussion')
    expect(within(dialog).getByText('Showing 1 of 7')).toBeInTheDocument()
    expect(within(dialog).getByText('Design a RAG Pipeline')).toBeInTheDocument()

    // Reset mode and filter by abandoned status
    await user.selectOptions(within(dialog).getByLabelText('Filter by mode'), 'all')
    await user.selectOptions(within(dialog).getByLabelText('Filter by status'), 'abandoned')
    expect(within(dialog).getByText('Showing 1 of 7')).toBeInTheDocument()
    expect(within(dialog).getByText('Problem #7')).toBeInTheDocument()
  })

  it('routes Recent interviews by status, keeps abandoned rows static, and places history above What to expect', async () => {
    const state = baseState({
      history: [
        { session_id: 's-active', problem_title: 'LRU Cache', role_title: 'Backend Engineer', status: 'active', overall_score: null },
        { session_id: 's-created', problem_title: 'Merge Intervals', role_title: 'General', status: 'created', overall_score: null },
        { session_id: 's-ready', problem_title: 'Two Sum', role_title: 'General', status: 'ready', overall_score: 0.84 },
        { session_id: 's-eval', problem_title: 'Design URL Shortener', role_title: 'Backend Engineer', status: 'evaluating', overall_score: null },
        { session_id: 's-abandoned', problem_title: 'Rate Limiter', role_title: 'General', status: 'abandoned', overall_score: null },
      ],
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    const historyHeading = await screen.findByRole('heading', { name: 'Recent interviews' })
    const expectHeading = screen.getByRole('heading', { name: 'What to expect' })
    expect(
      Boolean(historyHeading.compareDocumentPosition(expectHeading) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true)

    const historyCard = historyHeading.closest('section')
    expect(within(historyCard).getByText('5 sessions')).toBeInTheDocument()

    const activeLink = within(historyCard).getByRole('link', { name: /LRU Cache/i })
    expect(activeLink).toHaveAttribute('href', '/dashboard/interview/s-active')
    expect(within(activeLink).getByText(/Resume/i)).toBeInTheDocument()

    const createdLink = within(historyCard).getByRole('link', { name: /Merge Intervals/i })
    expect(createdLink).toHaveAttribute('href', '/dashboard/interview/s-created')
    expect(within(createdLink).getByText(/Resume/i)).toBeInTheDocument()

    const readyLink = within(historyCard).getByRole('link', { name: /Two Sum/i })
    expect(readyLink).toHaveAttribute('href', '/dashboard/interview/results/s-ready')
    expect(within(readyLink).getByText('84%')).toBeInTheDocument()

    const evalLink = within(historyCard).getByRole('link', { name: /Design URL Shortener/i })
    expect(evalLink).toHaveAttribute('href', '/dashboard/interview/results/s-eval')

    const abandonedTitle = within(historyCard).getByText('Rate Limiter')
    expect(abandonedTitle.closest('a')).toBeNull()
    expect(within(historyCard).getByText('Abandoned')).toBeInTheDocument()
  })

  it('routes active, created, and paused rows in All interviews to the live workspace and keeps abandoned static', async () => {
    const user = userEvent.setup()
    const history = [
      { session_id: 's-active', problem_title: 'Active Problem', status: 'active', mode: 'coding', created_at: '2026-12-10T10:00:00Z' },
      { session_id: 's-created', problem_title: 'Created Problem', status: 'created', mode: 'coding', created_at: '2026-12-10T09:00:00Z' },
      { session_id: 's-paused', problem_title: 'Paused Problem', status: 'paused', mode: 'coding', created_at: '2026-12-10T08:00:00Z' },
      { session_id: 's-ready', problem_title: 'Ready Problem', status: 'ready', mode: 'coding', overall_score: 0.9, created_at: '2026-12-10T07:00:00Z' },
      { session_id: 's-eval', problem_title: 'Eval Problem', status: 'evaluating', mode: 'coding', created_at: '2026-12-10T06:00:00Z' },
      { session_id: 's-abandoned', problem_title: 'Abandoned Problem', status: 'abandoned', mode: 'coding', created_at: '2026-12-10T05:00:00Z' },
    ]
    useLiveInterview.mockReturnValue(baseState({ history }))
    renderPage()

    await user.click(await screen.findByRole('button', { name: /View all \(6\)/i }))
    const dialog = screen.getByRole('dialog', { hidden: true })

    expect(within(dialog).getByRole('link', { name: /Active Problem/i })).toHaveAttribute('href', '/dashboard/interview/s-active')
    expect(within(dialog).getByRole('link', { name: /Created Problem/i })).toHaveAttribute('href', '/dashboard/interview/s-created')
    const pausedLink = within(dialog).getByRole('link', { name: /Paused Problem/i })
    expect(pausedLink).toHaveAttribute('href', '/dashboard/interview/s-paused')
    expect(within(pausedLink).getByText('Paused')).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: /Ready Problem/i })).toHaveAttribute('href', '/dashboard/interview/results/s-ready')
    expect(within(dialog).getByText('Abandoned Problem').closest('a')).toBeNull()
  })

  it('requires confirmation before abandoning a session and cancels cleanly without calling /abandon', async () => {
    const user = userEvent.setup()
    const state = baseState({
      refreshActive: vi.fn().mockResolvedValue({
        status: 'paused',
        session_id: 'sess-9',
        problem: { title: 'Design an LRU Cache' },
        role: { title: 'Backend Engineer' },
        mode: 'coding',
      }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    const banner = await screen.findByRole('status')
    expect(within(banner).getByText(/\(paused\)/i)).toBeInTheDocument()

    await user.click(within(banner).getByRole('button', { name: /Abandon & start new/i }))
    const dialog = screen.getByRole('dialog', { hidden: true })
    expect(within(dialog).getByText('Abandon interview?')).toBeInTheDocument()
    expect(within(dialog).getByText(/10 credits.*non-refundable/i)).toBeInTheDocument()

    // Dismissing does not call /abandon.
    await user.click(within(dialog).getByRole('button', { name: /Keep session/i }))
    expect(api.post).not.toHaveBeenCalled()

    // Confirming calls /abandon and clears the local draft.
    await user.click(within(banner).getByRole('button', { name: /Abandon & start new/i }))
    const confirmDialog = screen.getByRole('dialog', { hidden: true })
    await user.click(within(confirmDialog).getByRole('button', { name: /Abandon session/i }))
    expect(api.post).toHaveBeenCalledWith('/api/live-interview/sess-9/abandon')
    expect(clearLiveSessionDraft).toHaveBeenCalledWith('sess-9')
  })

  it('guards Start the interview against rapid double-clicks and shows disabled Starting... state', async () => {
    const user = userEvent.setup()
    let resolveJoin
    const joinPromise = new Promise((resolve) => {
      resolveJoin = resolve
    })
    const state = baseState({
      join: vi.fn(() => joinPromise),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    const startBtn = await screen.findByRole('button', { name: 'Start the interview' })
    await user.click(startBtn)

    const busyBtn = screen.getByRole('button', { name: 'Starting...' })
    expect(busyBtn).toBeDisabled()
    expect(busyBtn).toHaveAttribute('aria-busy', 'true')

    // Rapid second click cannot trigger a duplicate join call.
    await user.click(busyBtn)
    expect(state.join).toHaveBeenCalledTimes(1)

    resolveJoin({ session_id: 'sess-9' })
    expect(await screen.findByText('WORKSPACE_MARKER')).toBeInTheDocument()
  })

  it('blocks silent reuse in the setup footer when a paused or active session exists', async () => {
    const state = baseState({
      refreshActive: vi.fn().mockResolvedValue({
        status: 'paused',
        session_id: 'sess-paused',
        problem: { title: 'Rate Limiter' },
        role: { title: 'Backend Engineer' },
        mode: 'coding',
      }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    await screen.findByRole('status')
    expect(screen.queryByRole('button', { name: 'Start the interview' })).not.toBeInTheDocument()
    expect(
      screen.getByText(/Finish or abandon your paused/i)
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Resume Rate Limiter/i })).toHaveAttribute(
      'href',
      '/dashboard/interview/sess-paused'
    )
    expect(screen.getAllByRole('button', { name: /Abandon & start new/i }).length).toBe(2)
  })

  it('renders an identical load and /active failure message once while keeping the status retry', async () => {
    useLiveInterview.mockReturnValue(
      baseState({
        role: null,
        ranked: [],
        problems: [],
        history: [],
        problemsError: 'Service unavailable right now',
        historyError: 'Service unavailable right now',
        refreshActive: vi
          .fn()
          .mockRejectedValueOnce({
            response: { status: 500, data: { detail: 'Service unavailable right now' } },
          })
          .mockResolvedValueOnce({ status: 'none' }),
      })
    )
    renderPage()

    await screen.findByText(/Service unavailable right now/i)
    expect(screen.getAllByText(/Service unavailable right now/i)).toHaveLength(1)
    expect(screen.getByRole('button', { name: /Retry status check/i })).toBeInTheDocument()
  })

  it('keeps Start disabled until the /active resumable check settles', async () => {
    let resolveActive
    const pending = new Promise((resolve) => {
      resolveActive = resolve
    })
    const state = baseState({ refreshActive: vi.fn(() => pending) })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    const startBtn = await screen.findByRole('button', { name: 'Start the interview' })
    expect(startBtn).toBeDisabled()

    await act(async () => {
      resolveActive({ status: 'none' })
    })
    expect(startBtn).toBeEnabled()
  })

  it('blocks Start and offers Retry when the /active check fails', async () => {
    const user = userEvent.setup()
    const state = baseState({
      refreshActive: vi
        .fn()
        .mockRejectedValueOnce({ response: { status: 503, data: { detail: 'Status check unavailable' } } })
        .mockResolvedValueOnce({ status: 'none' }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    expect(await screen.findByText(/Status check unavailable/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Start the interview' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Retry status check/i }))
    expect(await screen.findByRole('button', { name: 'Start the interview' })).toBeEnabled()
    expect(state.refreshActive).toHaveBeenCalledTimes(2)
  })

  it('does not navigate when join reuses an active session; refreshes the banner instead', async () => {
    const user = userEvent.setup()
    const state = baseState({
      refreshActive: vi
        .fn()
        .mockResolvedValueOnce({ status: 'none' })
        .mockResolvedValueOnce({
          status: 'active',
          session_id: 'sess-existing',
          problem: { title: 'Rate Limiter' },
          role: { title: 'Backend Engineer' },
          mode: 'coding',
        }),
      join: vi.fn().mockResolvedValue({ status: 'active', session_id: 'sess-existing' }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    await user.click(await screen.findByRole('button', { name: 'Start the interview' }))

    expect(state.join).toHaveBeenCalledTimes(1)
    expect(state.refreshActive).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('WORKSPACE_MARKER')).not.toBeInTheDocument()
    const banner = await screen.findByRole('status')
    expect(within(banner).getByRole('link', { name: /Resume interview/i })).toHaveAttribute(
      'href',
      '/dashboard/interview/sess-existing'
    )
  })

  it.each([404, 409])(
    'refreshes resumable state and closes the stale abandon modal on HTTP %i',
    async (status) => {
      const user = userEvent.setup()
      const state = baseState({
        refreshActive: vi
          .fn()
          .mockResolvedValueOnce({
            status: 'active',
            session_id: 'sess-gone',
            problem: { title: 'Rate Limiter' },
            role: { title: 'Backend Engineer' },
            mode: 'coding',
          })
          .mockResolvedValueOnce({ status: 'none' }),
      })
      useLiveInterview.mockReturnValue(state)
      api.post.mockRejectedValueOnce({ response: { status, data: { detail: 'Session already ended' } } })
      renderPage()

      const banner = await screen.findByRole('status')
      await user.click(within(banner).getByRole('button', { name: /Abandon & start new/i }))
      const dialog = screen.getByRole('dialog', { hidden: true })
      await user.click(within(dialog).getByRole('button', { name: /Abandon session/i }))

      await waitFor(() => expect(state.refreshActive).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(await screen.findByRole('button', { name: 'Start the interview' })).toBeEnabled()
    }
  )

  it('shows an informational free-reuse banner and zero-credit Start copy when an existing resumable session has status created', async () => {
    const user = userEvent.setup()
    const state = baseState({
      refreshActive: vi.fn().mockResolvedValue({
        status: 'created',
        session_id: 'sess-created',
        problem: { title: 'Rate Limiter' },
        role: { title: 'Backend Engineer' },
        mode: 'coding',
      }),
      join: vi.fn().mockResolvedValue({ status: 'created', session_id: 'sess-created' }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    const banner = await screen.findByRole('status')
    expect(within(banner).getByText(/Paid session ready: Rate Limiter · Backend Engineer · Coding \(not started yet\)/i)).toBeInTheDocument()
    expect(
      within(banner).getByText(/Your 10-credit session has not started yet\. Resume it now, or pick any role or problem below to reuse it at no extra cost\./i)
    ).toBeInTheDocument()
    expect(within(banner).getByRole('link', { name: /Resume interview/i })).toHaveAttribute(
      'href',
      '/dashboard/interview/sess-created'
    )
    expect(within(banner).queryByRole('button', { name: /Abandon & start new/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Abandon & start new/i })).not.toBeInTheDocument()
    expect(within(banner).queryByText(/not refunded/i)).not.toBeInTheDocument()
    expect(banner.textContent).not.toMatch(/\bcreated\b/i)

    const startBtn = screen.getByRole('button', { name: 'Start the interview' })
    expect(startBtn).toBeEnabled()
    expect(
      screen.getByText(/0 extra credits — reuses your unstarted paid session \(turns and coach prompts are free\)\./i)
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/10 credits, charged once — turns and coach prompts are free\./i)
    ).not.toBeInTheDocument()

    await user.click(startBtn)
    expect(state.join).toHaveBeenCalledTimes(1)
    expect(api.post).not.toHaveBeenCalled()
    expect(await screen.findByText('WORKSPACE_MARKER')).toBeInTheDocument()
  })

  it('keeps the abandon modal open with an inline ErrorNotice on failure and allows retry or dismissal', async () => {
    const user = userEvent.setup()
    const state = baseState({
      refreshActive: vi.fn().mockResolvedValue({
        status: 'active',
        session_id: 'sess-9',
        problem: { title: 'Design an LRU Cache' },
        role: { title: 'Backend Engineer' },
        mode: 'coding',
      }),
    })
    useLiveInterview.mockReturnValue(state)
    api.post
      .mockRejectedValueOnce({
        response: { status: 503, data: { detail: 'Unable to abandon session right now.' } },
      })
      .mockResolvedValueOnce({ data: {} })

    renderPage()

    const banner = await screen.findByRole('status')
    await user.click(within(banner).getByRole('button', { name: /Abandon & start new/i }))

    const dialog = screen.getByRole('dialog', { hidden: true })
    await user.click(within(dialog).getByRole('button', { name: /Abandon session/i }))

    // Modal stays open and shows the API error notice with an enabled retry button.
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Unable to abandon session right now.')
    expect(clearLiveSessionDraft).not.toHaveBeenCalled()
    const retryBtn = within(dialog).getByRole('button', { name: /Abandon session/i })
    expect(retryBtn).toBeEnabled()

    // Closing clears the error when reopened.
    await user.click(within(dialog).getByRole('button', { name: /Keep session/i }))
    await user.click(within(banner).getByRole('button', { name: /Abandon & start new/i }))
    const reopenedDialog = screen.getByRole('dialog', { hidden: true })
    expect(within(reopenedDialog).queryByRole('alert')).not.toBeInTheDocument()

    // Retrying succeeds and clears the local draft.
    await user.click(within(reopenedDialog).getByRole('button', { name: /Abandon session/i }))
    expect(api.post).toHaveBeenCalledTimes(2)
    expect(clearLiveSessionDraft).toHaveBeenCalledWith('sess-9')
  })
})
