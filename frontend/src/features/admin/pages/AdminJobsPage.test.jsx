import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import AdminJobsPage from './AdminJobsPage'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

import api from '../../../shared/api/api'

const pendingJob = {
  id: 11,
  title: 'React Developer',
  status: 'pending',
  employer_id: 2,
  company_name: 'Acme Corp',
  location_city: 'Kolkata',
  created_at: '2026-10-01T10:00:00Z',
  expires_at: '2026-12-01T10:00:00Z',
}

const approvedJob = {
  ...pendingJob,
  id: 12,
  title: 'Backend Engineer',
  status: 'approved',
}

const rejectedJob = {
  ...pendingJob,
  id: 13,
  title: 'Spam Listing',
  status: 'rejected',
}

const pendingJobDetail = {
  job: {
    ...pendingJob,
    description:
      'Build distributed React interfaces.\n\nCollaborate with backend engineers.',
    location_state: 'West Bengal',
    work_type: 'hybrid',
    min_experience_years: 3,
    min_cgpa: 7.5,
    required_skills: [{ name: 'React', level: 'advanced' }, 'TypeScript'],
    optional_skills: [{ name: 'GraphQL' }],
    rejection_reason: null,
    reviewed_at: null,
    reviewed_by_email: null,
  },
  employer: {
    id: 2,
    company_name: 'Acme Corp',
    website: 'https://acmecorp.com',
    is_verified: true,
    location_city: 'Kolkata',
    location_state: 'West Bengal',
  },
}

const rejectedJobDetail = {
  job: {
    ...rejectedJob,
    description: 'Incomplete role description.',
    location_state: 'West Bengal',
    work_type: 'remote',
    min_experience_years: 0,
    min_cgpa: null,
    required_skills: [],
    optional_skills: [],
    rejection_reason: 'Incomplete description',
    reviewed_at: '2026-10-02T14:30:00Z',
    reviewed_by_email: 'admin@example.com',
  },
  employer: {
    id: 2,
    company_name: 'Acme Corp',
    website: null,
    is_verified: false,
    location_city: 'Kolkata',
    location_state: 'West Bengal',
  },
}

const renderPage = () =>
  render(
    <MemoryRouter>
      <AdminJobsPage />
    </MemoryRouter>,
  )

