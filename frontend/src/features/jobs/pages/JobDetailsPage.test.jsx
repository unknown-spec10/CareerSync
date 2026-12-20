import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useNavigate, useSearchParams, useLocation } from 'react-router-dom'
import JobDetailsPage from './JobDetailsPage'
import { expectSequentialHeadings } from '../../../test/headingOrder'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

import api from '../../../shared/api/api'
import { clearQueryCache, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'

const jobPayload = {
  job: {
    id: 5,
    title: 'Backend Developer',
    location_city: 'Kolkata',
    work_type: 'remote',
    required_skills: [],
    description: 'Build APIs.',
  },
  employer: null,
  metadata: {},
}

// A job that lists a required skill, so the matched-skill badge exists and its
// values can be asserted.
const skillsJobPayload = {
  ...jobPayload,
  job: { ...jobPayload.job, required_skills: [{ name: 'React' }] },
}

const enc = (v) => btoa(JSON.stringify(v))

function seedStudentSession() {
  sessionStorage.setItem('_secure_user', enc({ id: 5, email: 's@x.com', role: 'student' }))
  sessionStorage.setItem('_secure_token', enc('tok'))
  sessionStorage.setItem('_secure_db_applicant_id', enc(7))
  sessionStorage.setItem('_secure_login_time', enc(Date.now()))
}

const applicationsEmpty = () => Promise.resolve({ data: { applications: [] } })

const deferred = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const renderDetails = () =>
  render(
    <MemoryRouter initialEntries={['/job/5']}>
      <Routes>
        <Route path="/job/:jobId" element={<JobDetailsPage />} />
      </Routes>
    </MemoryRouter>
  )

function JobNav({ to, label }) {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate(to)}>
      {label}
    </button>
  )
}

const renderNavigable = () =>
  render(
    <MemoryRouter initialEntries={['/job/1']}>
      <JobNav to="/job/2" label="go to job 2" />
      <Routes>
        <Route path="/job/:jobId" element={<JobDetailsPage />} />
      </Routes>
    </MemoryRouter>
  )

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  sessionStorage.clear()
  clearQueryCache()
})

afterEach(() => {
  clearQueryCache()
  sessionStorage.clear()
  vi.restoreAllMocks()
})

describe('JobDetailsPage — sticky rail contract', () => {
  beforeEach(() => {
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') {
        return Promise.resolve({ data: jobPayload })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
  })

  it('keeps the left info rail sticky on desktop only', async () => {
    renderDetails()

    await screen.findByText('Backend Developer')
    // The rail is the lg:col-span-1 grid item; locate it via a
    // class-substring selector (no layout engine needed — asserts the
    // Tailwind sticky contract, not computed position).
    const rail = screen.getByText('Requirements').closest('[class*="lg:col-span-1"]')
    expect(rail).not.toBeNull()
    expect(rail.className).toMatch(/lg:sticky/)
    expect(rail.className).toMatch(/lg:top-6/)
    expect(rail.className).toMatch(/(^|\s)self-start(\s|$)/)
    // Must NOT be unconditionally sticky: below the lg breakpoint the
    // layout collapses to one column, so only the `lg:` variant may exist.
    expect(rail.className).not.toMatch(/(^|\s)sticky(\s|$)/)
  })
})

