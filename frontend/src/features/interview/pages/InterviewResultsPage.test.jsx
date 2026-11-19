import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import InterviewResultsPage from './InterviewResultsPage'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
  apiUrl: (path) => path,
}))

import api from '../../../shared/api/api'

const SESSION_JWT = 'session-jwt-abc123'

const completedResults = {
  status: 'completed',
  overall_score: 0.84,
  questions_review: [
    {
      question_id: 101,
      question: 'Explain how closures work.',
      answer: 'A closure captures the lexical scope of its defining function.',
      score: 0.9,
      status: 'evaluated',
      strength: 'Clear explanation of lexical scope',
      missing_concepts: ['Temporal dead zone'],
      feedback: 'Good answer overall.',
    },
  ],
  skill_breakdown: [{ skill: 'JavaScript', score: 0.9, label: 'Strong' }],
  weak_skills: ['CSS'],
  study_plan: '{"weeks": []}',
}

const renderPage = (sessionId = 'sess-1') =>
  render(
    <MemoryRouter initialEntries={[`/dashboard/interview/results/${sessionId}`]}>
      <Routes>
        <Route
          path="/dashboard/interview/results/:sessionId"
          element={<InterviewResultsPage />}
        />
        <Route path="/dashboard/interview" element={<div>INTERVIEW_LOBBY</div>} />
        <Route path="/dashboard" element={<div>DASHBOARD_HOME</div>} />
      </Routes>
    </MemoryRouter>
  )

describe('InterviewResultsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    sessionStorage.setItem('_secure_token', btoa(JSON.stringify(SESSION_JWT)))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Question feedback is streamed with raw fetch, not axios.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, body: null }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('renders the processing state while polling, then the finished report', async () => {
    api.get.mockResolvedValueOnce({
      data: { status: 'processing', completed: 2, total: 5 },
    })
    api.get.mockResolvedValueOnce({ data: completedResults })

    renderPage()

    expect(await screen.findByText('Analyzing Responses')).toBeInTheDocument()
    await waitFor(() => {
      const status = screen.getByRole('status')
      expect(status).toHaveTextContent('Scored 2 of 5 responses')
      expect(status).toHaveAttribute('aria-live', 'polite')
    })
    expect(api.get).toHaveBeenCalledWith('/api/interview/results/sess-1')

    // The hook schedules the next poll with real setTimeout (2s backoff).
    expect(
      await screen.findByText('Mock Practice Scorecard', {}, { timeout: 4000 })
    ).toBeInTheDocument()
    expect(screen.queryByText('Analyzing Responses')).not.toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(2)
  })

  it('exposes the streaming feedback container as a polite live region', async () => {
    api.get.mockResolvedValue({ data: completedResults })
    const user = userEvent.setup()

    renderPage()
    await screen.findByText('Mock Practice Scorecard')

    await user.click(
      screen.getByRole('button', { name: /explain how closures work/i })
    )

    const region = (await screen.findByText(/Detailed AI Feedback/)).closest(
      '[role="status"]'
    )
    expect(region).not.toBeNull()
    expect(region).toHaveAttribute('aria-live', 'polite')
    expect(fetch).toHaveBeenCalledWith(
      '/api/interview/feedback/101',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Bearer ${SESSION_JWT}` }),
      })
    )
  })

  it('renders the error state with a recovery action when the session load fails', async () => {
    api.get.mockRejectedValue({
      response: { status: 404, data: { detail: 'Interview session not found' } },
    })
    const user = userEvent.setup()

    renderPage()

    // The failure must be announced (role="alert") and keep the backend detail.
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Error Loading Report')
    expect(alert).toHaveTextContent('Interview session not found')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /back to interview lobby/i }))
    expect(await screen.findByText('INTERVIEW_LOBBY')).toBeInTheDocument()
  })

  it('renders the score, verdict, skill breakdown and question review from the payload', async () => {
    api.get.mockResolvedValue({ data: completedResults })

    renderPage()

    expect(await screen.findByText('Mock Practice Scorecard')).toBeInTheDocument()
    // Ring score plus the inline "overall match score of 84%" sentence.
    expect(screen.getAllByText('84%').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText(/overall match score of/i)).toHaveTextContent('84%')
    expect(screen.getByText(/Excellent Job!/)).toBeInTheDocument()
    // "Strong" is both the ring verdict and the matching tier.
    expect(screen.getAllByText('Strong').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('1 questions')).toBeInTheDocument()
    expect(screen.getByText('Topic Skill Breakdown')).toBeInTheDocument()
    expect(screen.getByText('JavaScript')).toBeInTheDocument()
    expect(screen.getByText('90% · Strong')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /explain how closures work/i })
    ).toBeInTheDocument()
  })

  it('wires the scorecard navigation actions to their real destinations', async () => {
    api.get.mockResolvedValue({ data: completedResults })
    const user = userEvent.setup()

    // NOTE: the brief mentions "Back to Practice" / "Review Answers"; the
    // shipped page has neither. Its actions are "Start New Practice"
    // (-> /dashboard/interview) and "Return to Dashboard Workspace"
    // (-> /dashboard), so those are what is asserted here.
    const first = renderPage()
    await screen.findByText('Mock Practice Scorecard')
    await user.click(screen.getByRole('button', { name: /start new practice/i }))
    expect(await screen.findByText('INTERVIEW_LOBBY')).toBeInTheDocument()
    first.unmount()

    renderPage()
    await screen.findByText('Mock Practice Scorecard')
    await user.click(
      screen.getByRole('button', { name: /return to dashboard workspace/i })
    )
    expect(await screen.findByText('DASHBOARD_HOME')).toBeInTheDocument()
  })
})
