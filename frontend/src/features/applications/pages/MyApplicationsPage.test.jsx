import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import MyApplicationsPage from './MyApplicationsPage'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), patch: vi.fn() },
}))

import api from '../../../shared/api/api'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'

const renderApplications = (initialEntries = ['/apps']) =>
  render(
    <MemoryRouter initialEntries={initialEntries}>
      <Routes>
        <Route path="/apps" element={<MyApplicationsPage />} />
        <Route path="/dashboard/interview" element={<div>INTERVIEW_COACH</div>} />
        <Route path="/job/:jobId" element={<div>JOB_DETAILS</div>} />
      </Routes>
    </MemoryRouter>
  )

describe('MyApplicationsPage — sticky rail contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // The page shares one applications entry with the shell and the job board;
    // a warm entry from an earlier test would suppress this test's read.
    clearQueryCache()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
  })

  afterEach(() => {
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('keeps the right sidebar rail sticky on desktop only', async () => {
    renderApplications()

    await screen.findByText('Upcoming Interviews')
    // The rail is the <aside> beside the kanban pane (no layout engine
    // needed — asserts the Tailwind sticky contract, not computed position).
    const rail = screen.getByText('Upcoming Interviews').closest('aside')
    expect(rail).not.toBeNull()
    expect(rail.className).toMatch(/lg:sticky/)
    expect(rail.className).toMatch(/lg:top-6/)
    expect(rail.className).toMatch(/(^|\s)self-start(\s|$)/)
    // Must NOT be unconditionally sticky: below the lg breakpoint the
    // layout stacks, so only the `lg:` variant may exist.
    expect(rail.className).not.toMatch(/(^|\s)sticky(\s|$)/)
  })

  it('routes Prepare with AI Coach to the live interview coach page', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              { id: 1, application_id: 7, job_id: 42, job_title: 'Backend Dev', company: 'Acme', status: 'interview' },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    renderApplications()

    const buttons = await screen.findAllByText('Prepare with AI Coach')
    expect(buttons.length).toBeGreaterThanOrEqual(1)
    fireEvent.click(buttons[0])

    // Real navigation — the stub toast-only handler is gone.
    await screen.findByText('INTERVIEW_COACH')
  })

  it('links recent-activity rows to job details only when a job id exists', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              { id: 1, application_id: 7, job_id: 42, job_title: 'Backend Dev', company: 'Acme', status: 'applied' },
              { id: 2, application_id: 8, job_title: 'Orphan Role', company: 'NoCo', status: 'applied' },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    renderApplications()

    await screen.findByText('Recent Activity')
    // Row with a job id links out; the chevron affordance is not rendered
    // for rows that go nowhere.
    const jobLink = screen.getByRole('link', { name: /applied to backend dev at acme/i })
    expect(jobLink).toHaveAttribute('href', '/job/42')
    expect(screen.getByText(/applied to orphan role at noco/i).closest('a')).toBeNull()
  })

  it('writes an offer decision to the applications status endpoint and refetches', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              { id: 1, application_id: 7, job_id: 42, job_title: 'Backend Dev', company: 'Acme', status: 'offered' },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch.mockResolvedValue({ data: { success: true } })
    renderApplications()

    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))

    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/api/student/applications/7/status', 'accepted')
    )
    // The page owns the write and invalidates the shared applications entry
    // afterwards; exactly one re-read follows (mount read + invalidated read),
    // and every other consumer of the key re-renders from the same entry.
    await waitFor(() => expect(api.get.mock.calls.filter(([url]) => url === '/api/student/applications/jobs')).toHaveLength(2))
  })

  it('keeps the last successful board when the background re-read fails (C15)', async () => {
    const REFRESH_FAILURE = 'Applications could not be refreshed.'
    let reads = 0
    api.get.mockImplementation((url) => {
      if (url !== '/api/student/applications/jobs') {
        return Promise.reject(new Error(`unexpected GET ${url}`))
      }
      reads += 1
      if (reads === 1) {
        return Promise.resolve({
          data: {
            applications: [
              { id: 1, application_id: 7, job_id: 42, job_title: 'Backend Dev', company: 'Acme', status: 'offered' },
            ],
          },
        })
      }
      // The PATCH landed; the re-read that follows it does not.
      return Promise.reject({ response: { status: 503, data: { detail: REFRESH_FAILURE } } })
    })
    api.patch.mockResolvedValue({ data: { success: true } })
    renderApplications()

    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }))

    // The write's own confirmation is a success toast; the refresh failure gets
    // one inline channel and is never duplicated as a toast.
    expect(await screen.findByText(/application status updated successfully/i)).toBeInTheDocument()
    const alerts = await screen.findAllByRole('alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toHaveTextContent(REFRESH_FAILURE)
    expect(screen.getAllByText(REFRESH_FAILURE)).toHaveLength(1)

    // The cached list is still render-worthy: the board and its job stay on
    // screen, with the refresh banner above them and a retry that refetches.
    expect(screen.getByText('Backend Dev')).toBeInTheDocument()
    expect(screen.getByText('Offer Received!')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument()
  })

  it('renders only the error card when nothing has loaded yet', async () => {
    const LOAD_FAILURE = 'Applications service unavailable.'
    api.get.mockImplementation((url) => {
      if (url !== '/api/student/applications/jobs') {
        return Promise.reject(new Error(`unexpected GET ${url}`))
      }
      return Promise.reject({ response: { status: 503, data: { detail: LOAD_FAILURE } } })
    })
    renderApplications()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(LOAD_FAILURE)
    expect(screen.getAllByText(LOAD_FAILURE)).toHaveLength(1)
    // No board, activity or summary: an unloaded account must not render as an
    // empty one. The error card is the only body content until a read succeeds.
    expect(screen.queryByText('Upcoming Interviews')).not.toBeInTheDocument()
    expect(screen.queryByText('Recent Activity')).not.toBeInTheDocument()
    expect(screen.queryByText('Application Summary')).not.toBeInTheDocument()
  })
})