describe('JobDetailsPage — the job read does not wait on the skills profile', () => {
  it('renders the job when the skills profile read fails, and never reports it as a job failure', async () => {
    seedStudentSession()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: skillsJobPayload })
      if (url === '/api/student/applications/jobs') return applicationsEmpty()
      if (url === '/api/student/profile') {
        return Promise.reject({
          response: { status: 500, data: { detail: 'Profile service is down' } },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    // The job loaded: its title is on screen and the job-level failure card is not.
    expect(await screen.findByText('Backend Developer')).toBeInTheDocument()
    expect(screen.queryByText('This job could not be loaded')).not.toBeInTheDocument()

    // The enrichment failure is reported, in its own channel, with a Retry.
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Profile service is down')
    expect(alert).toHaveTextContent(/skill match unavailable/i)
    expect(screen.getByRole('button', { name: /retry skills/i })).toBeInTheDocument()

    // No skill judgement is inferred from a read that failed.
    expect(screen.queryByText(/Matched/)).not.toBeInTheDocument()
  })

  it('paints the job before a slow skills profile read settles', async () => {
    seedStudentSession()
    const profile = deferred()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: skillsJobPayload })
      if (url === '/api/student/applications/jobs') return applicationsEmpty()
      if (url === '/api/student/profile') return profile.promise
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    // The profile request is still unsettled here; the job must already be visible.
    expect(await screen.findByText('Backend Developer')).toBeInTheDocument()
    expect(screen.queryByText(/Matched/)).not.toBeInTheDocument()

    await act(async () => {
      profile.resolve({ data: { skills: [{ name: 'React' }] } })
    })
    expect(await screen.findByText('1 / 1 Matched')).toBeInTheDocument()
  })

  it('keeps the current job when a response for the previous job arrives late', async () => {
    const jobOne = deferred()
    const jobTwoPayload = {
      ...jobPayload,
      job: { ...jobPayload.job, id: 2, title: 'Data Analyst' },
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/job/1') return jobOne.promise
      if (url === '/api/job/2') return Promise.resolve({ data: jobTwoPayload })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderNavigable()

    await userEvent.click(screen.getByRole('button', { name: 'go to job 2' }))
    expect(await screen.findByText('Data Analyst')).toBeInTheDocument()

    // Job 1's response lands after job 2 rendered: it must not replace it.
    await act(async () => {
      jobOne.resolve({ data: jobPayload })
    })

    await waitFor(() => expect(screen.getByText('Data Analyst')).toBeInTheDocument())
    expect(screen.queryByText('Backend Developer')).not.toBeInTheDocument()
  })

  it('reuses the shared profile read across job navigation and discards stale responses after invalidate', async () => {
    seedStudentSession()
    const profiles = [deferred(), deferred()]
    let profileCalls = 0
    api.get.mockImplementation((url) => {
      if (url === '/api/job/1') return Promise.resolve({ data: skillsJobPayload })
      if (url === '/api/job/2') {
        return Promise.resolve({
          data: {
            ...skillsJobPayload,
            job: { ...skillsJobPayload.job, id: 2, title: 'Data Analyst' },
          },
        })
      }
      if (url === '/api/student/applications/jobs') return applicationsEmpty()
      if (url === '/api/student/profile') {
        const pending = profiles[profileCalls] ?? deferred()
        profileCalls += 1
        return pending.promise
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderNavigable()

    await screen.findByText('Backend Developer')
    await userEvent.click(screen.getByRole('button', { name: 'go to job 2' }))
    expect(await screen.findByText('Data Analyst')).toBeInTheDocument()
    // Navigating to job 2 reuses the single in-flight shared profile read.
    expect(profileCalls).toBe(1)

    // Invalidating the shared profile starts a fresher read; the stale first
    // read resolving late must not overwrite the newer skills.
    act(() => {
      invalidate(CACHE_KEYS.studentProfile)
    })
    await waitFor(() => expect(profileCalls).toBe(2))

    await act(async () => {
      profiles[1].resolve({ data: { skills: [{ name: 'React' }] } })
    })
    expect(await screen.findByText('1 / 1 Matched')).toBeInTheDocument()

    await act(async () => {
      profiles[0].resolve({ data: { skills: [{ name: 'Vue' }] } })
    })
    expect(screen.getByText('1 / 1 Matched')).toBeInTheDocument()
    expect(screen.queryByText('0 / 1 Matched')).not.toBeInTheDocument()
  })
})

describe('JobDetailsPage — a missing job is not a load failure', () => {
  it('renders the not-found screen for a 404, with no Retry', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') {
        return Promise.reject({
          response: { status: 404, data: { detail: 'Job not found or no longer visible' } },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    // A 404 is the server's answer, not a transient failure: retrying it can
    // only answer 404 again, so the screen offers no Retry.
    expect(await screen.findByText('Job not found')).toBeInTheDocument()
    expect(screen.getByText(/no longer available/i)).toBeInTheDocument()
    expect(screen.queryByText('This job could not be loaded')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^retry$/i })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /browse open jobs/i })).toBeInTheDocument()
    // The not-found screen is the server's answer, not an incident; the page
    // must not add an error-level log on top of it.
    expect(console.error).not.toHaveBeenCalled()
  })

  it('ignores an aborted read for a job the user left without logging an error', async () => {
    const jobOne = deferred()
    const jobTwoPayload = {
      ...jobPayload,
      job: { ...jobPayload.job, id: 2, title: 'Data Analyst' },
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/job/1') return jobOne.promise
      if (url === '/api/job/2') return Promise.resolve({ data: jobTwoPayload })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderNavigable()
    await userEvent.click(screen.getByRole('button', { name: 'go to job 2' }))
    expect(await screen.findByText('Data Analyst')).toBeInTheDocument()

    await act(async () => {
      jobOne.reject(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' }))
    })

    expect(screen.getByText('Data Analyst')).toBeInTheDocument()
    expect(screen.queryByText('Backend Developer')).not.toBeInTheDocument()
    expect(console.error).not.toHaveBeenCalled()
  })

  it('keeps the retryable failure card for a 5xx', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') {
        return Promise.reject({
          response: { status: 500, data: { detail: 'Job service is down' } },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    expect(await screen.findByText('This job could not be loaded')).toBeInTheDocument()
    expect(screen.getByText('Job service is down')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^retry$/i })).toBeInTheDocument()
    expect(screen.queryByText('Job not found')).not.toBeInTheDocument()
  })
})

describe('JobDetailsPage — apply is guarded against double submission', () => {
  it('opens the review modal without posting, and sends one POST for two rapid submit clicks in the same tick', async () => {
    seedStudentSession()
    const apply = deferred()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      if (url === '/api/student/applications/jobs') return applicationsEmpty()
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: {
            applicant_id: 'app_5',
            resume_filename: 'Aarav_Resume.pdf',
            personal_info: { name: 'Aarav', email: 's@x.com' },
            skills: [{ name: 'Python' }],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockReturnValue(apply.promise)

    renderDetails()
    const button = await screen.findByRole('button', { name: /apply for this position/i })
    await userEvent.click(button)

    // Opening the review modal must NOT send POST /apply yet.
    expect(api.post).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Aarav_Resume.pdf')
    const submitBtn = dialog.querySelector('button.app-btn-primary')

    // The ref guard has to fire before React re-renders the button disabled:
    // dispatch both clicks in one act so the second one reaches the handler
    // while the first POST is still pending.
    await act(async () => {
      fireEvent.click(submitBtn)
      fireEvent.click(submitBtn)
    })

    expect(
      api.post.mock.calls.filter(([url]) => url === '/api/jobs/5/apply')
    ).toHaveLength(1)

    await act(async () => {
      apply.resolve({ data: {} })
    })
  })
})

describe('JobDetailsPage — apply review modal, cover letter, and withdrawn re-apply', () => {
  beforeEach(() => {
    seedStudentSession()
  })

  it('submits the optional cover letter in POST /api/jobs/:id/apply', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      if (url === '/api/student/applications/jobs') return applicationsEmpty()
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: {
            applicant_id: 'app_5',
            resume_filename: 'Aarav_Resume.pdf',
            skills: [{ name: 'Python' }],
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockResolvedValueOnce({ data: { id: 1, status: 'applied', cover_letter: 'Great fit!' } })

    renderDetails()
    await userEvent.click(await screen.findByRole('button', { name: /apply for this position/i }))

    const textarea = await screen.findByLabelText(/cover letter \(optional\)/i)
    await userEvent.type(textarea, 'Great fit!')
    await userEvent.click(screen.getByRole('button', { name: /submit application/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/jobs/5/apply', {
        job_id: 5,
        cover_letter: 'Great fit!',
      })
    })
  })

  it('re-enables Apply for this Position when the existing application was withdrawn', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: { applications: [{ id: 1, job_id: 5, status: 'withdrawn' }] },
        })
      }
      if (url === '/api/student/profile') return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()
    await screen.findByText('Backend Developer')
    expect(await screen.findByRole('button', { name: /apply for this position/i })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /applied for this position/i })).not.toBeInTheDocument()
  })
})

