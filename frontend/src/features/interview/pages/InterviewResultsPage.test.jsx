import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import * as cachedQuery from '../../../shared/hooks/useCachedQuery'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

// The Evaluating stub hands the page whatever payload the test wants: a coding
// debrief by default, a discussion debrief with a role when one is set.
const stub = vi.hoisted(() => ({ payload: null, lastMode: undefined }))

vi.mock('../components/Evaluating', () => ({
  default: ({ mode, onReady }) => {
    stub.lastMode = mode
    return (
      <button
        type="button"
        data-mode={mode ?? ''}
        onClick={() =>
          onReady(stub.payload || {
            session_id: 'sess-9',
            status: 'READY',
            executive_summary: 'Done.',
            rubric: {
              problem_solving: { score: 4, max: 5, summary: 'Sound.' },
              code_quality: { score: 4, max: 5, summary: 'Clean.' },
              communication: { score: 4, max: 5, summary: 'Clear.' },
              ai_collaboration: { score: 4, max: 5, summary: 'Verified usage.' },
            },
            key_moments: [],
            study_plan: [],
          })
        }
      >
        EVALUATING_STUB
      </button>
    )
  },
}))

import api from '../../../shared/api/api'
import InterviewResultsPage from './InterviewResultsPage'

beforeEach(() => {
  vi.clearAllMocks()
  stub.payload = null
  stub.lastMode = undefined
  api.get.mockResolvedValue({
    data: [{ session_id: 'sess-9', problem_title: 'Design an LRU Cache', status: 'ready' }],
  })
})

