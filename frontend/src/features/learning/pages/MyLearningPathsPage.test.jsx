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
  // Soft-delete bookkeeping is top-level, not inside `skill_gaps`.
  is_deleted: false,
  deleted_at: null,
  skill_gaps: {},
}

const trashedPath = {
  ...path,
  id: 12,
  title: 'System Design Trash Plan',
  status: 'completed',
  progress_percentage: 100,
  is_deleted: true,
  deleted_at: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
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
    expect(screen.getByText('Python & SQL Learning Path')).toBeInTheDocument()
    expect(screen.getAllByText('Active').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Python')).toBeInTheDocument()
    expect(screen.getByText('+1 more')).toBeInTheDocument()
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
    expect(console.error).toHaveBeenCalled()
  })

  it('logs a handled 404 on the paths read at warn, not error, while keeping the inline alert', async () => {
    seedApplicant()
    api.get.mockRejectedValue({
      response: { status: 404, data: { detail: 'Applicant not found.' } },
    })

    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Applicant not found.')
    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalled()
  })

  it('treats HTTP 404 from /api/student/applicant as a non-error onboarding state', async () => {
    api.get.mockRejectedValue({
      response: { status: 404, data: { detail: 'Applicant profile not found. Please upload your resume.' } },
    })

    renderPage()

    expect(await screen.findByText('Build Your First Learning Path')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(console.error).not.toHaveBeenCalled()
    expect(
      screen.getByText(/upload your resume to also unlock saved-job skill-gap paths/i)
    ).toBeInTheDocument()
    // Header + empty state Create Learning Path buttons remain visible
    expect(screen.getAllByRole('button', { name: /create learning path/i })).toHaveLength(2)
    // Banner + empty state Upload Resume buttons are visible
    expect(screen.getAllByRole('button', { name: /upload resume/i })).toHaveLength(2)
  })

  it('still shows ErrorNotice with a working Retry button on HTTP 500 from /api/student/applicant', async () => {
    const user = userEvent.setup()
    let calls = 0
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applicant') {
        calls += 1
        return calls === 1
          ? Promise.reject({ response: { status: 500, data: { detail: 'Internal server error' } } })
          : Promise.resolve({ data: { id: 7 } })
      }
      if (url === '/api/learning-paths/applicant/7') {
        return Promise.resolve({ data: [path] })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/could not load your learning paths/i)
    expect(alert).toHaveTextContent('Internal server error')

    await user.click(within(alert).getByRole('button', { name: /^retry$/i }))
    expect(await screen.findByText('Python & SQL Learning Path')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not report an aborted paths read as an error', async () => {
    seedApplicant()
    api.get.mockRejectedValue(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' }))

    renderPage()

    await screen.findByRole('alert')
    expect(console.error).not.toHaveBeenCalled()
  })

  it('keeps a rate-limited completion in the toast without logging console.error', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [path] })
    api.post.mockRejectedValue({
      response: { status: 429, data: { detail: 'Please wait before retrying.' } },
    })
    const user = userEvent.setup()

    renderPage()
    await screen.findByText('Python & SQL Learning Path')
    await user.click(screen.getByRole('button', { name: /mark learning path as completed/i }))

    expect(await screen.findByText('Failed to complete path.')).toBeInTheDocument()
    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalled()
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

    expect(await screen.findByText('Python & SQL Learning Path')).toBeInTheDocument()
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

  it('splits active from trash on the top-level fields and counts down from deleted_at', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [path, trashedPath] })

    renderPage()

    const trashHeading = await screen.findByText(/Trash & Recovery/i)
    expect(trashHeading).toBeInTheDocument()

    // The active card is outside the trash section; the trashed one is inside it and
    // its countdown comes from the row's deleted_at (2 days ago -> 28 days left).
    expect(screen.getByText('Python & SQL Learning Path')).toBeInTheDocument()
    const trashSection = trashHeading.closest('div')
    expect(within(trashSection).getByText('System Design Trash Plan')).toBeInTheDocument()
    expect(
      within(trashSection).getByText(/Will be permanently deleted in 28 days/i)
    ).toBeInTheDocument()
  })

  it('says the deletion date is missing instead of rendering NaN days', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [{ ...trashedPath, deleted_at: null }] })

    renderPage()

    expect(await screen.findByText(/no deletion date recorded/i)).toBeInTheDocument()
    expect(screen.queryByText(/NaN days/i)).not.toBeInTheDocument()
  })

  it('navigates to /dashboard/learning-path/<id> when a path card is clicked', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [path] })
    const user = userEvent.setup()

    renderPage()

    await user.click(await screen.findByText('Python & SQL Learning Path'))

    expect(await screen.findByText('LEARNING_PATH_DETAIL')).toBeInTheDocument()
    // NOTE: the card is a clickable <div> wired to navigate(), not an <a href>,
    // so the destination is asserted by outcome rather than by an href.
  })

  it('reports a failed delete inline inside the open confirmation dialog', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [path] })
    api.post.mockRejectedValue({
      response: { status: 500, data: { detail: 'Delete service unavailable' } },
    })
    const user = userEvent.setup()

    renderPage()
    await screen.findByText('Python & SQL Learning Path')
    await user.click(screen.getByRole('button', { name: /delete learning path/i }))

    const dialog = await screen.findByRole('dialog', { name: /delete this learning path/i })
    await user.click(within(dialog).getByRole('button', { name: /^delete$/i }))

    // The toast popover is deferred while `dialog[open]` owns the top layer, so
    // the server detail must be visible inside the dialog — and the dialog must
    // stay open so the user can retry or cancel deliberately.
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Delete service unavailable')
    expect(dialog).toBeInTheDocument()
    expect(api.post).toHaveBeenCalledWith('/api/learning-paths/11/delete')
  })

  it('still closes the confirmation dialog after a successful delete', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [path] })
    api.post.mockResolvedValue({ data: {} })
    const user = userEvent.setup()

    renderPage()
    await screen.findByText('Python & SQL Learning Path')
    await user.click(screen.getByRole('button', { name: /delete learning path/i }))

    const dialog = await screen.findByRole('dialog', { name: /delete this learning path/i })
    await user.click(within(dialog).getByRole('button', { name: /^delete$/i }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('posts a single restore for two rapid clicks and shows the success notice', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [trashedPath] })
    api.post.mockResolvedValue({ data: {} })

    renderPage()
    const restoreButton = await screen.findByRole('button', { name: /restore pathway/i })

    await act(async () => {
      restoreButton.click()
      restoreButton.click()
    })

    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/api/learning-paths/12/restore')
    expect(
      await screen.findByText('Learning path successfully restored!')
    ).toBeInTheDocument()
  })

  it('posts a single delete for three rapid confirms and logs no console.error', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [path] })
    api.post.mockResolvedValue({ data: {} })
    const user = userEvent.setup()

    renderPage()
    await screen.findByText('Python & SQL Learning Path')
    await user.click(screen.getByRole('button', { name: /delete learning path/i }))

    const dialog = await screen.findByRole('dialog', { name: /delete this learning path/i })
    const confirm = within(dialog).getByRole('button', { name: /^delete$/i })
    await act(async () => {
      confirm.click()
      confirm.click()
      confirm.click()
    })

    // The dialog stays mounted while the POST is in flight, so the losing
    // clicks must be swallowed by the in-flight ref — not reach api.post and
    // then log a 409 through the catch block.
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(api.post).toHaveBeenCalledWith('/api/learning-paths/11/delete')
    expect(console.error).not.toHaveBeenCalled()
  })

  it('renders In Progress badges and filters cards by search keyword and status', async () => {
    seedApplicant()
    const inProgressPath = {
      ...path,
      id: 21,
      title: 'System Design & SQL Interview Prep',
      status: 'in_progress',
      progress_percentage: 38,
      priority_skills: ['System Design', 'SQL'],
    }
    const completedPath = {
      ...path,
      id: 22,
      title: 'React Frontend Architecture',
      status: 'completed',
      progress_percentage: 100,
      priority_skills: ['React', 'Accessibility'],
    }
    const untitledFallback = {
      ...path,
      id: 23,
      title: null,
      status: 'active',
      progress_percentage: 0,
      priority_skills: [],
      skill_gaps: {},
    }
    api.get.mockResolvedValue({ data: [inProgressPath, completedPath, untitledFallback] })
    const user = userEvent.setup()

    renderPage()

    expect(await screen.findByText('System Design & SQL Interview Prep')).toBeInTheDocument()
    expect(screen.getByText('React Frontend Architecture')).toBeInTheDocument()
    expect(screen.getByText('Learning Path #23')).toBeInTheDocument()

    // Filter by status: In Progress
    const filterGroup = screen.getByRole('group', { name: /filter by status/i })
    await user.click(within(filterGroup).getByRole('button', { name: 'In Progress' }))

    expect(screen.getByText('System Design & SQL Interview Prep')).toBeInTheDocument()
    expect(screen.queryByText('React Frontend Architecture')).not.toBeInTheDocument()
    expect(screen.queryByText('Learning Path #23')).not.toBeInTheDocument()

    // Search with no match -> shows filtered empty state with Clear filters
    const searchInput = screen.getByRole('searchbox', { name: /search learning paths/i })
    await user.type(searchInput, 'Kubernetes')
    expect(screen.getByText('No matching learning paths')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /clear filters/i }))
    expect(screen.getByText('System Design & SQL Interview Prep')).toBeInTheDocument()
    expect(screen.getByText('React Frontend Architecture')).toBeInTheDocument()
    expect(screen.getByText('Learning Path #23')).toBeInTheDocument()

    // Search by keyword -> matches React card
    await user.type(searchInput, 'react')
    expect(screen.getByText('React Frontend Architecture')).toBeInTheDocument()
    expect(screen.queryByText('System Design & SQL Interview Prep')).not.toBeInTheDocument()
  })

  it('opens the Create Learning Path drawer from empty state, submits manual goal, and navigates to the new path', async () => {
    seedApplicant()
    api.get.mockImplementation((url) => {
      if (url === '/api/learning-paths/applicant/7') return Promise.resolve({ data: [] })
      if (url === '/api/credits/balance') {
        return Promise.resolve({
          data: {
            current_credits: 60,
            limits: { max_daily_credits: 20 },
            usage_today: { credits: 0 },
            costs: { learning_path: 10 },
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockResolvedValueOnce({ data: { path_id: 99, already_exists: false } })
    const user = userEvent.setup()

    renderPage()

    expect(await screen.findByText('No Active Learning Paths Yet')).toBeInTheDocument()
    // Empty state has Create Learning Path as primary and Start Interview Practice as secondary
    expect(screen.getByRole('button', { name: /start interview practice/i })).toBeInTheDocument()
    const createButtons = screen.getAllByRole('button', { name: /create learning path/i })
    expect(createButtons.length).toBeGreaterThanOrEqual(2)

    await user.click(createButtons[0])

    const dialog = await screen.findByRole('dialog', { name: /create learning path/i })
    expect(within(dialog).getByText(/10 credits/i)).toBeInTheDocument()
    expect(await within(dialog).findByText(/60 available/i)).toBeInTheDocument()

    // Select role, level, and add focus skills
    await user.click(within(dialog).getByRole('button', { name: 'Software Engineer' }))
    await user.click(within(dialog).getByRole('button', { name: 'Senior' }))
    const skillInput = within(dialog).getByLabelText(/add a skill/i)
    await user.type(skillInput, 'Dynamic Programming{Enter}')
    await user.type(skillInput, 'SQL{Enter}')

    await user.click(within(dialog).getByRole('button', { name: /generate learning path/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/learning-paths/generate', {
        target_role: 'Software Engineer',
        experience_level: 'senior',
        focus_skills: ['Dynamic Programming', 'SQL'],
        idempotency_key: expect.any(String),
      })
    })
    expect(await screen.findByText('LEARNING_PATH_DETAIL')).toBeInTheDocument()
  })

  it('shows a 402 upgrade recovery link when standalone generation fails due to insufficient credits', async () => {
    seedApplicant()
    api.get.mockImplementation((url) => {
      if (url === '/api/learning-paths/applicant/7') return Promise.resolve({ data: [] })
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 5, costs: { learning_path: 10 } } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockRejectedValueOnce({
      response: { status: 402, data: { detail: 'Insufficient credits for learning path generation.' } },
    })
    const user = userEvent.setup()

    renderPage()
    const createButtons = await screen.findAllByRole('button', { name: /create learning path/i })
    await user.click(createButtons[0])

    const dialog = await screen.findByRole('dialog', { name: /create learning path/i })
    const skillInput = within(dialog).getByLabelText(/add a skill/i)
    await user.type(skillInput, 'SQL{Enter}')
    await user.click(within(dialog).getByRole('button', { name: /generate learning path/i }))

    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent(/insufficient credits/i)
    const upgradeLink = within(alert).getByRole('link', { name: /see plans/i })
    expect(upgradeLink).toHaveAttribute('href', '/dashboard/upgrade')
  })

  it('allows a pre-resume student to generate a manual learning path and stores db_applicant_id', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applicant') {
        return Promise.reject({
          response: { status: 404, data: { detail: 'Applicant profile not found.' } },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockResolvedValueOnce({
      data: { path_id: 105, already_exists: false, applicant_id: 42 },
    })
    const user = userEvent.setup()

    renderPage()

    expect(await screen.findByText('Build Your First Learning Path')).toBeInTheDocument()
    const createButtons = screen.getAllByRole('button', { name: /create learning path/i })
    await user.click(createButtons[0])

    const dialog = await screen.findByRole('dialog', { name: /create learning path/i })
    const skillInput = within(dialog).getByLabelText(/add a skill/i)
    await user.type(skillInput, 'System Design{Enter}')
    await user.click(within(dialog).getByRole('button', { name: /generate learning path/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/learning-paths/generate', {
        target_role: 'Backend Developer',
        experience_level: 'mid-level',
        focus_skills: ['System Design'],
        idempotency_key: expect.any(String),
      })
    })
    expect(sessionStorage.getItem('_secure_db_applicant_id')).toBe(enc('42'))
    expect(await screen.findByText('LEARNING_PATH_DETAIL')).toBeInTheDocument()
  })

  it('shows an inline upload prompt on the Saved Job tab without a resume and opens ResumeUploadModal', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applicant') {
        return Promise.reject({
          response: { status: 404, data: { detail: 'Applicant profile not found.' } },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    const user = userEvent.setup()

    renderPage()

    expect(await screen.findByText('Build Your First Learning Path')).toBeInTheDocument()
    await user.click(screen.getAllByRole('button', { name: /create learning path/i })[0])

    const drawer = await screen.findByRole('dialog', { name: /create learning path/i })
    await user.click(within(drawer).getByRole('tab', { name: /from a saved job/i }))

    expect(within(drawer).getByText(/resume required for saved-job paths/i)).toBeInTheDocument()
    expect(api.get).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/recommendations/'),
      expect.anything()
    )

    await user.click(within(drawer).getByRole('button', { name: /upload resume/i }))
    expect(await screen.findByRole('dialog', { name: /upload resume/i })).toBeInTheDocument()
  })

  it('clears needsResume, stores db_applicant_id, and reloads learning paths after completing ResumeUploadModal', async () => {
    let uploaded = false
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applicant') {
        if (!uploaded) {
          return Promise.reject({
            response: { status: 404, data: { detail: 'Applicant profile not found.' } },
          })
        }
        return Promise.resolve({ data: { id: 77, has_parsed_resume: true } })
      }
      if (url.startsWith('/api/student/profile')) {
        return Promise.resolve({
          data: {
            id: 77,
            applicant_id: 'app_77',
            skills: [{ name: 'Python' }],
            parse_status: 'accepted',
          },
        })
      }
      if (url === '/api/learning-paths/applicant/77') {
        return Promise.resolve({ data: [path] })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        uploaded = true
        return Promise.resolve({ data: { ok: true, applicant_id: 'app_77' } })
      }
      if (url === '/parse/app_77') {
        return Promise.resolve({ data: { ok: true, status: 'parsed' } })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })
    const user = userEvent.setup()

    renderPage()

    expect(await screen.findByText('Build Your First Learning Path')).toBeInTheDocument()
    await user.click(screen.getAllByRole('button', { name: /upload resume/i })[0])

    const uploadDialog = await screen.findByRole('dialog', { name: /upload resume/i })
    const fileInput = within(uploadDialog).getByLabelText(/resume file/i)
    const file = new File(['Python developer resume'], 'resume.pdf', { type: 'application/pdf' })
    await user.upload(fileInput, file)
    await user.click(within(uploadDialog).getByRole('button', { name: /upload & process/i }))

    expect(await screen.findByText('Python & SQL Learning Path')).toBeInTheDocument()
    expect(sessionStorage.getItem('_secure_db_applicant_id')).toBe(enc('77'))
    expect(
      screen.queryByText(/upload your resume to also unlock saved-job skill-gap paths/i)
    ).not.toBeInTheDocument()
  })
})