describe('JobDetailsPage — apply failure paths', () => {
  beforeEach(() => {
    seedStudentSession()
  })

  it('re-reads applications and marks the job applied when the backend answers 409', async () => {
    // 409 means the application exists (e.g. a duplicate or a lost race); the
    // page must follow the shared list instead of leaving an Apply button whose
    // only possible outcome is another 409.
    let applicationsReads = 0
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      if (url === '/api/student/applications/jobs') {
        applicationsReads += 1
        return Promise.resolve({
          data: {
            applications:
              applicationsReads === 1 ? [] : [{ id: 1, job_id: 5, status: 'applied' }],
          },
        })
      }
      if (url === '/api/student/profile') return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockRejectedValueOnce({
      response: { status: 409, data: { detail: 'You have already applied to this job' } },
    })

    renderDetails()

    await screen.findByText('Backend Developer')
    await userEvent.click(await screen.findByRole('button', { name: /apply for this position/i }))
    await userEvent.click(await screen.findByRole('button', { name: /submit application/i }))

    expect(await screen.findByText('You have already applied to this job')).toBeInTheDocument()
    expect(
      await screen.findByRole('button', { name: /applied for this position/i })
    ).toBeDisabled()
    expect(applicationsReads).toBeGreaterThanOrEqual(2)
    expect(api.post.mock.calls.filter(([url]) => url === '/api/jobs/5/apply')).toHaveLength(1)
  })

  it('keeps the job applied when a successful apply is followed by a failed re-read', async () => {
    let applicationsReads = 0
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      if (url === '/api/student/applications/jobs') {
        applicationsReads += 1
        if (applicationsReads === 1) return Promise.resolve({ data: { applications: [] } })
        return Promise.reject({
          response: { status: 500, data: { detail: 'Applications service is down' } },
        })
      }
      if (url === '/api/student/profile') return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    await screen.findByText('Backend Developer')
    await userEvent.click(await screen.findByRole('button', { name: /apply for this position/i }))
    await userEvent.click(await screen.findByRole('button', { name: /submit application/i }))

    expect(
      await screen.findByRole('button', { name: /applied for this position/i })
    ).toBeDisabled()
    expect(
      screen.queryByRole('button', { name: /apply for this position/i })
    ).not.toBeInTheDocument()
    expect(applicationsReads).toBeGreaterThanOrEqual(2)
  })

  it('keeps ApplyReviewModal open with cover letter intact and shows inline alert on non-409 failure', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      if (url === '/api/student/applications/jobs') return applicationsEmpty()
      if (url === '/api/student/profile') return Promise.resolve({ data: { applicant_id: 'app_1', resume_filename: 'resume.pdf', skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Application service unavailable' } },
    })

    renderDetails()

    await screen.findByText('Backend Developer')
    await userEvent.click(await screen.findByRole('button', { name: /apply for this position/i }))

    const dialog = await screen.findByRole('dialog')
    const coverLetter = within(dialog).getByLabelText(/cover letter \(optional\)/i)
    await userEvent.type(coverLetter, 'Keep my drafted cover letter')
    await userEvent.click(within(dialog).getByRole('button', { name: /submit application/i }))

    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Application service unavailable')
    expect(coverLetter).toHaveValue('Keep my drafted cover letter')
    expect(screen.getAllByText('Application service unavailable')).toHaveLength(1)

    // Closing and reopening clears the stale submit error.
    await userEvent.click(within(dialog).getByRole('button', { name: /^cancel$/i }))
    await userEvent.click(screen.getByRole('button', { name: /apply for this position/i }))
    const reopenedDialog = await screen.findByRole('dialog')
    expect(within(reopenedDialog).queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('JobDetailsPage — practice-interview bridge', () => {
  function ShowJobParam() {
    const [params] = useSearchParams()
    return <div data-testid="job-param">{params.get('job') ?? 'none'}</div>
  }

  it('links a student into the live lobby with this job as the suggestion source', async () => {
    seedStudentSession()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      if (url.startsWith('/api/student/applications/jobs')) return applicationsEmpty()
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    render(
      <MemoryRouter initialEntries={['/job/5']}>
        <Routes>
          <Route path="/job/:jobId" element={<JobDetailsPage />} />
          <Route path="/dashboard/interview" element={<ShowJobParam />} />
        </Routes>
      </MemoryRouter>
    )

    await userEvent.click(
      await screen.findByRole('button', { name: /practice interview for this role/i })
    )

    // The bridge carries the job id so the lobby's problem hint is role-aware.
    expect(await screen.findByTestId('job-param')).toHaveTextContent('5')
  })

  it('hides the bridge from signed-out visitors', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    await screen.findByText('Backend Developer')
    expect(
      screen.queryByRole('button', { name: /practice interview for this role/i })
    ).not.toBeInTheDocument()
  })

  it('lets a student save and dismiss a job from /job/:jobId with persisted initial state', async () => {
    seedStudentSession()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') {
        return Promise.resolve({
          data: {
            ...jobPayload,
            recommendation_state: { is_saved: false, is_dismissed: false, status: null },
          },
        })
      }
      if (url.startsWith('/api/student/applications/jobs')) return applicationsEmpty()
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch
      .mockResolvedValueOnce({
        data: { job_id: 5, is_saved: true, status: 'recommended', is_dismissed: false, saved_count: 1 },
      })
      .mockResolvedValueOnce({
        data: { job_id: 5, is_saved: false, status: 'dismissed', is_dismissed: true, saved_count: 0 },
      })

    renderDetails()

    const saveBtn = await screen.findByRole('button', { name: /save job/i })
    await userEvent.click(saveBtn)
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/recommendations/7/jobs/5/save',
        { is_saved: true }
      )
    })
    expect(await screen.findByRole('button', { name: /^saved$/i })).toHaveAttribute('aria-pressed', 'true')

    await userEvent.click(screen.getByRole('button', { name: /not interested/i }))
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/recommendations/7/jobs/5/dismiss',
        { dismissed: true }
      )
    })
    expect(await screen.findByRole('button', { name: /restore recommendation/i })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /^undo$/i, hidden: true })).toBeInTheDocument()
  })

  it('shows Build Learning Path for Missing Skills when required skills are missing and navigates on click', async () => {
    seedStudentSession()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: skillsJobPayload })
      if (url.startsWith('/api/student/applications/jobs')) return applicationsEmpty()
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: { skills: ['Python'] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockResolvedValueOnce({ data: { path_id: 42, already_exists: false } })

    render(
      <MemoryRouter initialEntries={['/job/5']}>
        <Routes>
          <Route path="/job/:jobId" element={<JobDetailsPage />} />
          <Route path="/dashboard/learning-path/:pathId" element={<div>LEARNING_PATH_42</div>} />
        </Routes>
      </MemoryRouter>
    )

    const buildBtn = await screen.findByRole('button', {
      name: /build learning path for missing skills/i,
    })
    await userEvent.click(buildBtn)

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/learning-paths/generate', { job_id: 5 })
    })
    expect(await screen.findByText('LEARNING_PATH_42')).toBeInTheDocument()
  })

  it('hides Build Learning Path for Missing Skills when the student already matches all required skills', async () => {
    seedStudentSession()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: skillsJobPayload })
      if (url.startsWith('/api/student/applications/jobs')) return applicationsEmpty()
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: { skills: ['React'] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    await screen.findByText('1 / 1 Matched')
    expect(
      screen.queryByRole('button', { name: /build learning path for missing skills/i })
    ).not.toBeInTheDocument()
  })

  it('surfaces a 402 upgrade recovery link when building a job learning path fails for insufficient credits', async () => {
    seedStudentSession()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: skillsJobPayload })
      if (url.startsWith('/api/student/applications/jobs')) return applicationsEmpty()
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockRejectedValueOnce({
      response: { status: 402, data: { detail: 'Insufficient credits' } },
    })

    renderDetails()

    const buildBtn = await screen.findByRole('button', {
      name: /build learning path for missing skills/i,
    })
    await userEvent.click(buildBtn)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/insufficient credits/i)
    expect(screen.getByRole('link', { name: /see plans/i })).toHaveAttribute('href', '/dashboard/upgrade')
  })

  it('omits See plans when job learning path generation is blocked by the daily cap', async () => {
    seedStudentSession()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: skillsJobPayload })
      if (url.startsWith('/api/student/applications/jobs')) return applicationsEmpty()
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockRejectedValueOnce({
      response: {
        status: 402,
        data: {
          detail: {
            message: 'Daily usage limit reached (20/20 credits used today). Remaining today: 0',
            reason: 'daily_limit_reached',
            is_premium: false,
            can_upgrade_to_resolve: false,
            daily_reset_at: '2026-12-21T00:00:00Z',
            credits_used_today: 20,
            max_daily_credits: 20,
            remaining_today: 0,
          },
        },
      },
    })

    renderDetails()

    const buildBtn = await screen.findByRole('button', {
      name: /build learning path for missing skills/i,
    })
    await userEvent.click(buildBtn)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/daily usage limit reached/i)
    expect(screen.queryByRole('link', { name: /see plans/i })).not.toBeInTheDocument()
  })

  it('places Apply, Save Job, and Not Interested inside the sticky left rail while keeping career-prep links in the right column', async () => {
    seedStudentSession()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: skillsJobPayload })
      if (url.startsWith('/api/student/applications/jobs')) return applicationsEmpty()
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    const applyBtn = await screen.findByRole('button', { name: /apply for this position/i })
    const saveBtn = screen.getByRole('button', { name: /save job/i })
    const dismissBtn = screen.getByRole('button', { name: /not interested/i })
    const interviewBtn = screen.getByRole('button', { name: /practice interview for this role/i })
    const learningPathBtn = await screen.findByRole('button', { name: /build learning path for missing skills/i })

    const leftRail = screen.getByText('Requirements').closest('[class*="lg:col-span-1"]')
    const rightColumn = screen.getByText('Job Description').closest('[class*="lg:col-span-2"]')

    expect(leftRail).not.toBeNull()
    expect(rightColumn).not.toBeNull()

    // Core application & triage actions live in the sticky left rail
    expect(leftRail.contains(applyBtn)).toBe(true)
    expect(leftRail.contains(saveBtn)).toBe(true)
    expect(leftRail.contains(dismissBtn)).toBe(true)

    // Secondary career-prep actions remain below the main description in the right column
    expect(rightColumn.contains(interviewBtn)).toBe(true)
    expect(rightColumn.contains(learningPathBtn)).toBe(true)
    expect(leftRail.contains(interviewBtn)).toBe(false)
    expect(leftRail.contains(learningPathBtn)).toBe(false)
  })

  it('maintains sequential heading levels when rendering markdown headings inside JobDescription', async () => {
    const markdownPayload = {
      ...jobPayload,
      job: {
        ...jobPayload.job,
        description: '# Overview\n\n## Team Context\n\n### Responsibilities\n- Maintain APIs',
      },
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: markdownPayload })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const { container } = renderDetails()
    await screen.findByRole('heading', { level: 1, name: 'Backend Developer' })

    const outline = expectSequentialHeadings(container)
    expect(outline.some((h) => h.level === 2 && h.text === 'Job Description')).toBe(true)
    expect(outline.some((h) => h.level === 3 && h.text === 'Overview')).toBe(true)
    expect(outline.some((h) => h.level === 3 && h.text === 'Team Context')).toBe(true)
    expect(outline.some((h) => h.level === 4 && h.text === 'Responsibilities')).toBe(true)
  })

  it('maintains sequential heading levels and renders tables for external jobs via SanitizedJobHtml', async () => {
    const externalPayload = {
      ...jobPayload,
      job: {
        ...jobPayload.job,
        source_type: 'external',
        apply_url: 'https://jobs.lever.co/acme/role-5',
        description_html:
          '<h1>Role Overview</h1><h2>Team Structure</h2><h3>Interview Loop</h3><h4>Preparation Tips</h4>'
          + '<table><caption>Interview Rounds</caption><thead><tr><th scope="col">Round</th><th scope="col">Duration</th></tr></thead>'
          + '<tbody><tr><th scope="row">Architecture</th><td>60 mins</td></tr></tbody></table>',
      },
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: externalPayload })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const { container } = renderDetails()
    await screen.findByRole('heading', { level: 1, name: 'Backend Developer' })

    const outline = expectSequentialHeadings(container)
    expect(outline.some((h) => h.level === 2 && h.text === 'Job Description')).toBe(true)
    expect(outline.some((h) => h.level === 3 && h.text === 'Role Overview')).toBe(true)
    expect(outline.some((h) => h.level === 4 && h.text === 'Team Structure')).toBe(true)
    expect(outline.some((h) => h.level === 5 && h.text === 'Interview Loop')).toBe(true)
    expect(outline.some((h) => h.level === 6 && h.text === 'Preparation Tips')).toBe(true)

    const table = container.querySelector('table')
    expect(table).not.toBeNull()
    expect(table.querySelector('caption')?.textContent).toBe('Interview Rounds')
    expect(table.querySelector('th[scope="col"]')?.textContent).toBe('Round')
    expect(table.querySelector('th[scope="row"]')?.textContent).toBe('Architecture')
    expect(table.querySelector('td')?.textContent).toBe('60 mins')
  })

  it('defers GET /api/student/resumes until ApplyReviewModal opens on JobDetailsPage', async () => {
    seedStudentSession()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: skillsJobPayload })
      if (url === '/api/student/applications/jobs') return applicationsEmpty()
      if (url === '/api/student/profile') return Promise.resolve({ data: { skills: [{ name: 'React' }] } })
      if (url === '/api/student/resumes') {
        return Promise.resolve({
          data: {
            resumes: [{ id: 42, label: 'Primary CV', is_primary: true }],
            max_resumes: 10,
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const countResumeGets = () =>
      api.get.mock.calls.filter(([url]) => url === '/api/student/resumes').length

    renderDetails()
    const applyBtn = await screen.findByRole('button', { name: /apply for this position/i })
    expect(countResumeGets()).toBe(0)

    await userEvent.click(applyBtn)
    await waitFor(() => expect(countResumeGets()).toBe(1))
  })

  it('replaces Apply for this Position with a read-only notice for signed-in employers', async () => {
    sessionStorage.setItem('_secure_user', enc({ id: 9, email: 'hr@example.com', role: 'employer' }))
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    expect(await screen.findByText('Student accounts only')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /apply for this position/i })).not.toBeInTheDocument()
  })

  it('replaces Apply for this Position with a read-only notice for signed-in admins', async () => {
    sessionStorage.setItem('_secure_user', enc({ id: 10, email: 'admin@example.com', role: 'admin' }))
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    expect(await screen.findByText('Student accounts only')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /apply for this position/i })).not.toBeInTheDocument()
  })

  it('reversibly saves and unsaves an external job via recommendation bookmarks without patching /application', async () => {
    seedStudentSession()
    const externalJobPayload = {
      ...jobPayload,
      job: {
        ...jobPayload.job,
        source_type: 'external',
        apply_url: 'https://stripe.com/jobs/5',
        experience_tier: 'intern',
      },
      application: { id: 91, job_id: 5, status: 'in_progress' },
      recommendation_state: { is_saved: false, is_dismissed: false, status: null },
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: externalJobPayload })
      if (url.startsWith('/api/student/applications/jobs')) {
        return Promise.resolve({ data: { applications: [{ id: 91, job_id: 5, status: 'in_progress' }] } })
      }
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch
      .mockResolvedValueOnce({
        data: { job_id: 5, is_saved: true, status: 'recommended', is_dismissed: false, saved_count: 1 },
      })
      .mockResolvedValueOnce({
        data: { job_id: 5, is_saved: false, status: 'recommended', is_dismissed: false, saved_count: 0 },
      })

    renderDetails()

    // Even with an in_progress tracker row, Save Job derives from recommendation_state.is_saved
    const saveBtn = await screen.findByRole('button', { name: /^save job$/i })
    expect(saveBtn).toHaveAttribute('aria-pressed', 'false')

    await userEvent.click(saveBtn)
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/recommendations/7/jobs/5/save',
        { is_saved: true }
      )
    })
    expect(api.patch).not.toHaveBeenCalledWith('/api/jobs/5/application', expect.anything())

    const savedBtn = await screen.findByRole('button', { name: /^saved$/i })
    expect(savedBtn).toHaveAttribute('aria-pressed', 'true')

    // Clicking Saved reversibly unsaves the external job
    await userEvent.click(savedBtn)
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/recommendations/7/jobs/5/save',
        { is_saved: false }
      )
    })
    expect(api.patch).not.toHaveBeenCalledWith('/api/jobs/5/application', expect.anything())
    expect(await screen.findByRole('button', { name: /^save job$/i })).toHaveAttribute('aria-pressed', 'false')
  })

  it('asks a student without an uploaded resume to upload one first when saving an external job', async () => {
    sessionStorage.setItem('_secure_user', enc({ id: 5, email: 's@x.com', role: 'student' }))
    sessionStorage.setItem('_secure_token', enc('tok'))
    sessionStorage.setItem('_secure_login_time', enc(Date.now()))
    // No db_applicant_id and /api/student/applicant returns 404 (no resume uploaded yet)
    const externalJobPayload = {
      ...jobPayload,
      job: {
        ...jobPayload.job,
        source_type: 'external',
        apply_url: 'https://stripe.com/jobs/5',
      },
      recommendation_state: null,
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: externalJobPayload })
      if (url.startsWith('/api/student/applications/jobs')) return applicationsEmpty()
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: { skills: [] } })
      if (url === '/api/student/applicant') return Promise.reject({ response: { status: 404 } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    const saveBtn = await screen.findByRole('button', { name: /^save job$/i })
    await userEvent.click(saveBtn)

    expect(await screen.findByText('Please upload your resume first to save jobs.')).toBeInTheDocument()
    expect(api.patch).not.toHaveBeenCalled()
  })
})