describe('InterviewResultsPage (live debrief)', () => {
  it('renders the debrief with learning-path and AI Guru actions', async () => {
    const user = userEvent.setup()
    api.post.mockResolvedValue({ data: { path_id: 42, already_exists: false } })
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/results/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/results/:sessionId" element={<InterviewResultsPage />} />
          <Route path="/dashboard/learning-path/:pathId" element={<div>PATH_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    await user.click(await screen.findByRole('button', { name: 'EVALUATING_STUB' }))
    expect(await screen.findByText('Design an LRU Cache')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'AI Guru Profile' })).toHaveAttribute('href', '/student/ai-guru')

    await user.click(screen.getByRole('button', { name: 'Create Learning Path' }))
    expect(api.post).toHaveBeenCalledWith('/api/interview/generate-learning-path/sess-9')
    expect(await screen.findByRole('link', { name: 'Open Learning Path' })).toBeInTheDocument()
  })

  it('shows Open Learning Path up front when a path already exists for the session', async () => {    const user = userEvent.setup()
    api.get.mockImplementation((url) => {
      if (String(url).includes('/api/learning-paths/by-session/')) {
        return Promise.resolve({ data: { path_id: 42 } })
      }
      return Promise.resolve({
        data: [{ session_id: 'sess-9', problem_title: 'Design an LRU Cache', status: 'ready' }],
      })
    })
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/results/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/results/:sessionId" element={<InterviewResultsPage />} />
          <Route path="/dashboard/learning-path/:pathId" element={<div>PATH_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    await user.click(await screen.findByRole('button', { name: 'EVALUATING_STUB' }))
    expect(await screen.findByRole('link', { name: 'Open Learning Path' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Learning Path' })).toHaveAttribute('href', '/dashboard/learning-path/42')
    expect(screen.queryByRole('button', { name: 'Create Learning Path' })).not.toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('labels a discussion debrief with its role and targets the learning path at it', async () => {
    const user = userEvent.setup()
    stub.payload = {
      session_id: 'sess-9',
      status: 'READY',
      mode: 'discussion',
      role: { source: 'job', title: 'Backend Engineer', company: 'Acme', skills: ['Redis'] },
      executive_summary: 'Structured design conversation.',
      rubric: {
        problem_framing: { score: 4, max: 5, summary: 'Scoped it well.' },
        architecture_depth: { score: 3, max: 5, summary: 'Solid, not deep.' },
        tradeoffs_edge_cases: { score: 3, max: 5, summary: 'Named the cost.' },
        communication: { score: 5, max: 5, summary: 'Very clear.' },
      },
      key_moments: [],
      study_plan: [],
    }
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/results/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/results/:sessionId" element={<InterviewResultsPage />} />
          <Route path="/dashboard/learning-path/:pathId" element={<div>PATH_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    await user.click(await screen.findByRole('button', { name: 'EVALUATING_STUB' }))

    expect(await screen.findByText(/Backend Engineer · Acme — System design & discussion/)).toBeInTheDocument()
    expect(screen.getByText('Problem Framing')).toBeInTheDocument()
    expect(screen.queryByText('Code Quality')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create path for Backend Engineer' })).toBeInTheDocument()
  })

  it('displays the 10-credit cost up front and invalidates credits cache on generation', async () => {
    const user = userEvent.setup()
    const invalidateSpy = vi.spyOn(cachedQuery, 'invalidate')
    api.post.mockResolvedValueOnce({ data: { path_id: 99, already_exists: false } })
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/results/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/results/:sessionId" element={<InterviewResultsPage />} />
          <Route path="/dashboard/learning-path/:pathId" element={<div>PATH_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    await user.click(await screen.findByRole('button', { name: 'EVALUATING_STUB' }))
    expect(await screen.findByText('10 credits')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Create Learning Path' }))
    expect(await screen.findByRole('link', { name: 'Open Learning Path' })).toBeInTheDocument()
    expect(invalidateSpy).toHaveBeenCalledWith(cachedQuery.CACHE_KEYS.credits)
    invalidateSpy.mockRestore()
  })

  it('renders an inline ErrorNotice with See plans link on HTTP 402', async () => {
    const user = userEvent.setup()
    api.post.mockRejectedValueOnce({
      response: { status: 402, data: { detail: 'Insufficient credits. Need 10, have 5.' } },
    })
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/results/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/results/:sessionId" element={<InterviewResultsPage />} />
          <Route path="/dashboard/upgrade" element={<div>UPGRADE_MARKER</div>} />
        </Routes>
      </MemoryRouter>
    )

    await user.click(await screen.findByRole('button', { name: 'EVALUATING_STUB' }))
    await user.click(await screen.findByRole('button', { name: 'Create Learning Path' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Insufficient credits. Need 10, have 5.')
    expect(screen.getAllByText('Insufficient credits. Need 10, have 5.')).toHaveLength(1)
    const link = within(alert).getByRole('link', { name: 'See plans' })
    expect(link).toHaveAttribute('href', '/dashboard/upgrade')
  })

  it('navigates to the lobby with pre-filled retry query params when Retry this problem is clicked', async () => {
    const user = userEvent.setup()
    stub.payload = {
      session_id: 'sess-9',
      status: 'READY',
      mode: 'coding',
      language: 'javascript',
      problem: { id: 'rate-limiter', title: 'Rate Limiter', difficulty: 'medium', mode: 'coding' },
      role: { source: 'job', title: 'Senior Backend Engineer', company: 'Stripe', job_id: 77, skills: [] },
      executive_summary: 'Good work.',
      rubric: {
        problem_solving: { score: 4, max: 5, summary: 'Solid.' },
      },
      key_moments: [],
      study_plan: [],
    }

    let capturedSearch = ''
    function LobbySpy() {
      const location = useLocation()
      capturedSearch = location.search
      return <div>LOBBY_MARKER</div>
    }

    render(
      <MemoryRouter initialEntries={['/dashboard/interview/results/sess-9']}>
        <Routes>
          <Route path="/dashboard/interview/results/:sessionId" element={<InterviewResultsPage />} />
          <Route path="/dashboard/interview" element={<LobbySpy />} />
        </Routes>
      </MemoryRouter>
    )

    await user.click(await screen.findByRole('button', { name: 'EVALUATING_STUB' }))
    expect(await screen.findByText('Rate Limiter')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Retry this problem' }))
    expect(await screen.findByText('LOBBY_MARKER')).toBeInTheDocument()
    const params = new URLSearchParams(capturedSearch)
    expect(params.get('problem')).toBe('rate-limiter')
    expect(params.get('mode')).toBe('coding')
    expect(params.get('lang')).toBe('javascript')
    expect(params.get('job')).toBe('77')
  })

  it('forwards location.state.mode to Evaluating immediately and updates from history row.mode', async () => {
    api.get.mockImplementation((url) => {
      if (String(url).includes('/api/live-interview/history')) {
        return Promise.resolve({
          data: [
            {
              session_id: 'sess-12',
              problem_title: 'Design a Rate Limiter',
              mode: 'discussion',
              status: 'evaluating',
            },
          ],
        })
      }
      return Promise.resolve({ data: {} })
    })

    const { unmount } = render(
      <MemoryRouter
        initialEntries={[
          { pathname: '/dashboard/interview/results/sess-12', state: { mode: 'behavioral' } },
        ]}
      >
        <Routes>
          <Route path="/dashboard/interview/results/:sessionId" element={<InterviewResultsPage />} />
        </Routes>
      </MemoryRouter>
    )

    // Initially uses route state mode before history settles, then updates from history row.mode.
    expect(screen.getByRole('button', { name: 'EVALUATING_STUB' })).toHaveAttribute(
      'data-mode',
      'behavioral'
    )
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'EVALUATING_STUB' })).toHaveAttribute(
        'data-mode',
        'discussion'
      )
    })
    expect(stub.lastMode).toBe('discussion')
    unmount()

    // Direct reload without location.state resolves mode from history row.mode.
    render(
      <MemoryRouter initialEntries={['/dashboard/interview/results/sess-12']}>
        <Routes>
          <Route path="/dashboard/interview/results/:sessionId" element={<InterviewResultsPage />} />
        </Routes>
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'EVALUATING_STUB' })).toHaveAttribute(
        'data-mode',
        'discussion'
      )
    })
    expect(stub.lastMode).toBe('discussion')
  })
})
