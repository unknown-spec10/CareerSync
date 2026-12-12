import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))
vi.mock('../components/Evaluating', () => ({
  default: ({ onReady }) => (
    <button
      type="button"
      onClick={() =>
        onReady({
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
  ),
}))

import api from '../../../shared/api/api'
import InterviewResultsPage from './InterviewResultsPage'

beforeEach(() => {
  vi.clearAllMocks()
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

  it('shows Open Learning Path up front when a path already exists for the session', async () => {
    const user = userEvent.setup()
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
})