describe('JobDetailsPage — external apply flow', () => {
  const externalJobPayload = {
    job: {
      id: 5,
      title: 'SDE Intern',
      company: 'Acme',
      location_city: 'Bengaluru, India',
      workplace_type: 'remote',
      source_type: 'external',
      experience_tier: 'intern',
      apply_url: 'https://acme.example/jobs/5',
      required_skills: [],
      description: 'Build backend services.',
      is_active: true,
    },
    employer: { company_name: 'Acme' },
    metadata: {},
  }

  it('shows honest info toast with Open link and refreshes applications without flipping bookmark Save state when window.open returns null', async () => {
    seedStudentSession()
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    let applications = []
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: externalJobPayload })
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications } })
      }
      if (url === '/api/student/profile') return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    const clickReq = deferred()
    api.post.mockReturnValue(clickReq.promise)

    renderDetails()

    const applyBtn = await screen.findByRole('button', { name: /apply on company site/i })
    const saveBtn = screen.getByRole('button', { name: /save job/i })
    expect(saveBtn).toHaveAttribute('aria-pressed', 'false')

    const initialAppsCalls = api.get.mock.calls.filter(([url]) => url === '/api/student/applications/jobs').length

    await userEvent.click(applyBtn)

    expect(openSpy).toHaveBeenCalledWith(
      'https://acme.example/jobs/5',
      '_blank',
      'noopener,noreferrer'
    )
    expect(api.post).toHaveBeenCalledWith('/api/jobs/5/click')
    expect(screen.queryByText(/could not open the company site/i)).not.toBeInTheDocument()
    expect(
      await screen.findByText(
        /opened acme application in a new tab\. use open link if no tab appeared\./i
      )
    ).toBeInTheDocument()

    // Cache invalidation must wait until POST /api/jobs/5/click settles.
    expect(
      api.get.mock.calls.filter(([url]) => url === '/api/student/applications/jobs').length
    ).toBe(initialAppsCalls)

    await userEvent.click(screen.getByRole('button', { name: /open link/i, hidden: true }))
    expect(openSpy).toHaveBeenCalledTimes(2)
    expect(openSpy).toHaveBeenLastCalledWith(
      'https://acme.example/jobs/5',
      '_blank',
      'noopener,noreferrer'
    )

    applications = [{ job_id: 5, status: 'in_progress' }]
    await act(async () => {
      clickReq.resolve({ data: { application: { job_id: 5, status: 'in_progress' } } })
    })

    await waitFor(() => {
      expect(
        api.get.mock.calls.filter(([url]) => url === '/api/student/applications/jobs').length
      ).toBeGreaterThan(initialAppsCalls)
    })
    // #283: tracking status no longer controls the Save bookmark; Save stays off.
    const refreshedSaveBtn = screen.getByRole('button', { name: /save job/i })
    expect(refreshedSaveBtn).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('button', { name: /^saved$/i })).not.toBeInTheDocument()
  })

  it('shows an error toast and skips window.open and click tracking when apply_url is invalid', async () => {
    seedStudentSession()
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const badPayload = {
      ...externalJobPayload,
      job: { ...externalJobPayload.job, apply_url: 'javascript:alert(1)' },
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: badPayload })
      if (url === '/api/student/applications/jobs') return applicationsEmpty()
      if (url === '/api/student/profile') return Promise.resolve({ data: { skills: [] } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDetails()

    await userEvent.click(await screen.findByRole('button', { name: /apply on company site/i }))

    expect(openSpy).not.toHaveBeenCalled()
    expect(api.post).not.toHaveBeenCalled()
    expect(
      await screen.findByText(/this listing does not have a valid application url\./i)
    ).toBeInTheDocument()
  })
})

