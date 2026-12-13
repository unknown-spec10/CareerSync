import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../hooks/useLiveInterview', () => ({ default: vi.fn() }))
import useLiveInterview from '../hooks/useLiveInterview'
import InterviewPage from './InterviewPage'

const baseState = (overrides = {}) => ({
  session: null,
  problems: [
    { id: 'rate-limiter', title: 'Design a Sliding-Window Rate Limiter', difficulty: 'medium', duration_sec: 2700 },
    { id: 'lru-cache', title: 'Design an LRU Cache', difficulty: 'medium', duration_sec: 2700 },
  ],
  suggestedSlug: 'lru-cache',
  suggestionSource: 'resume',
  executionEnabled: false,
  history: [],
  loadProblems: vi.fn().mockResolvedValue({ problems: [], execution_enabled: false, suggested_slug: 'lru-cache' }),
  refreshActive: vi.fn().mockResolvedValue({ status: 'none' }),
  refreshHistory: vi.fn().mockResolvedValue([]),
  join: vi.fn().mockResolvedValue({ session_id: 'sess-9' }),
  testVoice: vi.fn(),
  activity: vi.fn(),
  ...overrides,
})

beforeEach(() => {
  vi.clearAllMocks()
  useLiveInterview.mockReturnValue(baseState())
})

describe('InterviewPage (live lobby)', () => {
  it('renders the problem picker with the suggested problem marked', async () => {
    render(
      <MemoryRouter initialEntries={['/dashboard/interview']}>
        <Routes>
          <Route path="/dashboard/interview" element={<InterviewPage />} />
        </Routes>
      </MemoryRouter>
    )
    const picker = await screen.findByLabelText('Problem')
    // The resume-based suggestion pre-selects its problem.
    expect(picker).toHaveValue('lru-cache')
    expect(screen.getByText(/suggested for you/)).toBeInTheDocument()
    // Run-less Phase 1 note is honest in the lobby.
    expect(screen.getByText(/without a Run button/)).toBeInTheDocument()
  })

  it('joining calls the hook and navigates to the workspace', async () => {
    const user = userEvent.setup()
    const state = baseState()
    useLiveInterview.mockReturnValue(state)
    render(
      <MemoryRouter initialEntries={['/dashboard/interview']}>
        <Routes>
          <Route path="/dashboard/interview" element={<InterviewPage />} />
          <Route path="/dashboard/interview/:sessionId" element={<div>WORKSPACE_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )
    await user.click(await screen.findByRole('button', { name: 'Start the interview' }))
    expect(state.join).toHaveBeenCalledWith('python', 'lru-cache')
    expect(await screen.findByText('WORKSPACE_MARKER')).toBeInTheDocument()
  })

  it('leaves the single <main> landmark to the shell', async () => {
    // DashboardLayout renders `<main id="main-content">`; a page that adds its
    // own nests a landmark inside it (docs/architecture/frontend.md, a11y).
    render(
      <MemoryRouter initialEntries={['/dashboard/interview']}>
        <Routes>
          <Route path="/dashboard/interview" element={<InterviewPage />} />
        </Routes>
      </MemoryRouter>
    )
    await screen.findByLabelText('Problem')
    expect(document.querySelector('main')).toBeNull()
  })

  it('passes a ?job= bridge entry to loadProblems and labels the suggestion by role', async () => {
    // The "Practice for this role" bridge: the job id reaches the problems
    // read, and a job-derived suggestion is labelled as such in the picker.
    const state = baseState({
      suggestedSlug: 'rate-limiter',
      suggestionSource: 'job',
      loadProblems: vi.fn().mockResolvedValue({
        problems: [],
        execution_enabled: false,
        suggested_slug: 'rate-limiter',
        suggested_for_job: true,
      }),
    })
    useLiveInterview.mockReturnValue(state)
    render(
      <MemoryRouter initialEntries={['/dashboard/interview?job=12']}>
        <Routes>
          <Route path="/dashboard/interview" element={<InterviewPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(await screen.findByLabelText('Problem')).toHaveValue('rate-limiter')
    expect(state.loadProblems).toHaveBeenCalledWith(12)
    expect(screen.getByText(/suggested for this role/)).toBeInTheDocument()
    expect(screen.queryByText(/suggested for you/)).not.toBeInTheDocument()
  })
})