describe('AdminJobsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('defaults to the pending moderation queue with status, skip, and limit params', async () => {
    api.get.mockResolvedValue({ data: { jobs: [pendingJob], total: 1 } })

    renderPage()

    expect(await screen.findByText('React Developer')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledWith('/api/admin/jobs', {
      params: { status: 'pending', skip: 0, limit: 20 },
    })
    expect(screen.getByRole('button', { name: 'pending' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })

  it('approves through ConfirmDialog, removes the row optimistically, and refreshes the queue', async () => {
    let queue = [pendingJob]
    api.get.mockImplementation(() =>
      Promise.resolve({ data: { jobs: queue, total: queue.length } }),
    )
    api.post.mockImplementation(() => {
      queue = []
      return Promise.resolve({ data: { id: 11, status: 'approved' } })
    })

    renderPage()
    await screen.findByText('React Developer')

    await userEvent.click(
      screen.getByRole('button', { name: /approve react developer/i }),
    )
    const dialog = await screen.findByRole('dialog', {
      name: /approve this job/i,
    })
    await userEvent.click(
      within(dialog).getByRole('button', { name: /approve job/i }),
    )

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/admin/jobs/11/approve')
    })
    expect(
      await screen.findByText('Moderation queue is clear'),
    ).toBeInTheDocument()
    expect(
      await screen.findByText(/react developer.*approved/i),
    ).toBeInTheDocument()
    // Refetch after the optimistic update.
    expect(api.get.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('rejects through ConfirmDialog and posts to the reject endpoint', async () => {
    api.get.mockResolvedValue({ data: { jobs: [pendingJob], total: 1 } })
    api.post.mockResolvedValue({ data: { id: 11, status: 'rejected' } })

    renderPage()
    await screen.findByText('React Developer')

    await userEvent.click(
      screen.getByRole('button', { name: /reject react developer/i }),
    )
    const dialog = await screen.findByRole('dialog', {
      name: /reject this job/i,
    })
    await userEvent.click(
      within(dialog).getByRole('button', { name: /reject job/i }),
    )

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/admin/jobs/11/reject')
    })
    expect(
      await screen.findByText(/react developer.*rejected/i),
    ).toBeInTheDocument()
  })

  it('restores the optimistically removed row and toasts when a transition is invalid', async () => {
    api.get.mockResolvedValue({ data: { jobs: [pendingJob], total: 1 } })
    api.post.mockRejectedValue({
      response: {
        status: 400,
        data: { detail: 'Job is not pending (current status: approved)' },
      },
    })

    renderPage()
    await screen.findByText('React Developer')
    await userEvent.click(
      screen.getByRole('button', { name: /approve react developer/i }),
    )
    const dialog = await screen.findByRole('dialog', {
      name: /approve this job/i,
    })
    await userEvent.click(
      within(dialog).getByRole('button', { name: /approve job/i }),
    )

    expect(
      await screen.findByText('Job is not pending (current status: approved)'),
    ).toBeInTheDocument()
    expect(screen.getByText('React Developer')).toBeInTheDocument()
  })

  it('filters by status and hides moderation actions outside pending', async () => {
    api.get.mockImplementation((url, config) =>
      Promise.resolve({
        data:
          config?.params?.status === 'approved'
            ? { jobs: [approvedJob], total: 1 }
            : { jobs: [pendingJob], total: 1 },
      }),
    )

    renderPage()
    await screen.findByText('React Developer')

    await userEvent.click(screen.getByRole('button', { name: 'approved' }))

    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith('/api/admin/jobs', {
        params: { status: 'approved', skip: 0, limit: 20 },
      })
    })
    expect(await screen.findByText('Backend Engineer')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /approve backend engineer/i }),
    ).not.toBeInTheDocument()
    expect(screen.getByText('Decision recorded')).toBeInTheDocument()
  })

  it('opens the slide-over review drawer and displays full job and employer details', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/jobs/11') {
        return Promise.resolve({ data: pendingJobDetail })
      }
      return Promise.resolve({ data: { jobs: [pendingJob], total: 1 } })
    })

    renderPage()
    await screen.findByText('React Developer')

    await userEvent.click(
      screen.getByRole('button', { name: /review react developer/i }),
    )

    const drawer = await screen.findByRole('dialog', {
      name: /react developer/i,
    })
    expect(api.get).toHaveBeenCalledWith('/api/admin/jobs/11')
    expect(
      await within(drawer).findByText('Build distributed React interfaces.'),
    ).toBeInTheDocument()
    expect(
      within(drawer).getByText('Collaborate with backend engineers.'),
    ).toBeInTheDocument()
    expect(within(drawer).getByText('Hybrid')).toBeInTheDocument()
    expect(within(drawer).getByText('3+ years')).toBeInTheDocument()
    expect(within(drawer).getByText('7.5')).toBeInTheDocument()
    expect(within(drawer).getByText('React (advanced)')).toBeInTheDocument()
    expect(within(drawer).getByText('TypeScript')).toBeInTheDocument()
    expect(within(drawer).getByText('GraphQL')).toBeInTheDocument()
    expect(within(drawer).getByText('Verified employer')).toBeInTheDocument()
    expect(within(drawer).getByText('acmecorp.com')).toBeInTheDocument()
  })

  it('recovers from a detail fetch error inside the drawer via Retry', async () => {
    let detailAttempts = 0
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/jobs/11') {
        detailAttempts += 1
        if (detailAttempts === 1) {
          return Promise.reject({
            response: { data: { detail: 'Database timeout' } },
          })
        }
        return Promise.resolve({ data: pendingJobDetail })
      }
      return Promise.resolve({ data: { jobs: [pendingJob], total: 1 } })
    })

    renderPage()
    await screen.findByText('React Developer')

    // Click the role title button to open the drawer
    await userEvent.click(
      screen.getByRole('button', { name: 'React Developer' }),
    )
    const drawer = await screen.findByRole('dialog', {
      name: /react developer/i,
    })
    expect(
      await within(drawer).findByText('Database timeout'),
    ).toBeInTheDocument()

    await userEvent.click(
      within(drawer).getByRole('button', { name: /retry/i }),
    )
    expect(
      await within(drawer).findByText('Build distributed React interfaces.'),
    ).toBeInTheDocument()
  })

  it('approves a pending job from the drawer, closes it, and removes the row', async () => {
    let queue = [pendingJob]
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/jobs/11') {
        return Promise.resolve({ data: pendingJobDetail })
      }
      return Promise.resolve({ data: { jobs: queue, total: queue.length } })
    })
    api.post.mockImplementation(() => {
      queue = []
      return Promise.resolve({ data: { id: 11, status: 'approved' } })
    })

    renderPage()
    await screen.findByText('React Developer')

    await userEvent.click(
      screen.getByRole('button', { name: /review react developer/i }),
    )
    const drawer = await screen.findByRole('dialog', {
      name: /react developer/i,
    })
    await within(drawer).findByText('Build distributed React interfaces.')

    await userEvent.click(
      within(drawer).getByRole('button', { name: /approve job/i }),
    )

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/admin/jobs/11/approve')
    })
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /react developer/i }),
      ).not.toBeInTheDocument()
    })
    expect(
      await screen.findByText('Moderation queue is clear'),
    ).toBeInTheDocument()
    expect(
      await screen.findByText(/react developer.*approved/i),
    ).toBeInTheDocument()
  })

  it('rejects a pending job from the drawer with a preset chip reason', async () => {
    let queue = [pendingJob]
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/jobs/11') {
        return Promise.resolve({ data: pendingJobDetail })
      }
      return Promise.resolve({ data: { jobs: queue, total: queue.length } })
    })
    api.post.mockImplementation(() => {
      queue = []
      return Promise.resolve({ data: { id: 11, status: 'rejected' } })
    })

    renderPage()
    await screen.findByText('React Developer')

    await userEvent.click(
      screen.getByRole('button', { name: /review react developer/i }),
    )
    const drawer = await screen.findByRole('dialog', {
      name: /react developer/i,
    })
    await within(drawer).findByText('Build distributed React interfaces.')

    await userEvent.click(
      within(drawer).getByRole('button', { name: 'Incomplete description' }),
    )
    await userEvent.click(
      within(drawer).getByRole('button', { name: /reject job/i }),
    )

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/admin/jobs/11/reject', {
        reason: 'Incomplete description',
      })
    })
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: /react developer/i }),
      ).not.toBeInTheDocument()
    })
    expect(
      await screen.findByText(/react developer.*rejected/i),
    ).toBeInTheDocument()
  })

  it('rejects with a custom trimmed reason from the row-level dialog', async () => {
    api.get.mockResolvedValue({ data: { jobs: [pendingJob], total: 1 } })
    api.post.mockResolvedValue({ data: { id: 11, status: 'rejected' } })

    renderPage()
    await screen.findByText('React Developer')

    await userEvent.click(
      screen.getByRole('button', { name: /reject react developer/i }),
    )
    const dialog = await screen.findByRole('dialog', {
      name: /reject this job/i,
    })
    const input = within(dialog).getByLabelText(/rejection reason/i)
    await userEvent.type(input, '  Missing salary and role details  ')
    await userEvent.click(
      within(dialog).getByRole('button', { name: /reject job/i }),
    )

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/admin/jobs/11/reject', {
        reason: 'Missing salary and role details',
      })
    })
  })

  it('rolls back optimistic removal and displays error on HTTP 409 from the drawer', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/admin/jobs/11') {
        return Promise.resolve({ data: pendingJobDetail })
      }
      return Promise.resolve({ data: { jobs: [pendingJob], total: 1 } })
    })
    api.post.mockRejectedValue({
      response: {
        status: 409,
        data: { detail: 'Job is not pending (current status: approved)' },
      },
    })

    renderPage()
    await screen.findByText('React Developer')

    await userEvent.click(
      screen.getByRole('button', { name: /review react developer/i }),
    )
    const drawer = await screen.findByRole('dialog', {
      name: /react developer/i,
    })
    await within(drawer).findByText('Build distributed React interfaces.')

    await userEvent.click(
      within(drawer).getByRole('button', { name: /approve job/i }),
    )

    expect(
      await within(drawer).findByText(
        'Job is not pending (current status: approved)',
      ),
    ).toBeInTheDocument()
    // Row is restored in the table behind the drawer
    expect(
      screen.getByRole('button', { name: 'React Developer' }),
    ).toBeInTheDocument()
  })

  it('displays recorded rejection reason in read-only mode under the Rejected filter', async () => {
    api.get.mockImplementation((url, config) => {
      if (url === '/api/admin/jobs/13') {
        return Promise.resolve({ data: rejectedJobDetail })
      }
      if (config?.params?.status === 'rejected') {
        return Promise.resolve({ data: { jobs: [rejectedJob], total: 1 } })
      }
      return Promise.resolve({ data: { jobs: [pendingJob], total: 1 } })
    })

    renderPage()
    await screen.findByText('React Developer')

    await userEvent.click(screen.getByRole('button', { name: 'rejected' }))
    await screen.findByText('Spam Listing')

    await userEvent.click(
      screen.getByRole('button', { name: /review spam listing/i }),
    )
    const drawer = await screen.findByRole('dialog', { name: /spam listing/i })

    expect(
      await within(drawer).findByText('Incomplete description'),
    ).toBeInTheDocument()
    expect(within(drawer).getByText(/admin@example\.com/i)).toBeInTheDocument()
    expect(within(drawer).getByText('Unverified employer')).toBeInTheDocument()
    expect(
      within(drawer).queryByRole('button', { name: /approve job/i }),
    ).not.toBeInTheDocument()
    expect(
      within(drawer).queryByRole('button', { name: /reject job/i }),
    ).not.toBeInTheDocument()
  })
})