describe('JobDetailsPage — Back to Jobs preserves filter query string', () => {
  function JobsSearchEcho() {
    const loc = useLocation()
    return <div data-testid="jobs-return-url">{`${loc.pathname}${loc.search}`}</div>
  }

  it('restores query params when clicking Back to Jobs from a loaded job', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') return Promise.resolve({ data: jobPayload })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const query = '?view=all&q=backend&max_experience=2&hide_applied=true'
    render(
      <MemoryRouter initialEntries={[`/job/5${query}`]}>
        <Routes>
          <Route path="/job/:jobId" element={<JobDetailsPage />} />
          <Route path="/jobs" element={<JobsSearchEcho />} />
        </Routes>
      </MemoryRouter>
    )

    await screen.findByText('Backend Developer')
    await userEvent.click(screen.getByRole('button', { name: /back to jobs/i }))

    expect(await screen.findByTestId('jobs-return-url')).toHaveTextContent(`/jobs${query}`)
  })

  it('restores query params from the 404 screen Browse open jobs button', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') {
        return Promise.reject({ response: { status: 404, data: { detail: 'Not found' } } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const query = '?view=all&work_type=remote'
    render(
      <MemoryRouter initialEntries={[{ pathname: '/job/5', state: { jobsSearch: query } }]}>
        <Routes>
          <Route path="/job/:jobId" element={<JobDetailsPage />} />
          <Route path="/jobs" element={<JobsSearchEcho />} />
        </Routes>
      </MemoryRouter>
    )

    await screen.findByText('Job not found')
    await userEvent.click(screen.getByRole('button', { name: /browse open jobs/i }))

    expect(await screen.findByTestId('jobs-return-url')).toHaveTextContent(`/jobs${query}`)
  })

  it('restores query params from the 5xx error screen Back to jobs button', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/job/5') {
        return Promise.reject({ response: { status: 500, data: { detail: 'Server error' } } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const query = '?q=python&sort=recent'
    render(
      <MemoryRouter initialEntries={[`/job/5${query}`]}>
        <Routes>
          <Route path="/job/:jobId" element={<JobDetailsPage />} />
          <Route path="/jobs" element={<JobsSearchEcho />} />
        </Routes>
      </MemoryRouter>
    )

    await screen.findByText('This job could not be loaded')
    await userEvent.click(screen.getByRole('button', { name: /back to jobs/i }))

    expect(await screen.findByTestId('jobs-return-url')).toHaveTextContent(`/jobs${query}`)
  })
})
