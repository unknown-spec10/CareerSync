import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import MyApplicationsPage from './MyApplicationsPage'
import { expectSequentialHeadings } from '../../../test/headingOrder'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

import api from '../../../shared/api/api'
import { clearQueryCache, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'

vi.mock('../../../shared/hooks/useCachedQuery', async () => {
  const actual = await vi.importActual('../../../shared/hooks/useCachedQuery')
  return {
    ...actual,
    invalidate: vi.fn((...args) => actual.invalidate(...args)),
  }
})

function InterviewCoachProbe() {
  const location = useLocation()
  return (
    <div>
      INTERVIEW_COACH
      <span data-testid="interview-location">{`${location.pathname}${location.search}`}</span>
    </div>
  )
}

const renderApplications = (initialEntries = ['/apps']) =>
  render(
    <MemoryRouter initialEntries={initialEntries}>
      <Routes>
        <Route path="/apps" element={<MyApplicationsPage />} />
        <Route path="/dashboard/interview" element={<InterviewCoachProbe />} />
        <Route path="/job/:jobId" element={<div>JOB_DETAILS</div>} />
      </Routes>
    </MemoryRouter>
  )

describe('MyApplicationsPage — board layout contract', () => {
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

  it('gives the kanban the full width with the supporting cards below it', async () => {
    renderApplications()

    await screen.findByText('Upcoming Interviews')
    const support = screen.getByText('Upcoming Interviews').closest('aside')
    expect(support).not.toBeNull()

    // The aside is no longer a sticky 30% rail; it sits below the board as a
    // two-up grid, so the five lanes get the full content width.
    expect(support.className).toMatch(/md:grid-cols-2/)
    expect(support.className).not.toMatch(/lg:sticky|lg:top-6|lg:w-\[30%\]/)

    const board = screen.getByText('Applied').closest('.w-full')
    expect(board.className).not.toMatch(/lg:w-\[70%\]/)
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

  it('writes an offer decision to the applications status endpoint after confirming and refetches', async () => {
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
    expect(api.patch).not.toHaveBeenCalled()

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Accept offer?')
    expect(dialog).toHaveTextContent('Backend Dev')
    expect(dialog).toHaveTextContent('Acme')
    expect(dialog).toHaveTextContent(/cannot be undone/i)

    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept offer' }))

    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/api/student/applications/7/status', 'accepted')
    )
    // The page owns the write and invalidates the shared applications entry
    // afterwards; exactly one re-read follows (mount read + invalidated read),
    // and every other consumer of the key re-renders from the same entry.
    await waitFor(() => expect(api.get.mock.calls.filter(([url]) => url === '/api/student/applications/jobs')).toHaveLength(2))
  })

  it('rejects non-http(s) external URLs inline before posting', async () => {
    renderApplications()
    fireEvent.click(await screen.findByRole('button', { name: /add external job/i }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Job Title'), { target: { value: 'Backend Engineer' } })
    fireEvent.change(within(dialog).getByLabelText('Company'), { target: { value: 'Stripe' } })
    const urlInput = within(dialog).getByLabelText('External Job URL')
    fireEvent.change(urlInput, { target: { value: 'javascript:alert(1)' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Application' }))

    expect(api.post).not.toHaveBeenCalled()
    expect(urlInput).toHaveAttribute('aria-invalid', 'true')
    expect(urlInput).toHaveAttribute('aria-describedby', 'ext-url-error')
    expect(urlInput).toHaveFocus()
    expect(within(dialog).getByText(/Enter a full http\(s\) URL/i)).toBeInTheDocument()

    fireEvent.change(urlInput, { target: { value: 'https://stripe.com/jobs' } })
    expect(urlInput).toHaveAttribute('aria-invalid', 'false')
    api.post.mockResolvedValueOnce({ data: { application_id: 1 } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Application' }))
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/api/student/applications/external',
      expect.objectContaining({ external_url: 'https://stripe.com/jobs' })
    ))
  })

  it('lets a student edit the cover letter on an internal application from the details modal', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              {
                application_id: 77,
                job_id: 12,
                is_external: false,
                job_title: 'Platform Engineer',
                company: 'Acme',
                status: 'applied',
                cover_letter: 'Original internal cover letter.',
              },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch.mockResolvedValueOnce({ data: { status: 'success' } })
    renderApplications()

    const appliedLane = await screen.findByRole('region', { name: 'Applied' })
    fireEvent.click(within(appliedLane).getByRole('button', { name: /details & notes/i }))
    const dialog = await screen.findByRole('dialog')
    const textarea = within(dialog).getByLabelText(/cover letter \(optional\)/i)
    expect(textarea).toHaveValue('Original internal cover letter.')
    fireEvent.change(textarea, { target: { value: 'Updated internal cover letter.' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }))

    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith(
        '/api/student/applications/77',
        expect.objectContaining({ cover_letter: 'Updated internal cover letter.' })
      )
    )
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
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept offer' }))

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

  it('passes ?job=<job_id> to AI Coach from both the interviewing card and Upcoming Interviews', async () => {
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

    const { unmount } = renderApplications()
    const interviewingLane = await screen.findByRole('region', { name: 'Interviewing' })
    fireEvent.click(within(interviewingLane).getByRole('button', { name: /prepare with ai coach/i }))
    expect(await screen.findByTestId('interview-location')).toHaveTextContent('/dashboard/interview?job=42')
    unmount()

    clearQueryCache()
    renderApplications()
    await screen.findByText('Upcoming Interviews')
    const aside = screen.getByText('Upcoming Interviews').closest('aside')
    fireEvent.click(within(aside).getByRole('button', { name: /prepare with ai coach/i }))
    expect(await screen.findByTestId('interview-location')).toHaveTextContent('/dashboard/interview?job=42')
  })

  it('falls back to /dashboard/interview when job_id is missing on Prepare with AI Coach', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              { id: 1, application_id: 7, job_title: 'Orphan Interview', company: 'Acme', status: 'interview' },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderApplications()
    const interviewingLane = await screen.findByRole('region', { name: 'Interviewing' })
    fireEvent.click(within(interviewingLane).getByRole('button', { name: /prepare with ai coach/i }))
    expect(await screen.findByTestId('interview-location')).toHaveTextContent('/dashboard/interview')
    expect(screen.getByTestId('interview-location').textContent).toBe('/dashboard/interview')
  })

  it('confirms withdrawal via ConfirmDialog, patches withdrawn, moves card to Closed, and updates summary', async () => {
    let withdrawn = false
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              {
                id: 1,
                application_id: 7,
                job_id: 42,
                job_title: 'Backend Dev',
                company: 'Acme',
                status: withdrawn ? 'withdrawn' : 'applied',
                applied_at: '2026-08-05',
              },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch.mockImplementation(() => {
      withdrawn = true
      return Promise.resolve({ data: { success: true } })
    })

    renderApplications()
    const appliedLane = await screen.findByRole('region', { name: 'Applied' })
    fireEvent.click(within(appliedLane).getByRole('button', { name: 'Withdraw' }))

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Backend Dev')
    expect(dialog).toHaveTextContent('Acme')
    expect(dialog).toHaveTextContent(/re-apply while the job remains open/i)
    expect(dialog).not.toHaveTextContent(/cannot be undone/i)

    // Canceling closes without writing.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.patch).not.toHaveBeenCalled()

    // Re-open and confirm withdrawal.
    fireEvent.click(within(appliedLane).getByRole('button', { name: 'Withdraw' }))
    const confirmDialog = await screen.findByRole('dialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Withdraw' }))

    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/api/student/applications/7/status', 'withdrawn')
    )

    const closedLane = screen.getByRole('region', { name: 'Closed' })
    expect(await within(closedLane).findByText('Backend Dev')).toBeInTheDocument()
    expect(within(closedLane).queryByRole('button', { name: 'Withdraw' })).toBeNull()
    expect(screen.getByText('Application to Acme withdrawn')).toBeInTheDocument()

    const withdrawnTile = screen.getByText('Withdrawn', { selector: 'p' }).parentElement
    expect(within(withdrawnTile).getByText('1')).toBeInTheDocument()
  })

  it('locks ConfirmDialog dismissal and disables Withdraw while withdrawal is in flight', async () => {
    let resolvePatch
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              { id: 1, application_id: 7, job_id: 42, job_title: 'Backend Dev', company: 'Acme', status: 'applied' },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch.mockImplementation(
      () => new Promise((resolve) => { resolvePatch = resolve })
    )

    renderApplications()
    const appliedLane = await screen.findByRole('region', { name: 'Applied' })
    const cardWithdrawBtn = within(appliedLane).getByRole('button', { name: 'Withdraw' })
    fireEvent.click(cardWithdrawBtn)

    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Withdraw' }))

    await waitFor(() => {
      expect(cardWithdrawBtn).toBeDisabled()
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()
      expect(within(dialog).getByRole('button', { name: 'Withdraw' })).toBeDisabled()
    })

    // Escape cannot dismiss while loading.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    resolvePatch({ data: { success: true } })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('confirms declining an offer via ConfirmDialog, patches declined, moves card to Closed, and updates activity and summary without incrementing Rejected', async () => {
    let declined = false
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              {
                id: 1,
                application_id: 7,
                job_id: 42,
                job_title: 'Product Engineer',
                company: 'Figma',
                status: declined ? 'declined' : 'offered',
                applied_at: '2026-08-05',
              },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch.mockImplementation(() => {
      declined = true
      return Promise.resolve({ data: { success: true } })
    })

    renderApplications()
    const offeredLane = await screen.findByRole('region', { name: 'Offered' })
    fireEvent.click(within(offeredLane).getByRole('button', { name: 'Decline' }))

    // No PATCH until confirmed.
    expect(api.patch).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Decline offer?')
    expect(dialog).toHaveTextContent('Product Engineer')
    expect(dialog).toHaveTextContent('Figma')
    expect(dialog).toHaveTextContent(/cannot be undone/i)

    // Canceling closes without writing and leaves the offer active.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.patch).not.toHaveBeenCalled()

    // Re-open and confirm decline.
    fireEvent.click(within(offeredLane).getByRole('button', { name: 'Decline' }))
    const confirmDialog = await screen.findByRole('dialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Decline offer' }))

    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/api/student/applications/7/status', 'declined')
    )

    const closedLane = screen.getByRole('region', { name: 'Closed' })
    expect(await within(closedLane).findByText('Product Engineer')).toBeInTheDocument()
    expect(within(closedLane).getByText('Offer declined')).toBeInTheDocument()
    expect(screen.getByText('Offer declined at Figma')).toBeInTheDocument()

    const declinedTile = screen.getByText('Declined', { selector: 'p' }).parentElement
    expect(within(declinedTile).getByText('1')).toBeInTheDocument()
    const rejectedTile = screen.getByText('Rejected', { selector: 'p' }).parentElement
    expect(within(rejectedTile).getByText('0')).toBeInTheDocument()
  })

  it('locks ConfirmDialog dismissal and disables buttons while an offer decision PATCH is in flight', async () => {
    let resolvePatch
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              { id: 1, application_id: 7, job_id: 42, job_title: 'Product Engineer', company: 'Figma', status: 'offered' },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch.mockImplementation(
      () => new Promise((resolve) => { resolvePatch = resolve })
    )

    renderApplications()
    const offeredLane = await screen.findByRole('region', { name: 'Offered' })
    fireEvent.click(within(offeredLane).getByRole('button', { name: 'Accept' }))

    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept offer' }))

    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()
      expect(within(dialog).getByRole('button', { name: 'Accept offer' })).toBeDisabled()
    })

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    resolvePatch({ data: { success: true } })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('appends the submitted resume label to recent activity metadata rows when available', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              {
                id: 1,
                application_id: 21,
                job_id: 42,
                job_title: 'Recommendation Systems Engineer',
                company: 'Meta',
                status: 'shortlisted',
                applied_at: '2026-08-05T12:00:00Z',
                upload_id: 9,
                resume_label: 'ML & Systems Resume',
                resume_filename: 'aarav_ml_resume.pdf',
              },
              {
                id: 2,
                application_id: 22,
                job_id: 43,
                job_title: 'Legacy Role',
                company: 'OldCorp',
                status: 'applied',
                applied_at: '2026-08-04T12:00:00Z',
                upload_id: null,
                resume_label: null,
                resume_filename: null,
              },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderApplications()

    await screen.findByText('Recent Activity')
    const metaLink = screen.getByRole('link', { name: /interview stage with meta/i })
    expect(within(metaLink).getByText(/Resume: ML & Systems Resume/)).toBeInTheDocument()
    expect(within(metaLink).getByTitle('aarav_ml_resume.pdf')).toBeInTheDocument()

    const legacyLink = screen.getByRole('link', { name: /applied to legacy role at oldcorp/i })
    expect(within(legacyLink).queryByText(/Resume:/)).not.toBeInTheDocument()
  })

  it('filters Kanban lanes client-side by search query and source filter without extra API calls', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              { application_id: 1, job_id: 42, is_external: false, job_title: 'Platform Intern', company: 'Acme Corp', status: 'applied' },
              { application_id: 2, job_id: null, is_external: true, job_title: 'Backend Engineer', company: 'Stripe', status: 'applied' },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderApplications()
    const appliedLane = await screen.findByRole('region', { name: 'Applied' })
    expect(within(appliedLane).getByText('Platform Intern')).toBeInTheDocument()
    expect(within(appliedLane).getByText('Backend Engineer')).toBeInTheDocument()

    // Filter to External only
    fireEvent.click(screen.getByRole('button', { name: 'External' }))
    expect(within(appliedLane).queryByText('Platform Intern')).not.toBeInTheDocument()
    expect(within(appliedLane).getByText('Backend Engineer')).toBeInTheDocument()

    // Filter to Internal only
    fireEvent.click(screen.getByRole('button', { name: 'Internal' }))
    expect(within(appliedLane).getByText('Platform Intern')).toBeInTheDocument()
    expect(within(appliedLane).queryByText('Backend Engineer')).not.toBeInTheDocument()

    // Reset to All and search by company
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    fireEvent.change(screen.getByRole('searchbox', { name: /search applications/i }), {
      target: { value: 'stripe' },
    })
    expect(within(appliedLane).queryByText('Platform Intern')).not.toBeInTheDocument()
    expect(within(appliedLane).getByText('Backend Engineer')).toBeInTheDocument()

    // Zero extra network requests for filtering.
    expect(api.get.mock.calls.filter(([url]) => url === '/api/student/applications/jobs')).toHaveLength(1)
  })

  it('adds an external job via modal, invalidates cache, and renders it with External badge', async () => {
    let created = false
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: created
              ? [
                  {
                    application_id: 99,
                    job_id: null,
                    is_external: true,
                    job_title: 'Backend Engineer',
                    company: 'Stripe',
                    status: 'interviewing',
                    interview_date: '2026-12-18T00:00:00',
                    salary_range: '$140k - $160k',
                    external_url: 'https://stripe.com/jobs',
                    student_notes: 'Review API design',
                  },
                ]
              : [],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockImplementation(() => {
      created = true
      return Promise.resolve({ data: { application_id: 99 } })
    })

    renderApplications()
    fireEvent.click(await screen.findByRole('button', { name: /add external job/i }))

    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText('Job Title'), { target: { value: 'Backend Engineer' } })
    fireEvent.change(within(dialog).getByLabelText('Company'), { target: { value: 'Stripe' } })
    fireEvent.change(within(dialog).getByLabelText('Stage'), { target: { value: 'interviewing' } })
    fireEvent.change(within(dialog).getByLabelText('Interview Date'), { target: { value: '2026-12-18' } })
    fireEvent.change(within(dialog).getByLabelText('Salary Range'), { target: { value: '$140k - $160k' } })
    fireEvent.change(within(dialog).getByLabelText('External Job URL'), { target: { value: 'https://stripe.com/jobs' } })
    fireEvent.change(within(dialog).getByLabelText('Student Notes'), { target: { value: 'Review API design' } })

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Application' }))

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/api/student/applications/external', {
        external_title: 'Backend Engineer',
        external_company: 'Stripe',
        status: 'interviewing',
        interview_date: '2026-12-18',
        salary_range: '$140k - $160k',
        external_url: 'https://stripe.com/jobs',
        student_notes: 'Review API design',
        cover_letter: null,
      })
    )

    const interviewingLane = screen.getByRole('region', { name: 'Interviewing' })
    expect(await within(interviewingLane).findByText('Backend Engineer')).toBeInTheDocument()
    expect(within(interviewingLane).getByText('External')).toBeInTheDocument()
  })

  it('edits details & notes via modal and deletes an external application after confirmation', async () => {
    let deleted = false
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: deleted
              ? []
              : [
                  {
                    application_id: 55,
                    job_id: null,
                    is_external: true,
                    job_title: 'Software Engineer',
                    company: 'Linear',
                    status: 'interviewing',
                    interview_date: '2026-12-18T00:00:00',
                    salary_range: '$135k - $155k',
                    external_url: 'https://linear.app/careers',
                    student_notes: 'Initial notes',
                  },
                ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch.mockResolvedValue({ data: { application_id: 55 } })
    api.delete.mockImplementation(() => {
      deleted = true
      return Promise.resolve({ data: { status: 'success', deleted_id: 55 } })
    })

    renderApplications()
    const interviewingLane = await screen.findByRole('region', { name: 'Interviewing' })
    fireEvent.click(within(interviewingLane).getByRole('button', { name: /details & notes/i }))

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Application Details — Linear')
    fireEvent.change(within(dialog).getByLabelText('Student Notes'), {
      target: { value: 'Focus on React state architecture' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }))

    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/api/student/applications/55', {
        status: 'interviewing',
        interview_date: '2026-12-18',
        salary_range: '$135k - $155k',
        student_notes: 'Focus on React state architecture',
        external_title: 'Software Engineer',
        external_company: 'Linear',
        external_url: 'https://linear.app/careers',
        cover_letter: null,
      })
    )

    // Re-open and delete external application
    fireEvent.click(await within(interviewingLane).findByRole('button', { name: /details & notes/i }))
    const editDialog = await screen.findByRole('dialog')
    fireEvent.click(within(editDialog).getByRole('button', { name: 'Delete' }))

    const dialogs = await screen.findAllByRole('dialog')
    const confirmDialog = dialogs[dialogs.length - 1]
    expect(confirmDialog).toHaveTextContent('Delete external application?')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/api/student/applications/55'))
    await waitFor(() =>
      expect(within(interviewingLane).queryByText('Software Engineer')).not.toBeInTheDocument()
    )
  })

  it('sorts Upcoming Interviews by soonest interview_date first and formats dates', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              { application_id: 1, job_id: 10, is_external: false, job_title: 'Unscheduled Role', company: 'NoDateCo', status: 'interviewing', interview_date: null },
              { application_id: 2, job_id: 11, is_external: false, job_title: 'Full-Stack Developer', company: 'CloudScale', status: 'interviewing', interview_date: '2026-12-20T00:00:00' },
              { application_id: 3, job_id: null, is_external: true, job_title: 'Software Engineer', company: 'Linear', status: 'interviewing', interview_date: '2026-12-18T00:00:00' },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderApplications()
    await screen.findByText('Upcoming Interviews')
    const aside = screen.getByText('Upcoming Interviews').closest('aside')
    const items = within(aside).getAllByRole('heading', { level: 3 })
    expect(items.map((el) => el.textContent)).toEqual([
      'Software Engineer',
      'Full-Stack Developer',
      'Unscheduled Role',
    ])
    expect(within(aside).getByText('Linear • Dec 18')).toBeInTheDocument()
    expect(within(aside).getByText('CloudScale • Dec 20')).toBeInTheDocument()
  })

  it('maintains sequential heading levels with no skipped levels across the board and sidebar', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              { application_id: 1, job_id: 10, is_external: false, job_title: 'Backend Engineer', company: 'Acme', status: 'applied' },
              { application_id: 2, job_id: 11, is_external: false, job_title: 'Full-Stack Developer', company: 'CloudScale', status: 'interviewing', interview_date: '2026-12-20T00:00:00' },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const { container } = renderApplications()
    await screen.findByText('Upcoming Interviews')
    const outline = expectSequentialHeadings(container)
    expect(outline.some((h) => h.level === 2 && h.text === 'Recent Activity')).toBe(true)
    expect(outline.some((h) => h.level === 3 && h.text === 'Backend Engineer')).toBe(true)
  })

  it('validates empty and whitespace-only Add External Job fields inline with aria-invalid, aria-describedby, and focus movement', async () => {
    renderApplications()
    fireEvent.click(await screen.findByRole('button', { name: /add external job/i }))

    const dialog = await screen.findByRole('dialog')
    const titleInput = within(dialog).getByLabelText('Job Title')
    const companyInput = within(dialog).getByLabelText('Company')
    expect(titleInput).toHaveAttribute('aria-required', 'true')
    expect(companyInput).toHaveAttribute('aria-required', 'true')

    // Whitespace-only values keep the modal open, mark both invalid, and focus title first.
    fireEvent.change(titleInput, { target: { value: '   ' } })
    fireEvent.change(companyInput, { target: { value: '  ' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Application' }))

    expect(api.post).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(titleInput).toHaveAttribute('aria-invalid', 'true')
    expect(titleInput).toHaveAttribute('aria-describedby', 'ext-job-title-error')
    expect(companyInput).toHaveAttribute('aria-invalid', 'true')
    expect(companyInput).toHaveAttribute('aria-describedby', 'ext-company-error')
    expect(titleInput).toHaveFocus()
    expect(within(dialog).getByText('Please enter a job title.')).toBeInTheDocument()
    expect(within(dialog).getByText('Please enter a company name.')).toBeInTheDocument()

    // Editing Job Title clears its error; resubmitting focuses Company.
    fireEvent.change(titleInput, { target: { value: 'Staff Engineer' } })
    expect(titleInput).toHaveAttribute('aria-invalid', 'false')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Application' }))
    expect(companyInput).toHaveFocus()
  })

  it('renders API failures inside the open modal and confirm dialog for create, save details, and delete external', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              {
                application_id: 55,
                job_id: null,
                is_external: true,
                job_title: 'Software Engineer',
                company: 'Linear',
                status: 'interviewing',
                interview_date: '2026-12-18T00:00:00',
              },
            ],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Could not save external job.' } },
    })
    api.patch.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Could not update application details.' } },
    })
    api.delete.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Could not delete external role.' } },
    })

    renderApplications()

    // 1. Add External Job API failure -> inline role="alert" inside modal.
    fireEvent.click(await screen.findByRole('button', { name: /add external job/i }))
    const addDialog = await screen.findByRole('dialog')
    fireEvent.change(within(addDialog).getByLabelText('Job Title'), { target: { value: 'Backend Dev' } })
    fireEvent.change(within(addDialog).getByLabelText('Company'), { target: { value: 'Stripe' } })
    fireEvent.click(within(addDialog).getByRole('button', { name: 'Add Application' }))

    const addAlert = await within(addDialog).findByRole('alert')
    expect(addAlert).toHaveTextContent('Could not save external job.')
    fireEvent.click(within(addDialog).getByRole('button', { name: 'Cancel' }))

    // 2. Application Details validation + API failure -> inline field errors and modal alert.
    const interviewingLane = await screen.findByRole('region', { name: 'Interviewing' })
    fireEvent.click(within(interviewingLane).getByRole('button', { name: /details & notes/i }))
    const detailDialog = await screen.findByRole('dialog')
    const detailTitle = within(detailDialog).getByLabelText('Job Title')
    fireEvent.change(detailTitle, { target: { value: '   ' } })
    fireEvent.click(within(detailDialog).getByRole('button', { name: 'Save Changes' }))
    expect(detailTitle).toHaveAttribute('aria-invalid', 'true')
    expect(detailTitle).toHaveAttribute('aria-describedby', 'detail-job-title-error')
    expect(detailTitle).toHaveFocus()

    fireEvent.change(detailTitle, { target: { value: 'Senior Software Engineer' } })
    fireEvent.click(within(detailDialog).getByRole('button', { name: 'Save Changes' }))
    const detailAlert = await within(detailDialog).findByRole('alert')
    expect(detailAlert).toHaveTextContent('Could not update application details.')

    // 3. Delete external application failure -> inline role="alert" inside ConfirmDialog.
    fireEvent.click(within(detailDialog).getByRole('button', { name: 'Delete' }))
    const dialogs = await screen.findAllByRole('dialog')
    const confirmDialog = dialogs[dialogs.length - 1]
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Delete' }))

    const deleteAlert = await within(confirmDialog).findByRole('alert')
    expect(deleteAlert).toHaveTextContent('Could not delete external role.')
  })

  it('gates AI cover letter drafting for resume-less students, allows manual external job save, and invalidates profile and credits caches', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: { applicant_id: null, id: null, parse_status: null, skills: [] },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockResolvedValueOnce({
      data: {
        application_id: 91,
        job_id: null,
        is_external: true,
        job_title: 'Software Engineer',
        company: 'Stripe',
        status: 'applied',
        cover_letter: 'Manual cover letter text.',
      },
    })

    renderApplications()

    fireEvent.click(await screen.findByRole('button', { name: /add external job/i }))
    const dialog = await screen.findByRole('dialog')

    // AI draft control is disabled with an inline link to /student/profile.
    const draftBtn = await within(dialog).findByRole('button', { name: /draft with ai/i })
    expect(draftBtn).toBeDisabled()
    const profileLink = within(dialog).getByRole('link', { name: /go to profile/i })
    expect(profileLink).toHaveAttribute('href', '/student/profile')

    // Manual form fields and cover letter textarea remain active and submit cleanly.
    fireEvent.change(within(dialog).getByLabelText('Job Title'), {
      target: { value: 'Software Engineer' },
    })
    fireEvent.change(within(dialog).getByLabelText('Company'), {
      target: { value: 'Stripe' },
    })
    fireEvent.change(within(dialog).getByLabelText(/cover letter \(optional\)/i), {
      target: { value: 'Manual cover letter text.' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Application' }))

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        '/api/student/applications/external',
        expect.objectContaining({
          external_title: 'Software Engineer',
          external_company: 'Stripe',
          cover_letter: 'Manual cover letter text.',
        })
      )
    )

    expect(invalidate).toHaveBeenCalledWith(CACHE_KEYS.applications)
    expect(invalidate).toHaveBeenCalledWith(CACHE_KEYS.studentProfile)
    expect(invalidate).toHaveBeenCalledWith(CACHE_KEYS.studentApplicant)
    expect(invalidate).toHaveBeenCalledWith(CACHE_KEYS.credits)
  })

  it('keeps AI cover letter drafting disabled in details modal when Applicant exists without parsed profile data, and enables it when parsed', async () => {
    const externalApp = {
      application_id: 92,
      job_id: null,
      is_external: true,
      job_title: 'Backend Engineer',
      company: 'Linear',
      status: 'applied',
      cover_letter: '',
    }

    // Case 1: Applicant exists lazily, but parse_status is null -> AI still gated.
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [externalApp] } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: { applicant_id: 'app_lazy_123', id: 10, parse_status: null, skills: [] },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const { unmount } = renderApplications()
    const appliedLane = await screen.findByRole('region', { name: 'Applied' })
    fireEvent.click(within(appliedLane).getByRole('button', { name: /details & notes/i }))
    const detailDialog = await screen.findByRole('dialog')

    expect(within(detailDialog).getByRole('button', { name: /draft with ai/i })).toBeDisabled()
    expect(within(detailDialog).getByRole('link', { name: /go to profile/i })).toHaveAttribute(
      'href',
      '/student/profile'
    )
    unmount()
    clearQueryCache()

    // Case 2: Parsed profile present -> AI draft enabled and no profile guidance strip.
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [externalApp] } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: { applicant_id: 'app_parsed_123', id: 10, parse_status: 'accepted', skills: [] },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderApplications()
    const appliedLane2 = await screen.findByRole('region', { name: 'Applied' })
    fireEvent.click(within(appliedLane2).getByRole('button', { name: /details & notes/i }))
    const detailDialog2 = await screen.findByRole('dialog')

    await waitFor(() =>
      expect(within(detailDialog2).getByRole('button', { name: /draft with ai/i })).toBeEnabled()
    )
    expect(within(detailDialog2).queryByTestId('cover-letter-ai-gate-notice')).not.toBeInTheDocument()
  })
})
