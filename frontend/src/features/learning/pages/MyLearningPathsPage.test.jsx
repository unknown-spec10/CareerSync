import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import MyLearningPathsPage from './MyLearningPathsPage'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'
import { expectSequentialHeadings } from '../../../test/headingOrder'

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
    clearQueryCache()
    sessionStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    clearQueryCache()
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
    expect(api.get).toHaveBeenCalledWith('/api/learning-paths/me')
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
    expect(api.get).toHaveBeenCalledWith('/api/learning-paths/me')
    expect(console.error).toHaveBeenCalled()
  })

  it('logs a handled 404 at warn, not error, while keeping the inline alert', async () => {
    seedApplicant()
    api.get.mockRejectedValue({
      response: { status: 404, data: { detail: 'No applicant profile yet' } },
    })

    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('No applicant profile yet')
    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalled()
  })

  it('shows the missing-profile alert without console.error when /api/learning-paths/me returns 404 on cold load', async () => {
    api.get.mockRejectedValue({
      response: { status: 404, data: { detail: 'Applicant profile not found.' } },
    })

    renderPage()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/applicant profile not found/i)
    expect(api.get).toHaveBeenCalledWith('/api/learning-paths/me')
    expect(console.error).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalled()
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

  it('fetches /api/learning-paths/me on cold load without waiting for /api/student/applicant and syncs applicantId', async () => {
    let resolveApplicant
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applicant') {
        return new Promise((resolve) => {
          resolveApplicant = resolve
        })
      }
      if (url === '/api/learning-paths/me') {
        return Promise.resolve({ data: [path] })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderPage()

    // Learning paths render even while /api/student/applicant is still pending.
    expect(await screen.findByText('Python & SQL Learning Path')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledWith('/api/learning-paths/me')
    expect(api.get).not.toHaveBeenCalledWith(expect.stringContaining('/api/learning-paths/applicant/'))

    await act(async () => {
      resolveApplicant({ data: { id: 7 } })
    })

    await waitFor(() => {
      expect(sessionStorage.getItem('_secure_db_applicant_id')).toBe(enc('7'))
    })
  })

  it('re-issues /api/learning-paths/me on Retry and recovers from a transient failure', async () => {
    const user = userEvent.setup()
    seedApplicant()
    let meCalls = 0
    api.get.mockImplementation((url) => {
      if (url === '/api/learning-paths/me') {
        meCalls += 1
        return meCalls === 1
          ? Promise.reject(new Error('temporary failure'))
          : Promise.resolve({ data: [path] })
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
    expect(meCalls).toBe(2)
    expect(api.get).toHaveBeenCalledWith('/api/learning-paths/me')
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

  it('renders an accessible >= 28x28 Clear search button and returns focus to the search input', async () => {
    seedApplicant()
    api.get.mockResolvedValue({ data: [path] })
    const user = userEvent.setup()

    renderPage()

    expect(await screen.findByText('Python & SQL Learning Path')).toBeInTheDocument()

    const searchInput = screen.getByRole('searchbox', { name: /search learning paths/i })
    expect(searchInput).toHaveClass('pr-10')
    expect(screen.queryByRole('button', { name: /clear search/i })).not.toBeInTheDocument()

    await user.type(searchInput, 'Python')

    const clearButton = screen.getByRole('button', { name: /clear search/i })
    expect(clearButton).toHaveClass('min-h-7', 'min-w-7', 'focus-visible:ring-2')

    await user.click(clearButton)

    expect(searchInput).toHaveValue('')
    expect(searchInput).toHaveFocus()
    expect(screen.queryByRole('button', { name: /clear search/i })).not.toBeInTheDocument()
  })

  it('opens the Create Learning Path drawer from empty state, submits manual goal, and navigates to the new path', async () => {
    seedApplicant()
    api.get.mockImplementation((url) => {
      if (url === '/api/learning-paths/me') return Promise.resolve({ data: [] })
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
      if (url === '/api/learning-paths/me') return Promise.resolve({ data: [] })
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

  it('omits See plans in CreateLearningPathDrawer when blocked by daily cap or Practice Pro shortfall', async () => {
    seedApplicant()
    api.get.mockImplementation((url) => {
      if (url === '/api/learning-paths/applicant/7') return Promise.resolve({ data: [] })
      if (url === '/api/credits/balance') {
        return Promise.resolve({
          data: {
            current_credits: 5,
            is_premium: true,
            costs: { learning_path: 10 },
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockRejectedValueOnce({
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
    expect(alert).toHaveTextContent(/practice pro is active/i)
    expect(within(alert).queryByRole('link', { name: /see plans/i })).not.toBeInTheDocument()
  })

  it('maintains sequential heading levels across active paths, trash, and empty state', async () => {
    seedApplicant()
    api.get.mockResolvedValueOnce({
      data: [
        path,
        {
          ...path,
          id: 99,
          title: 'Deleted Systems Path',
          is_deleted: true,
          deleted_at: '2026-12-10T00:00:00Z',
        },
      ],
    })

    const { container, unmount } = renderPage()
    await screen.findByText(/Trash & Recovery/i)
    const populatedOutline = expectSequentialHeadings(container)
    expect(populatedOutline.some((h) => h.level === 2 && h.text.includes('Trash & Recovery'))).toBe(true)
    expect(populatedOutline.some((h) => h.level === 3 && h.text === 'Deleted Systems Path')).toBe(true)
    unmount()

    api.get.mockResolvedValueOnce({ data: [] })
    const emptyRender = renderPage()
    await screen.findByRole('heading', { level: 2, name: /no active learning paths yet/i })
    expectSequentialHeadings(emptyRender.container)
  })

  it('patches complete, delete, and restore in place with zero list refetches and keeps the page mounted', async () => {
    seedApplicant()
    const secondPath = {
      ...path,
      id: 15,
      title: 'Distributed Systems Roadmap',
      status: 'in_progress',
      progress_percentage: 50,
    }
    api.get.mockResolvedValue({ data: [path, secondPath] })
    const deletedAt = new Date().toISOString()
    api.post.mockImplementation((url) => {
      if (url === '/api/learning-paths/11/complete') {
        return Promise.resolve({
          data: {
            ...path,
            title: 'Python & SQL Learning Path',
            status: 'completed',
            progress_percentage: 100,
            is_deleted: false,
            deleted_at: null,
          },
        })
      }
      if (url === '/api/learning-paths/11/delete') {
        return Promise.resolve({
          data: {
            ...path,
            title: 'Python & SQL Learning Path',
            status: 'completed',
            progress_percentage: 100,
            is_deleted: true,
            deleted_at: deletedAt,
          },
        })
      }
      if (url === '/api/learning-paths/11/restore') {
        return Promise.resolve({
          data: {
            ...path,
            title: 'Python & SQL Learning Path',
            status: 'completed',
            progress_percentage: 100,
            is_deleted: false,
            deleted_at: null,
          },
        })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })
    const user = userEvent.setup()

    const { container } = renderPage()
    expect(await screen.findByText('Python & SQL Learning Path')).toBeInTheDocument()
    const headingBefore = screen.getByRole('heading', { level: 1, name: /my learning paths/i })
    expect(api.get).toHaveBeenCalledTimes(1)

    // 1. Complete path #11 in place
    const completeButtons = screen.getAllByRole('button', { name: /mark learning path as completed/i })
    await user.click(completeButtons[0])

    expect(await screen.findByText('100% Complete')).toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(screen.getByRole('heading', { level: 1, name: /my learning paths/i })).toBe(headingBefore)
    expect(api.get).toHaveBeenCalledTimes(1)

    // 2. Soft-delete path #11 in place -> moves to Trash without refetching
    const deleteButtons = screen.getAllByRole('button', { name: /delete learning path/i })
    await user.click(deleteButtons[0])
    const dialog = await screen.findByRole('dialog', { name: /delete this learning path/i })
    await user.click(within(dialog).getByRole('button', { name: /^delete$/i }))

    const trashHeading = await screen.findByText(/Trash & Recovery/i)
    expect(within(trashHeading.closest('div')).getByText('Python & SQL Learning Path')).toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(screen.getByRole('heading', { level: 1, name: /my learning paths/i })).toBe(headingBefore)
    expect(api.get).toHaveBeenCalledTimes(1)

    // 3. Restore path #11 in place -> moves back to active list without refetching
    await user.click(screen.getByRole('button', { name: /restore pathway/i }))

    await waitFor(() => {
      expect(screen.queryByText(/Trash & Recovery/i)).not.toBeInTheDocument()
    })
    expect(screen.getByText('Python & SQL Learning Path')).toBeInTheDocument()
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(screen.getByRole('heading', { level: 1, name: /my learning paths/i })).toBe(headingBefore)
    expect(api.get).toHaveBeenCalledTimes(1)
  })

  it('falls back to a silent background refetch without showing the full-screen spinner when mutation payload is missing', async () => {
    seedApplicant()
    let resolveFallback
    let getCount = 0
    api.get.mockImplementation((url) => {
      if (url === '/api/learning-paths/me') {
        getCount += 1
        if (getCount === 1) return Promise.resolve({ data: [path] })
        return new Promise((resolve) => {
          resolveFallback = resolve
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockResolvedValue({ data: {} })
    const user = userEvent.setup()

    const { container } = renderPage()
    expect(await screen.findByText('Python & SQL Learning Path')).toBeInTheDocument()
    const headingBefore = screen.getByRole('heading', { level: 1, name: /my learning paths/i })

    await user.click(screen.getByRole('button', { name: /mark learning path as completed/i }))

    await waitFor(() => {
      expect(getCount).toBe(2)
    })
    // While the fallback refetch is in flight, the page stays mounted with no full-screen spinner.
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(screen.getByRole('heading', { level: 1, name: /my learning paths/i })).toBe(headingBefore)

    await act(async () => {
      resolveFallback({ data: [{ ...path, status: 'completed', progress_percentage: 100 }] })
    })
    expect(await screen.findByText('100% Complete')).toBeInTheDocument()
  })
})
