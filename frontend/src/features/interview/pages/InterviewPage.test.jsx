import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../hooks/useLiveInterview', () => ({ default: vi.fn() }))
import useLiveInterview from '../hooks/useLiveInterview'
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
]

const PROBLEMS = RANKED.map(
  ({ id, title, difficulty, duration_sec, mode }) => ({
    id,
    title,
    difficulty,
    duration_sec,
    mode,
  }),
)

const baseState = (overrides = {}) => ({
  mode: 'coding',
  role: {
    source: 'job',
    title: 'Backend Engineer',
    company: 'Acme',
    skills: ['Redis'],
  },
  roles: [{ name: 'Backend Engineer', families: ['backend'] }],
  recommendedMode: 'coding',
  ranked: RANKED,
  problems: PROBLEMS,
  executionEnabled: false,
  history: [],
  loadProblems: vi.fn().mockResolvedValue({
    problems: PROBLEMS,
    ranked: RANKED,
    role: {
      source: 'job',
      title: 'Backend Engineer',
      company: 'Acme',
      skills: ['Redis'],
    },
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
        <Route
          path="/dashboard/interview/:sessionId"
          element={<div>WORKSPACE_MARKER</div>}
        />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  useLiveInterview.mockReturnValue(baseState())
})

describe('InterviewPage (role-first lobby)', () => {
  it('leads with the role, the mode and a ranked recommendation with its reason', async () => {
    renderPage()

    expect(
      (await screen.findAllByText('Backend Engineer')).length,
    ).toBeGreaterThan(0)
    expect(screen.getByText(/from the job you opened/i)).toBeInTheDocument()
    expect(screen.getAllByText('Design an LRU Cache').length).toBeGreaterThan(0)
    expect(
      screen.getByText(/caching, redis are in this role's stack/i),
    ).toBeInTheDocument()
    // Run-less Phase 1 note stays honest in the lobby.
    expect(screen.getByText(/without a Run button/)).toBeInTheDocument()
  })

  it('starts the recommended problem for the displayed role', async () => {
    const user = userEvent.setup()
    const state = baseState()
    useLiveInterview.mockReturnValue(state)
    renderPage()

    await user.click(
      await screen.findByRole('button', { name: 'Start the interview' }),
    )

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

    expect(
      (await screen.findAllByText('Backend Engineer')).length,
    ).toBeGreaterThan(0)
    expect(state.loadProblems).toHaveBeenCalledWith({ jobId: 12 })
  })

  it('switching to discussion re-ranks and hides the language picker', async () => {
    const user = userEvent.setup()
    renderPage()

    const toggle = await screen.findByRole('button', {
      name: /System design & discussion/i,
    })
    await user.click(toggle)

    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByText('Design a RAG Pipeline').length).toBeGreaterThan(
      0,
    )
    expect(
      screen.queryByLabelText('Programming language'),
    ).not.toBeInTheDocument()
    expect(screen.getByText(/Notes, not code/i)).toBeInTheDocument()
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
    expect(
      within(banner).getByRole('link', { name: /Resume interview/i }),
    ).toHaveAttribute('href', '/dashboard/interview/sess-9')
    expect(
      within(banner).getByRole('button', { name: /Abandon & start new/i }),
    ).toBeInTheDocument()
    expect(
      within(banner).getByText(/10 credits are not\s+refunded/i),
    ).toBeInTheDocument()
  })

  it('sends a profile-less student to set up a profile instead of claiming an empty bank', async () => {
    useLiveInterview.mockReturnValue(
      baseState({
        role: null,
        ranked: [],
        problems: [],
        needsProfile: true,
        loadProblems: vi.fn().mockResolvedValue(null),
      }),
    )
    renderPage()

    expect(
      await screen.findByText('Add your resume to start'),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: /Go to profile/i }),
    ).toHaveAttribute('href', '/student/profile')
    expect(
      screen.getByRole('button', { name: 'Start the interview' }),
    ).toBeDisabled()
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
      }),
    )
    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Live interview service unavailable')
    expect(
      screen.getAllByText('Live interview service unavailable'),
    ).toHaveLength(1)
    expect(screen.queryByText('No interviews yet')).not.toBeInTheDocument()
    expect(screen.queryByText(/bank is empty/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument()
  })

  it('renders an inline See plans link on HTTP 402 without a duplicate notice', async () => {
    const user = userEvent.setup()
    const state = baseState({
      join: vi.fn().mockRejectedValue({
        response: {
          status: 402,
          data: {
            detail: 'Daily usage limit reached (20/20 credits used today).',
          },
        },
      }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    await user.click(
      await screen.findByRole('button', { name: 'Start the interview' }),
    )

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(
      'Daily usage limit reached (20/20 credits used today).',
    )
    expect(
      screen.getAllByText(
        'Daily usage limit reached (20/20 credits used today).',
      ),
    ).toHaveLength(1)
    const link = within(alert).getByRole('link', { name: 'See plans' })
    expect(link).toHaveAttribute('href', '/dashboard/upgrade')
  })

  it('omits the See plans link on non-402 join errors', async () => {
    const user = userEvent.setup()
    const state = baseState({
      join: vi.fn().mockRejectedValue({
        response: {
          status: 500,
          data: { detail: 'Interview engine temporarily unavailable' },
        },
      }),
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    await user.click(
      await screen.findByRole('button', { name: 'Start the interview' }),
    )

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Interview engine temporarily unavailable')
    expect(
      within(alert).queryByRole('link', { name: 'See plans' }),
    ).not.toBeInTheDocument()
  })

  it('pre-selects problem, mode, language, and role from retry query params', async () => {
    const user = userEvent.setup()
    const state = baseState()
    useLiveInterview.mockReturnValue(state)

    renderPage(
      '/dashboard/interview?problem=rate-limiter&mode=coding&lang=javascript&role=Backend+Engineer',
    )

    expect(await screen.findByDisplayValue('JavaScript')).toBeInTheDocument()
    expect(state.loadProblems).toHaveBeenCalledWith({
      roleTitle: 'Backend Engineer',
    })

    await user.click(
      screen.getByRole('button', { name: 'Start the interview' }),
    )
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

    renderPage(
      '/dashboard/interview?problem=nonexistent&mode=invalid&lang=rust&job=notanumber',
    )

    expect(await screen.findByDisplayValue('Python 3')).toBeInTheDocument()
    expect(state.loadProblems).toHaveBeenCalledWith({})

    await user.click(
      screen.getByRole('button', { name: 'Start the interview' }),
    )
    expect(state.join).toHaveBeenCalledWith(
      expect.objectContaining({
        problemSlug: 'lru-cache',
        language: 'python',
      }),
    )
  })

  it('shows View all when history exceeds five rows and filters sessions in the native modal', async () => {
    const user = userEvent.setup()
    const history = Array.from({ length: 7 }, (_, idx) => ({
      session_id: `sess-${idx + 1}`,
      status: idx === 6 ? 'abandoned' : 'ready',
      problem_id: idx === 5 ? 'rag-pipeline-architecture' : 'rate-limiter',
      problem_title:
        idx === 5 ? 'Design a RAG Pipeline' : `Problem #${idx + 1}`,
      difficulty: 'medium',
      mode: idx === 5 ? 'discussion' : 'coding',
      role_title: 'Backend Engineer',
      overall_score: idx === 6 ? null : 0.8,
      created_at: '2026-12-10T10:00:00Z',
    }))
    useLiveInterview.mockReturnValue(baseState({ history }))
    renderPage()

    const viewAllBtn = await screen.findByRole('button', {
      name: /View all \(7\)/i,
    })
    await user.click(viewAllBtn)

    const dialog = screen.getByRole('dialog', { hidden: true })
    expect(within(dialog).getByText('All interviews')).toBeInTheDocument()
    expect(within(dialog).getByText('Showing 7 of 7')).toBeInTheDocument()
    expect(
      within(dialog).getByRole('link', { name: /Problem #7/i }),
    ).toHaveAttribute('href', '/dashboard/interview/results/sess-7')

    // Filter by discussion mode
    await user.selectOptions(
      within(dialog).getByLabelText('Filter by mode'),
      'discussion',
    )
    expect(within(dialog).getByText('Showing 1 of 7')).toBeInTheDocument()
    expect(
      within(dialog).getByText('Design a RAG Pipeline'),
    ).toBeInTheDocument()

    // Reset mode and filter by abandoned status
    await user.selectOptions(
      within(dialog).getByLabelText('Filter by mode'),
      'all',
    )
    await user.selectOptions(
      within(dialog).getByLabelText('Filter by status'),
      'abandoned',
    )
    expect(within(dialog).getByText('Showing 1 of 7')).toBeInTheDocument()
    expect(within(dialog).getByText('Problem #7')).toBeInTheDocument()
  })

  it('routes Recent interviews by status, keeps abandoned rows static, and places history above What to expect', async () => {
    const state = baseState({
      history: [
        {
          session_id: 's-active',
          problem_title: 'LRU Cache',
          role_title: 'Backend Engineer',
          status: 'active',
          overall_score: null,
        },
        {
          session_id: 's-created',
          problem_title: 'Merge Intervals',
          role_title: 'General',
          status: 'created',
          overall_score: null,
        },
        {
          session_id: 's-ready',
          problem_title: 'Two Sum',
          role_title: 'General',
          status: 'ready',
          overall_score: 0.84,
        },
        {
          session_id: 's-eval',
          problem_title: 'Design URL Shortener',
          role_title: 'Backend Engineer',
          status: 'evaluating',
          overall_score: null,
        },
        {
          session_id: 's-abandoned',
          problem_title: 'Rate Limiter',
          role_title: 'General',
          status: 'abandoned',
          overall_score: null,
        },
      ],
    })
    useLiveInterview.mockReturnValue(state)
    renderPage()

    const historyHeading = await screen.findByRole('heading', {
      name: 'Recent interviews',
    })
    const expectHeading = screen.getByRole('heading', {
      name: 'What to expect',
    })
    expect(
      Boolean(
        historyHeading.compareDocumentPosition(expectHeading) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true)

    const historyCard = historyHeading.closest('section')
    expect(within(historyCard).getByText('5 sessions')).toBeInTheDocument()

    const activeLink = within(historyCard).getByRole('link', {
      name: /LRU Cache/i,
    })
    expect(activeLink).toHaveAttribute('href', '/dashboard/interview/s-active')
    expect(within(activeLink).getByText(/Resume/i)).toBeInTheDocument()

    const createdLink = within(historyCard).getByRole('link', {
      name: /Merge Intervals/i,
    })
    expect(createdLink).toHaveAttribute(
      'href',
      '/dashboard/interview/s-created',
    )
    expect(within(createdLink).getByText(/Resume/i)).toBeInTheDocument()

    const readyLink = within(historyCard).getByRole('link', {
      name: /Two Sum/i,
    })
    expect(readyLink).toHaveAttribute(
      'href',
      '/dashboard/interview/results/s-ready',
    )
    expect(within(readyLink).getByText('84%')).toBeInTheDocument()

    const evalLink = within(historyCard).getByRole('link', {
      name: /Design URL Shortener/i,
    })
    expect(evalLink).toHaveAttribute(
      'href',
      '/dashboard/interview/results/s-eval',
    )

    const abandonedTitle = within(historyCard).getByText('Rate Limiter')
    expect(abandonedTitle.closest('a')).toBeNull()
    expect(within(historyCard).getByText('Abandoned')).toBeInTheDocument()
  })
})
