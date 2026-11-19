import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import MyLearningPathsPage from './MyLearningPathsPage'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

import api from '../../../shared/api/api'

const enc = (value) => btoa(JSON.stringify(value))

const path = {
  id: 11,
  status: 'active',
  created_at: '2026-10-01T10:00:00Z',
  priority_skills: ['Python', 'SQL', 'System Design', 'Docker'],
  progress_percentage: 40,
  skill_gaps: {},
}

function seedApplicant(applicantId = 7) {
  sessionStorage.setItem('_secure_db_applicant_id', enc(applicantId))
}

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/dashboard/learning-paths']}>
      <Routes>
        <Route path="/dashboard/learning-paths" element={<MyLearningPathsPage />} />
        <Route path="/dashboard/learning-path/:pathId" element={<div>LEARNING_PATH_DETAIL</div>} />
        <Route path="/dashboard/interview" element={<div>INTERVIEW_LOBBY</div>} />
      </Routes>
    </MemoryRouter>
  )

describe('MyLearningPathsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('renders the loading spinner, then the active paths for the stored applicant', async () => {
    seedApplicant()
    let resolvePaths
    api.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePaths = resolve
        })
    )

    const { container } = renderPage()

    expect(container.querySelector('.animate-spin')).not.toBeNull()
    expect(screen.queryByText('My Learning Paths')).not.toBeInTheDocument()

    await act(async () => {
      resolvePaths({ data: [path] })
    })

    expect(await screen.findByText('My Learning Paths')).toBeInTheDocument()
    expect(screen.getByText('Learning Path #11')).toBeInTheDocument()
    expect(screen.getByText('Active')).toBeInTheDocument()
    expect(screen.getByText('Python')).toBeInTheDocument()
    expect(screen.getByText('+1')).toBeInTheDocument()
    expect(screen.getByText('40% Complete')).toBeInTheDocument()
    expect(screen.queryByText('No Active Learning Paths Yet')).not.toBeInTheDocument()
    expect(api.get).toHaveBeenCalledWith('/api/learning-paths/applicant/7')
  })

  it('shows the error alert instead of the empty state when the paths request fails', async () => {
    seedApplicant()
    api.get.mockRejectedValue({
      response: { status: 500, data: { detail: 'Path service down' } },
    })

    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/could not load your learning paths/i)
    expect(alert).toHaveTextContent('Path service down')
    expect(within(alert).getByRole('button', { name: /^retry$/i })).toBeInTheDocument()
    expect(screen.queryByText('No Active Learning Paths Yet')).not.toBeInTheDocument()
    expect(api.get).toHaveBeenCalledWith('/api/learning-paths/applicant/7')
  })

  it('surfaces a failed /api/student/applicant lookup from the same loader as an alert', async () => {
    // No stored applicant id, so the loader must resolve one first.
    api.get.mockRejectedValue(new Error('applicant lookup failed'))

    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/could not load your learning paths/i)
    expect(alert).toHaveTextContent(/unable to load your learning paths/i)
    expect(screen.queryByText('No Active Learning Paths Yet')).not.toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(api.get).toHaveBeenCalledWith('/api/student/applicant')
    // The paths endpoint is never reached after the applicant read fails.
    expect(api.get).not.toHaveBeenCalledWith(expect.stringContaining('/api/learning-paths/'))
  })

  it('re-issues both reads on Retry and recovers from a transient applicant failure', async () => {
    const user = userEvent.setup()
    let applicantCalls = 0
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applicant') {
        applicantCalls += 1
        return applicantCalls === 1
          ? Promise.reject(new Error('temporary failure'))
          : Promise.resolve({ data: { id: 7 } })
      }
      if (url === '/api/learning-paths/applicant/7') {
        return Promise.resolve({ data: [path] })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderPage()
    await screen.findByRole('alert')

    await user.click(screen.getByRole('button', { name: /^retry$/i }))

    expect(await screen.findByText('Learning Path #11')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
    expect(applicantCalls).toBe(2)
    expect(api.get).toHaveBeenCalledWith('/api/learning-paths/applicant/7')
  })

  it('renders the empty state for a successful empty response', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [] })

    renderPage()

    expect(await screen.findByText('No Active Learning Paths Yet')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /start interview practice/i })
    ).toBeInTheDocument()
  })

  it('navigates to /dashboard/learning-path/<id> when a path card is clicked', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [path] })
    const user = userEvent.setup()

    renderPage()

    await user.click(await screen.findByText('Learning Path #11'))

    expect(await screen.findByText('LEARNING_PATH_DETAIL')).toBeInTheDocument()
    // NOTE: the card is a clickable <div> wired to navigate(), not an <a href>,
    // so the destination is asserted by outcome rather than by an href.
  })
})
