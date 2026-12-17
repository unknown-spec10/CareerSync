import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import StudentDashboard from './StudentDashboard'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

import api from '../../../shared/api/api'
import { __resetAuthTokenForTests } from '../../../shared/utils/authToken'
import { clearQueryCache, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'

const enc = (v) => btoa(JSON.stringify(v))

function seedSession() {
  sessionStorage.setItem('_secure_user', enc({ id: 5, email: 's@x.com', role: 'student' }))
  sessionStorage.setItem('_secure_token', enc('tok'))
  sessionStorage.setItem('_secure_db_applicant_id', enc(7))
  sessionStorage.setItem('_secure_login_time', enc(Date.now()))
}

const mkRec = (id) => ({
  id,
  job_id: id,
  job_title: `Dash Job ${id}`,
  company: `Company ${id}`,
  location: 'Remote',
  match_score: 0.9 - id * 0.001,
})

function mockDashboardApi(recommendedCount = 12) {
  const recommended = Array.from({ length: recommendedCount }, (_, i) => mkRec(i + 1))
  const more = [mkRec(101), mkRec(102)]
  api.get.mockImplementation((url) => {
    if (url.startsWith('/api/student/applicant')) {
      return Promise.resolve({
        data: { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar', llm_confidence: 0.85 },
      })
    }
    if (url.startsWith('/api/student/profile')) {
      return Promise.resolve({ data: {} })
    }
    if (url.startsWith('/api/student/applications/jobs')) {
      return Promise.resolve({ data: { applications: [] } })
    }
    if (url.startsWith('/api/recommendations/')) {
      return Promise.resolve({
        data: {
          recommended,
          more_matches: more,
          total: recommended.length + more.length,
          recommended_count: recommended.length,
          more_total: more.length,
          more_offset: 0,
        },
      })
    }
    if (url === '/api/live-interview/history') {
      return Promise.resolve({ data: [] })
    }
    if (url.startsWith('/api/student/resume/scorecard')) {
      return Promise.resolve({
        data: { total: 78, breakdown: { keywords: 88, formatting: 62 }, suggestions: [] },
      })
    }
    return Promise.reject(new Error(`unexpected GET ${url}`))
  })
}

const renderDashboard = () =>
  render(
    <MemoryRouter initialEntries={['/student/dashboard']}>
      <Routes>
        <Route path="/student/dashboard" element={<StudentDashboard />} />
        <Route path="/jobs" element={<div>Jobs page marker</div>} />
      </Routes>
    </MemoryRouter>
  )

describe('StudentDashboard — recommendation display', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetAuthTokenForTests()
    sessionStorage.clear()
    // The dashboard shares the applications entry with the shell and job board.
    clearQueryCache()
    seedSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    mockDashboardApi(12)
  })

  afterEach(() => {
    vi.useRealTimers()
    clearQueryCache()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('shows the top recommended jobs as cards and points to the board for the rest', async () => {
    renderDashboard()

    expect(await screen.findByText('Dash Job 1')).toBeInTheDocument()
    expect(screen.getByText('Dash Job 5')).toBeInTheDocument()
    expect(screen.queryByText('Dash Job 6')).not.toBeInTheDocument()
    // more_matches must not expand inline on the dashboard.
    expect(screen.queryByText('Dash Job 101')).not.toBeInTheDocument()
    expect(screen.queryByText(/show .* more matches/i)).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /^view all$/i })).toHaveAttribute('href', '/jobs')
    const recCall = api.get.mock.calls.find(([url]) => url.startsWith('/api/recommendations/'))
    expect(recCall[0]).toContain('more_limit=0')
  })

  it('accepts TXT resumes in the upload dialog, matching its field label', async () => {
    renderDashboard()
    await screen.findByText(/Welcome back/)

    fireEvent.click(screen.getByRole('button', { name: /upload new resume/i }))
    const input = await screen.findByLabelText(/resume file/i)

    expect(input).toHaveAttribute('type', 'file')
    expect(input.getAttribute('accept').split(',')).toEqual(['.pdf', '.docx', '.txt'])
  })

  it('shows a first-run checklist and only offers actions for the missing steps', async () => {
    renderDashboard()

    expect(await screen.findByText('Get set up')).toBeInTheDocument()
    // The fixture has a parsed resume and recommendations, but no mock yet.
    expect(screen.getByText('Upload your resume').className).toMatch(/line-through/)
    expect(screen.queryByRole('button', { name: /^Upload$/ })).not.toBeInTheDocument()
    expect(screen.getByText('Run your first mock interview').className).not.toMatch(/line-through/)
    expect(screen.getByRole('link', { name: 'Start' })).toHaveAttribute('href', '/dashboard/interview')
  })

  it('links View all to the jobs board', async () => {
    renderDashboard()

    const link = await screen.findByRole('link', { name: /^view all$/i })
    expect(link).toHaveAttribute('href', '/jobs')
  })

  it('links Review Scorecard directly to the profile ATS Resume Grader anchor', async () => {
    renderDashboard()

    const link = await screen.findByRole('link', { name: /review scorecard/i })
    expect(link).toHaveAttribute('href', '/student/profile#resume')
  })

  it('keeps the right rail (interview readiness + recent applications) sticky on desktop only', async () => {
    renderDashboard()

    await screen.findByText('Interview Readiness')
    // The rail is the ancestor grid item wrapping both cards; locate it via
    // a class-substring selector (no layout engine needed — asserts the
    // Tailwind sticky contract, not computed position).
    const rail = screen.getByText('Interview Readiness').closest('[class*="lg:col-span-4"]')
    expect(rail).not.toBeNull()
    expect(rail.className).toMatch(/lg:sticky/)
    expect(rail.className).toMatch(/lg:top-6/)
    // Must NOT be unconditionally sticky: below the lg breakpoint the layout
    // collapses to one column, so only the `lg:`-prefixed variant may exist.
    expect(rail.className).not.toMatch(/(^|\s)sticky(\s|$)/)
    // Both cards live inside the same sticky rail.
    expect(rail.textContent).toMatch(/Recent Applications/)
  })

  it('fires independent reads in parallel instead of waiting for the applicant call', async () => {
    let releaseApplicant
    const applicantGate = new Promise((resolve) => { releaseApplicant = resolve })
    const applicantData = { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar', llm_confidence: 0.85 }
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) return applicantGate.then(() => ({ data: applicantData }))
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: {} })
      if (url.startsWith('/api/student/applications/jobs')) return Promise.resolve({ data: { applications: [] } })
      if (url.startsWith('/api/recommendations/')) return Promise.resolve({ data: { recommended: [], more_total: 0 } })
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()

    // The applicant call is still gated, yet the other wave-1 reads must
    // already have been issued — sequential awaits would not have reached them.
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(expect.stringContaining('/api/student/profile'))
    })
    expect(api.get).toHaveBeenCalledWith(expect.stringContaining('/api/student/applications/jobs'))

    releaseApplicant()
    expect(await screen.findByText(/Welcome back/)).toBeInTheDocument()
  })

  it('still resolves loading and renders the rest when recommendations fail', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.resolve({
          data: { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar', llm_confidence: 0.85 },
        })
      }
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: {} })
      if (url.startsWith('/api/student/applications/jobs')) return Promise.resolve({ data: { applications: [] } })
      if (url.startsWith('/api/recommendations/')) return Promise.reject(new Error('recs down'))
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()

    expect(await screen.findByText(/Welcome back/)).toBeInTheDocument()
    expect(await screen.findByText(/No match recommendations generated yet/)).toBeInTheDocument()
    expect(screen.getByText('Interview Readiness')).toBeInTheDocument()
    // A failed read must be visible, not a silent console warning.
    expect(await screen.findByRole('alert')).toHaveTextContent(/your recommendations/i)
  })

  it('reports a failed applicant read without rendering the Create Your Profile onboarding card', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) return Promise.reject(new Error('no profile'))
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: {} })
      if (url.startsWith('/api/student/applications/jobs')) return Promise.resolve({ data: { applications: [] } })
      if (url.startsWith('/api/recommendations/')) return Promise.resolve({ data: { recommended: [], more_total: 0 } })
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()

    // A failed read must be visible in the alert and must not be mistaken for
    // "no profile yet": the onboarding prompt contradicts the banner.
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/your profile/i)
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument()
    expect(screen.queryByText('Get set up')).not.toBeInTheDocument()
    expect(screen.queryByText('Create Your Profile')).not.toBeInTheDocument()
    expect(screen.queryByText('Get Started')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /upload new resume/i })).not.toBeInTheDocument()
  })

  it('treats a 404 applicant read as onboarding, not a failed read', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.reject({
          response: { status: 404, data: { detail: 'Applicant profile not found. Please upload your resume.' } },
        })
      }
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: {} })
      if (url.startsWith('/api/student/resume/scorecard')) return Promise.resolve({ data: {} })
      if (url.startsWith('/api/student/applications/jobs')) return Promise.resolve({ data: { applications: [] } })
      if (url.startsWith('/api/recommendations/')) return Promise.resolve({ data: { recommended: [], more_total: 0 } })
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()

    expect(await screen.findByText(/Upload your resume to receive AI-guided matching/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Get set up')).toBeInTheDocument()
    const uploadStepBtn = screen.getByRole('button', { name: /^Upload$/ })
    expect(uploadStepBtn).toBeInTheDocument()
    expect(uploadStepBtn.className).toMatch(/app-btn-primary/)
    expect(screen.getByRole('link', { name: /build manually/i })).toHaveAttribute('href', '/student/profile?setup=manual')
    expect(screen.queryByRole('button', { name: /upload new resume/i })).not.toBeInTheDocument()
    expect(screen.queryByText('Create Your Profile')).not.toBeInTheDocument()
  })

  it('greets with the first name from student profile personal_info.name and falls back to Scholar when empty', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.resolve({
          data: { id: 7, applicant_id: 'app_x', display_name: 'Applicant Display', llm_confidence: 0.85 },
        })
      }
      if (url.startsWith('/api/student/profile')) {
        return Promise.resolve({ data: { personal_info: { name: 'Ada Lovelace' }, display_name: 'Profile Display' } })
      }
      if (url.startsWith('/api/student/applications/jobs')) {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [], more_total: 0 } })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      if (url.startsWith('/api/student/resume/scorecard')) {
        return Promise.resolve({ data: { total: 78, breakdown: {}, suggestions: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const firstRender = renderDashboard()
    expect(await screen.findByText('Welcome back, Ada!')).toBeInTheDocument()
    firstRender.unmount()
    clearQueryCache()

    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.resolve({
          data: { id: 7, applicant_id: 'app_x', display_name: '', llm_confidence: 0.85 },
        })
      }
      if (url.startsWith('/api/student/profile')) {
        return Promise.resolve({ data: { personal_info: { name: '' }, display_name: '' } })
      }
      if (url.startsWith('/api/student/applications/jobs')) {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [], more_total: 0 } })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      if (url.startsWith('/api/student/resume/scorecard')) {
        return Promise.resolve({ data: { total: 78, breakdown: {}, suggestions: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()
    expect(await screen.findByText('Welcome back, Scholar!')).toBeInTheDocument()
  })

  it('reports a queued parse honestly and shows parsed state only after the poll finds it', async () => {
    const parsedProfile = {
      applicant_id: 'app_x',
      id: 7,
      summary: 'Parsed summary.',
      skills: [{ name: 'Python' }],
      education: [],
      experience: [],
      personal_info: { name: 'Parsed Scholar' },
    }
    // The profile read is the parse poll's read path: the first poll still
    // finds nothing, the second finds the parsed record.
    let profileReads = 0
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.resolve({
          data: profileReads >= 3
            ? { id: 7, applicant_id: 'app_x', display_name: 'Parsed Scholar', llm_confidence: 0.85 }
            : {},
        })
      }
      if (url.startsWith('/api/student/profile')) {
        profileReads += 1
        return Promise.resolve({ data: profileReads >= 3 ? parsedProfile : {} })
      }
      if (url.startsWith('/api/student/applications/jobs')) {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [mkRec(1)], more_total: 0 } })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      if (url.startsWith('/api/student/resume/scorecard')) {
        return Promise.resolve({
          data: profileReads >= 3 ? { total: 78, breakdown: {}, suggestions: [] } : {},
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.resolve({ data: { status: 'ok', applicant_id: 'app_x', db_id: 7 } })
      }
      if (url === '/parse/app_x') {
        return Promise.resolve({
          data: { status: 'queued', applicant_id: 'app_x', parse_task_id: 'task-1' },
        })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderDashboard()
    expect(await screen.findByText('Get set up')).toBeInTheDocument()
    expect(screen.queryByText('Create Your Profile')).not.toBeInTheDocument()
    expect(screen.queryByText('Dash Job 1')).not.toBeInTheDocument()

    // Drive the parse poll's 5 s waits explicitly instead of sleeping.
    vi.useFakeTimers()

    fireEvent.click(screen.getByRole('button', { name: /^Upload$/ }))
    fireEvent.change(document.querySelector('#resume-file'), {
      target: { files: [new File(['resume'], 'resume.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.change(screen.getByPlaceholderText('Preferred Location'), { target: { value: 'Pune' } })
    expect(screen.queryByPlaceholderText('JEE Rank (Optional)')).not.toBeInTheDocument()
    fireEvent.submit(screen.getByRole('button', { name: /upload & process/i }).closest('form'))
    await act(async () => {})

    // One upload path (the canonical alias), with the dashboard's own fields.
    expect(api.post).toHaveBeenCalledWith(
      '/api/upload/resume',
      expect.any(FormData),
      expect.anything()
    )
    const uploadBody = api.post.mock.calls.find(([url]) => url === '/api/upload/resume')[1]
    expect(uploadBody.get('location')).toBe('Pune')
    expect(uploadBody.get('jee_rank')).toBeNull()
    expect(api.post).not.toHaveBeenCalledWith('/upload', expect.anything(), expect.anything())

    // The backend queued the parse: say so, and never claim success.
    expect(screen.getByText(/Parsing queued/i)).toBeInTheDocument()
    expect(screen.queryByText(/parsed successfully/i)).not.toBeInTheDocument()

    // First poll: still nothing parsed; the honest message stays.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(screen.getByText(/Parsing queued/i)).toBeInTheDocument()
    expect(screen.queryByText(/parsed successfully/i)).not.toBeInTheDocument()

    // Second poll: the parsed record lands, the dashboard refreshes, the modal closes.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    vi.useRealTimers()

    // The refresh is awaited before `onParsed`, so the dashboard already shows
    // the parsed state when the modal closes — no stale tick.
    expect(screen.getByText('Welcome back, Parsed!')).toBeInTheDocument()
    expect(screen.queryByText('Create Your Profile')).not.toBeInTheDocument()
    expect(screen.getByText('Dash Job 1')).toBeInTheDocument()
    expect(screen.queryByText(/parsed successfully/i)).not.toBeInTheDocument()
  })

  it('renders a failed upload as an inline error instead of a success toast', async () => {
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.reject({ response: { data: { detail: 'File is too large' } } })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderDashboard()
    await screen.findByText(/Welcome back/)

    fireEvent.click(screen.getByRole('button', { name: /upload new resume/i }))
    fireEvent.change(document.querySelector('#resume-file'), {
      target: { files: [new File(['resume'], 'resume.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.submit(screen.getByRole('button', { name: /add to library/i }).closest('form'))

    // The modal is the only channel for the failure: it stays open for a retry.
    expect(await screen.findByRole('alert')).toHaveTextContent('File is too large')
    expect(screen.getByRole('button', { name: /add to library/i })).toBeInTheDocument()
    expect(screen.queryByText(/parsed successfully/i)).not.toBeInTheDocument()
  })

  it('reports a duplicate resume without parsing, closing, or claiming success', async () => {
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.resolve({
          data: {
            status: 'duplicate',
            applicant_id: 'app_x',
            message: 'This resume has already been uploaded',
          },
        })
      }
      if (url === '/parse/app_x') {
        return Promise.resolve({ data: { status: 'accepted', applicant_id: 'app_x' } })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderDashboard()
    await screen.findByText(/Welcome back/)

    fireEvent.click(screen.getByRole('button', { name: /upload new resume/i }))
    fireEvent.change(document.querySelector('#resume-file'), {
      target: { files: [new File(['resume'], 'resume.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.submit(screen.getByRole('button', { name: /add to library/i }).closest('form'))
    await act(async () => {})

    expect(screen.getByText(/already on file/i)).toBeInTheDocument()
    expect(screen.queryByText(/parsed successfully/i)).not.toBeInTheDocument()
    // The duplicate branch is a message, not a settled upload: the modal stays
    // open and no paid parse was queued.
    expect(screen.getByRole('button', { name: /add to library/i })).toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalledWith('/parse/app_x', null, expect.anything())
  })

  it('keeps the upload modal open with an error when the parse fails', async () => {
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.resolve({ data: { status: 'ok', applicant_id: 'app_x', profile_synced: true } })
      }
      if (url === '/parse/app_x') {
        return Promise.resolve({
          data: { ok: false, reason: 'applicant_not_found', status: 'failed' },
        })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderDashboard()
    await screen.findByText(/Welcome back/)

    fireEvent.click(screen.getByRole('button', { name: /upload new resume/i }))
    fireEvent.change(document.querySelector('#resume-file'), {
      target: { files: [new File(['resume'], 'resume.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.click(screen.getByLabelText(/also update my master profile/i))
    fireEvent.submit(screen.getByRole('button', { name: /upload & update profile/i }).closest('form'))

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be parsed/i)
    // The file stays selected so the failure can be retried without picking it again.
    expect(screen.getByText(/Selected: resume.pdf/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /upload & update profile/i })).toBeInTheDocument()
    expect(screen.queryByText(/parsed successfully/i)).not.toBeInTheDocument()
  })

  it('clears the picked file and the previous status when the upload modal reopens', async () => {
    api.post.mockRejectedValue({
      response: { status: 413, data: { detail: 'File is too large' } },
    })

    renderDashboard()
    await screen.findByText(/Welcome back/)

    fireEvent.click(screen.getByRole('button', { name: /upload new resume/i }))
    fireEvent.change(document.querySelector('#resume-file'), {
      target: { files: [new File(['resume'], 'resume.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.submit(screen.getByRole('button', { name: /add to library/i }).closest('form'))

    expect(await screen.findByRole('alert')).toHaveTextContent('File is too large')
    expect(screen.getByText(/Selected: resume.pdf/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /close dialog/i }))
    fireEvent.click(screen.getByRole('button', { name: /upload new resume/i }))

    // A fresh open is a fresh attempt: no stale filename to re-submit and no
    // status banner describing the previous attempt.
    expect(screen.queryByText(/Selected:/)).not.toBeInTheDocument()
    expect(screen.queryByText('File is too large')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('sends label and sync_profile=false by default when adding a resume with an existing profile', async () => {
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.resolve({
          data: { status: 'ok', applicant_id: 'app_x', upload_id: 9, profile_synced: false },
        })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderDashboard()
    await screen.findByText(/Welcome back/)

    fireEvent.click(screen.getByRole('button', { name: /upload new resume/i }))
    const syncCheckbox = screen.getByLabelText(/also update my master profile/i)
    expect(syncCheckbox).not.toBeChecked()

    fireEvent.change(document.querySelector('#resume-file'), {
      target: { files: [new File(['resume'], 'backend_cv.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.change(screen.getByLabelText(/resume label/i), {
      target: { value: 'Backend Intern CV' },
    })
    fireEvent.submit(screen.getByRole('button', { name: /add to library/i }).closest('form'))
    await act(async () => {})

    const uploadBody = api.post.mock.calls.find(([url]) => url === '/api/upload/resume')[1]
    expect(uploadBody.get('label')).toBe('Backend Intern CV')
    expect(uploadBody.get('sync_profile')).toBe('false')
    expect(api.post).not.toHaveBeenCalledWith('/parse/app_x', null, expect.anything())

    expect(
      await screen.findByText('Resume added to your library. Your master profile was not modified.')
    ).toBeInTheDocument()
    expect(screen.getByText('View in Library').closest('button')).not.toBeNull()
  })

  it('navigates to /student/profile#resume when View in Library is clicked on the post-upload toast', async () => {
    const user = userEvent.setup()
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.resolve({
          data: { status: 'ok', applicant_id: 'app_x', upload_id: 9, profile_synced: false },
        })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    let latestLocation = null
    function LocationCapture() {
      latestLocation = useLocation()
      return <div>Profile Resume Destination</div>
    }

    render(
      <MemoryRouter initialEntries={['/student/dashboard']}>
        <Routes>
          <Route path="/student/dashboard" element={<StudentDashboard />} />
          <Route path="/student/profile" element={<LocationCapture />} />
        </Routes>
      </MemoryRouter>
    )

    await screen.findByText(/Welcome back/)
    await user.click(screen.getByRole('button', { name: /upload new resume/i }))
    fireEvent.change(document.querySelector('#resume-file'), {
      target: { files: [new File(['resume'], 'backend_cv.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.submit(screen.getByRole('button', { name: /add to library/i }).closest('form'))

    const viewLibraryBtn = (await screen.findByText('View in Library')).closest('button')
    fireEvent.click(viewLibraryBtn)
    expect(await screen.findByText('Profile Resume Destination')).toBeInTheDocument()
    expect(latestLocation?.pathname).toBe('/student/profile')
    expect(latestLocation?.hash).toBe('#resume')
  })
})

describe('StudentDashboard — interview readiness card', () => {
  const scoredSession = {
    session_id: 'sess-scored',
    status: 'ready',
    problem_id: 'lru-cache',
    problem_title: 'LRU Cache',
    difficulty: 'medium',
    overall_score: 0.76,
    created_at: '2026-12-01T10:00:00',
    started_at: '2026-12-01T10:01:00',
    completed_at: '2026-12-01T10:46:00',
  }

  const mockHistory = (sessions) => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.resolve({
          data: { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar', llm_confidence: 0.85 },
        })
      }
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: {} })
      if (url.startsWith('/api/student/applications/jobs')) {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [], more_total: 0 } })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: sessions })
      if (url.startsWith('/api/student/resume/scorecard')) {
        return Promise.resolve({ data: { total: 78, breakdown: {}, suggestions: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    __resetAuthTokenForTests()
    sessionStorage.clear()
    clearQueryCache()
    seedSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    clearQueryCache()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('derives the readiness copy from the real history read, never invented prose', async () => {
    mockHistory([
      { ...scoredSession },
      {
        session_id: 'sess-active',
        status: 'active',
        problem_id: 'rate-limiter',
        problem_title: 'Design a Sliding-Window Rate Limiter',
        difficulty: 'medium',
        overall_score: null,
        created_at: '2026-12-10T10:00:00',
        started_at: '2026-12-10T10:01:00',
        completed_at: null,
      },
    ])

    renderDashboard()

    // One scored, READY session; the ACTIVE row counts for neither.
    expect(await screen.findByText(/Latest scored debrief: 76% on LRU Cache/)).toBeInTheDocument()
    expect(screen.getByText('1')).toBeInTheDocument()
    // The retired written-flow prose must never come back.
    expect(screen.queryByText(/communication index/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/behavioral questions/i)).not.toBeInTheDocument()
    // The latest scored debrief is reachable from the card.
    expect(screen.getByRole('link', { name: /open latest debrief/i })).toHaveAttribute(
      'href',
      '/dashboard/interview/results/sess-scored'
    )
  })

  it('says there are no interviews yet when the history read is genuinely empty', async () => {
    mockHistory([])

    renderDashboard()

    expect(await screen.findByText(/No live interviews yet/i)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /open latest debrief/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/Latest scored debrief/i)).not.toBeInTheDocument()
  })

  it('does not claim a score when sessions exist but none is graded', async () => {
    mockHistory([
      {
        session_id: 'sess-ready-unscored',
        status: 'ready',
        problem_id: 'rate-limiter',
        problem_title: 'Design a Sliding-Window Rate Limiter',
        difficulty: 'medium',
        overall_score: null,
        created_at: '2026-12-10T10:00:00',
        started_at: '2026-12-10T10:01:00',
        completed_at: '2026-12-10T10:46:00',
      },
    ])

    renderDashboard()

    expect(await screen.findByText(/No scored debrief yet/i)).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /open latest debrief/i })).not.toBeInTheDocument()
  })

  it('renders clickable recent application rows, static fallback when job_id is missing, and a View All Applications link', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.resolve({
          data: { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar', llm_confidence: 0.85 },
        })
      }
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: {} })
      if (url.startsWith('/api/student/applications/jobs')) {
        return Promise.resolve({
          data: {
            applications: [
              { application_id: 10, job_id: 42, company: 'Stripe', job_title: 'Frontend Intern', status: 'applied' },
              { application_id: 11, job_id: null, company: 'Archive Corp', job_title: 'Legacy Role', status: 'rejected' },
            ],
          },
        })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [], more_total: 0 } })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      if (url.startsWith('/api/student/resume/scorecard')) {
        return Promise.resolve({ data: { total: 78, breakdown: {}, suggestions: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()

    const stripeRow = (await screen.findByText('Stripe')).closest('a')
    expect(stripeRow).not.toBeNull()
    expect(stripeRow).toHaveAttribute('href', '/job/42')

    const legacyRow = screen.getByText('Archive Corp').closest('a')
    expect(legacyRow).toBeNull()

    expect(screen.getByRole('link', { name: /view all applications/i })).toHaveAttribute('href', '/student/applications')
    expect(screen.getByRole('link', { name: /browse job board/i })).toHaveAttribute('href', '/jobs')
  })

  it('wires Refresh Recommendations and Upload Resume actions on the empty recommendations card', async () => {
    let releaseRefresh
    let recCalls = 0
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.resolve({
          data: { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar', llm_confidence: 0.85 },
        })
      }
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: {} })
      if (url.startsWith('/api/student/applications/jobs')) {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url.startsWith('/api/recommendations/')) {
        recCalls += 1
        if (recCalls === 1) {
          return Promise.resolve({ data: { recommended: [], more_total: 0 } })
        }
        return new Promise((resolve) => {
          releaseRefresh = () => resolve({ data: { recommended: [mkRec(9)], more_total: 0 } })
        })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      if (url.startsWith('/api/student/resume/scorecard')) {
        return Promise.resolve({ data: { total: 78, breakdown: {}, suggestions: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()

    const refreshBtn = await screen.findByRole('button', { name: /refresh recommendations/i })
    const uploadBtn = screen.getByRole('button', { name: /^upload resume$/i })
    expect(refreshBtn).toBeEnabled()
    expect(uploadBtn).toBeEnabled()

    // Clicking Upload Resume opens the upload modal without JEE Rank.
    fireEvent.click(uploadBtn)
    expect(await screen.findByLabelText(/resume file/i)).toBeInTheDocument()
    expect(screen.getByLabelText('Preferred Location')).toBeInTheDocument()
    expect(screen.queryByLabelText('JEE Rank (Optional)')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /close dialog/i }))

    // Clicking Refresh Recommendations disables the button until the background reload settles.
    fireEvent.click(refreshBtn)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /refreshing/i })).toBeDisabled()
    })
    releaseRefresh()
    expect(await screen.findByText('Dash Job 9')).toBeInTheDocument()
  })

  it('consolidates first-run onboarding into the Get set up checklist with Upload and Build Manually', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.reject({ response: { status: 404, data: { detail: 'Not found' } } })
      }
      if (url.startsWith('/api/student/profile')) {
        return Promise.resolve({ data: {} })
      }
      if (url.startsWith('/api/student/applications/jobs')) {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/live-interview/history') {
        return Promise.resolve({ data: [] })
      }
      if (url.startsWith('/api/student/resume/scorecard')) {
        return Promise.reject({ response: { status: 404 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()

    expect(await screen.findByText('Get set up')).toBeInTheDocument()
    expect(screen.queryByText('Create Your Profile')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /upload new resume/i })).not.toBeInTheDocument()
    const uploadBtn = screen.getByRole('button', { name: /^Upload$/ })
    expect(uploadBtn.className).toMatch(/app-btn-primary/)
    const manualStepLink = screen.getByRole('link', { name: /build manually/i })
    expect(manualStepLink).toHaveAttribute('href', '/student/profile?setup=manual')
  })

  it('renders Recent Applications with human-readable labels and a neutral Offer declined badge', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.resolve({
          data: { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar', llm_confidence: 0.85 },
        })
      }
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: {} })
      if (url.startsWith('/api/student/applications/jobs')) {
        return Promise.resolve({
          data: {
            applications: [
              { id: 1, company: 'Datadog', job_title: 'Systems Engineer', status: 'declined' },
              { id: 2, company: 'Notion', job_title: 'Backend Developer', status: 'rejected' },
              { id: 3, company: 'Stripe', job_title: 'Frontend Engineer', status: 'under_review' },
            ],
          },
        })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [], more_total: 0 } })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      if (url.startsWith('/api/student/resume/scorecard')) {
        return Promise.resolve({ data: { total: 78, breakdown: {}, suggestions: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()

    const declinedBadge = await screen.findByText('Offer declined')
    expect(declinedBadge).toBeInTheDocument()
    expect(declinedBadge.className).toMatch(/bg-surface-sunken/)
    expect(declinedBadge.className).toMatch(/text-ink-muted/)
    expect(screen.getByText('Not selected')).toBeInTheDocument()
    expect(screen.getByText('Under review')).toBeInTheDocument()
    expect(screen.queryByText('under_review')).not.toBeInTheDocument()
    expect(screen.queryByText('declined')).not.toBeInTheDocument()
  })
})

describe('StudentDashboard — Resume Suitability state-aware actions', () => {
  function ProfileRouteProbe() {
    const loc = useLocation()
    return (
      <div data-testid="profile-probe">
        {loc.pathname}
        {loc.hash}|{loc.state?.from || ''}
      </div>
    )
  }

  const renderWithProfileProbe = () =>
    render(
      <MemoryRouter initialEntries={['/student/dashboard']}>
        <Routes>
          <Route path="/student/dashboard" element={<StudentDashboard />} />
          <Route path="/student/profile" element={<ProfileRouteProbe />} />
          <Route path="/jobs" element={<div>Jobs page marker</div>} />
        </Routes>
      </MemoryRouter>
    )

  const mockWithScorecard = (scorecardResponse) => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/student/applicant')) {
        return Promise.resolve({
          data: { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar', llm_confidence: 0.85 },
        })
      }
      if (url.startsWith('/api/student/profile')) return Promise.resolve({ data: {} })
      if (url.startsWith('/api/student/applications/jobs')) {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [mkRec(1)], more_total: 0 } })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      if (url.startsWith('/api/student/resume/scorecard')) {
        return typeof scorecardResponse === 'function' ? scorecardResponse() : scorecardResponse
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    __resetAuthTokenForTests()
    sessionStorage.clear()
    clearQueryCache()
    seedSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    clearQueryCache()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('shows Review Scorecard, Upload Updated Resume, and actionable checklist count when a scorecard exists', async () => {
    mockWithScorecard(
      Promise.resolve({
        data: {
          total: 57,
          breakdown: { keyword_match: 72, contact_info: 15, formatting: 80 },
          suggestions: [
            'Excellent keyword coverage! Your skills perfectly match the target profile.',
            'Include your contact email address directly on your resume.',
            'Include a working mobile phone number.',
            'Great job of quantifying impact with performance metrics in your roles!',
            'Add a link to your LinkedIn or GitHub profile to provide online credibility.',
          ],
        },
      })
    )

    renderWithProfileProbe()

    expect(await screen.findByText('ATS scorecard ready')).toBeInTheDocument()
    expect(screen.getByText(/scores 57\/100/i)).toBeInTheDocument()
    expect(screen.getByText(/weakest section: contact info \(15\/100\)/i)).toBeInTheDocument()
    expect(screen.getByText('3 actionable items are ready in your ATS checklist.')).toBeInTheDocument()

    // No link on the card routes to /student/ai-guru or says Improve with AI.
    expect(screen.queryByRole('link', { name: /improve with ai/i })).not.toBeInTheDocument()
    expect(document.querySelector('a[href="/student/ai-guru"]')).toBeNull()

    // Upload Updated Resume opens the upload modal.
    fireEvent.click(screen.getByRole('button', { name: /upload updated resume/i }))
    expect(await screen.findByLabelText(/resume file/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /close dialog/i }))

    // Review Scorecard navigates to /student/profile#resume with dashboard state.
    const reviewLink = screen.getByRole('link', { name: /review scorecard/i })
    expect(reviewLink).toHaveAttribute('href', '/student/profile#resume')
    fireEvent.click(reviewLink)
    expect(await screen.findByTestId('profile-probe')).toHaveTextContent('/student/profile#resume|/student/dashboard')
  })

  it('uses singular checklist copy for 1 actionable suggestion and hides the line when only positive suggestions exist', async () => {
    mockWithScorecard(
      Promise.resolve({
        data: {
          total: 84,
          breakdown: { formatting: 80 },
          suggestions: [
            'Great job of quantifying impact with performance metrics in your roles!',
            'Use standard bullet point lists in your work history sections.',
          ],
        },
      })
    )

    const first = renderWithProfileProbe()
    expect(await screen.findByText('1 actionable item is ready in your ATS checklist.')).toBeInTheDocument()
    first.unmount()

    clearQueryCache()
    mockWithScorecard(
      Promise.resolve({
        data: {
          total: 95,
          breakdown: { formatting: 100 },
          suggestions: ['Excellent keyword coverage! Your skills perfectly match the target profile.'],
        },
      })
    )

    renderWithProfileProbe()
    expect(await screen.findByText('ATS scorecard ready')).toBeInTheDocument()
    expect(screen.queryByText(/actionable item/i)).not.toBeInTheDocument()
  })

  it('shows Upload Resume and Build Profile Manually when no ATS scorecard exists', async () => {
    mockWithScorecard(() => Promise.reject({ response: { status: 404 } }))

    renderWithProfileProbe()

    expect(await screen.findByText('No ATS scorecard yet')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /review scorecard/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /improve with ai/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /upload updated resume/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/actionable item/i)).not.toBeInTheDocument()
    expect(document.querySelector('a[href="/student/ai-guru"]')).toBeNull()

    const manualLink = screen.getByRole('link', { name: /build profile manually/i })
    expect(manualLink).toHaveAttribute('href', '/student/profile?setup=manual')

    const uploadBtn = screen.getByRole('button', { name: /^upload resume$/i })
    expect(uploadBtn.className).toMatch(/app-btn-primary/)
    fireEvent.click(uploadBtn)
    expect(await screen.findByLabelText(/resume file/i)).toBeInTheDocument()
  })
})

describe('StudentDashboard — parallel cache and warm return navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetAuthTokenForTests()
    sessionStorage.clear()
    clearQueryCache()
    seedSession()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    clearQueryCache()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('starts all six reads including live-interview history and cached-ID recommendations in Wave 1 with zero ?t= params', async () => {
    let releaseApplicant
    const applicantGate = new Promise((resolve) => {
      releaseApplicant = resolve
    })
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applicant') {
        return applicantGate.then(() => ({
          data: { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar', llm_confidence: 0.85 },
        }))
      }
      if (url === '/api/student/profile') return Promise.resolve({ data: {} })
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/resume/scorecard') {
        return Promise.resolve({ data: { total: 78, breakdown: {}, suggestions: [] } })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      if (url === '/api/recommendations/7?more_limit=0') {
        return Promise.resolve({ data: { recommended: [mkRec(1)], more_total: 0 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()

    // While /api/student/applicant is still pending, all other five reads —
    // including /api/live-interview/history and cached-ID /api/recommendations/7?more_limit=0 —
    // must already be in flight in Wave 1.
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith('/api/live-interview/history')
      expect(api.get).toHaveBeenCalledWith('/api/recommendations/7?more_limit=0')
    })
    expect(api.get).toHaveBeenCalledWith('/api/student/applicant')
    expect(api.get).toHaveBeenCalledWith('/api/student/profile')
    expect(api.get).toHaveBeenCalledWith('/api/student/applications/jobs')
    expect(api.get).toHaveBeenCalledWith('/api/student/resume/scorecard')
    expect(api.get).toHaveBeenCalledTimes(6)

    for (const [url] of api.get.mock.calls) {
      expect(url).not.toMatch(/[?&]t=/)
    }

    releaseApplicant()
    expect(await screen.findByText('Dash Job 1')).toBeInTheDocument()
    // Resolving the same applicant id must not trigger a second wave.
    expect(api.get).toHaveBeenCalledTimes(6)
  })

  it('starts live-interview history in Wave 1 without db_applicant_id and fetches recommendations after applicant resolves', async () => {
    sessionStorage.removeItem('_secure_db_applicant_id')
    let releaseApplicant
    const applicantGate = new Promise((resolve) => {
      releaseApplicant = resolve
    })
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applicant') {
        return applicantGate.then(() => ({
          data: { id: 19, applicant_id: 'app_19', full_name: 'New Scholar', llm_confidence: 0.9 },
        }))
      }
      if (url === '/api/student/profile') return Promise.resolve({ data: {} })
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/resume/scorecard') {
        return Promise.resolve({ data: { total: 80, breakdown: {}, suggestions: [] } })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      if (url === '/api/recommendations/19?more_limit=0') {
        return Promise.resolve({ data: { recommended: [mkRec(3)], more_total: 0 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()

    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith('/api/live-interview/history')
    })
    expect(api.get).not.toHaveBeenCalledWith(expect.stringContaining('/api/recommendations/'))

    releaseApplicant()
    expect(await screen.findByText('Dash Job 3')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledWith('/api/recommendations/19?more_limit=0')
  })

  it('reuses cached dashboard reads on unmount and remount within TTL with 0 extra GETs and 0 SkeletonStats renders', async () => {
    mockDashboardApi(5)

    const first = renderDashboard()
    expect(await screen.findByText('Dash Job 1')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(6)

    first.unmount()
    api.get.mockClear()

    // Remount within cache TTL: cached cards must render immediately on the
    // very first tick with zero SkeletonStats and zero additional GET calls.
    renderDashboard()
    expect(screen.queryByText('Loading statistics...')).not.toBeInTheDocument()
    expect(screen.getByText('Dash Job 1')).toBeInTheDocument()
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.get).not.toHaveBeenCalled()
  })

  it('keeps dashboard cards visible without SkeletonStats during manual refresh and post-upload revalidation', async () => {
    let releaseRefresh
    let recCalls = 0
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applicant') {
        return Promise.resolve({
          data: { id: 7, applicant_id: 'app_x', full_name: 'Test Scholar', llm_confidence: 0.85 },
        })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: {
            applicant_id: 'app_x',
            skills: [{ name: 'React' }],
            personal_info: { name: 'Ada Lovelace' },
          },
        })
      }
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/resume/scorecard') {
        return Promise.resolve({ data: { total: 78, breakdown: {}, suggestions: [] } })
      }
      if (url === '/api/live-interview/history') return Promise.resolve({ data: [] })
      if (url === '/api/recommendations/7?more_limit=0') {
        recCalls += 1
        if (recCalls === 1) {
          return Promise.resolve({ data: { recommended: [], more_total: 0 } })
        }
        if (recCalls === 2) {
          return new Promise((resolve) => {
            releaseRefresh = () => resolve({ data: { recommended: [mkRec(8)], more_total: 0 } })
          })
        }
        return Promise.resolve({ data: { recommended: [mkRec(10)], more_total: 0 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.resolve({ data: { status: 'ok', applicant_id: 'app_x', profile_synced: true } })
      }
      if (url === '/parse/app_x') {
        return Promise.resolve({ data: { status: 'accepted', applicant_id: 'app_x' } })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderDashboard()
    const refreshBtn = await screen.findByRole('button', { name: /refresh recommendations/i })

    // Manual refresh: cards stay rendered and SkeletonStats never appears.
    fireEvent.click(refreshBtn)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /refreshing/i })).toBeDisabled()
    })
    expect(screen.queryByText('Loading statistics...')).not.toBeInTheDocument()
    expect(screen.getByText('Welcome back, Ada!')).toBeInTheDocument()

    releaseRefresh()
    expect(await screen.findByText('Dash Job 8')).toBeInTheDocument()

    // Resume upload completion: revalidates in background without SkeletonStats.
    fireEvent.click(screen.getByRole('button', { name: /upload new resume/i }))
    fireEvent.change(document.querySelector('#resume-file'), {
      target: { files: [new File(['resume'], 'updated.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.click(screen.getByLabelText(/also update my master profile/i))
    fireEvent.submit(screen.getByRole('button', { name: /upload & update profile/i }).closest('form'))

    expect(screen.queryByText('Loading statistics...')).not.toBeInTheDocument()
    expect(await screen.findByText('Dash Job 10')).toBeInTheDocument()
    expect(screen.queryByText('Loading statistics...')).not.toBeInTheDocument()
  })

  it('revalidates invalidated keys in the background on return visit without flashing SkeletonStats', async () => {
    mockDashboardApi(3)

    const first = renderDashboard()
    expect(await screen.findByText('Dash Job 1')).toBeInTheDocument()
    first.unmount()

    // Simulate a recommendation mutation on /jobs or /job/:id invalidating the key.
    invalidate(CACHE_KEYS.dashboardRecommendations)
    api.get.mockClear()

    let releaseRevalidate
    api.get.mockImplementation((url) => {
      if (url === '/api/recommendations/7?more_limit=0') {
        return new Promise((resolve) => {
          releaseRevalidate = () => resolve({ data: { recommended: [mkRec(42)], more_total: 0 } })
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderDashboard()
    // Previous cached card stays visible immediately with zero SkeletonStats.
    expect(screen.queryByText('Loading statistics...')).not.toBeInTheDocument()
    expect(screen.getByText('Dash Job 1')).toBeInTheDocument()
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledTimes(1)
      expect(api.get).toHaveBeenCalledWith('/api/recommendations/7?more_limit=0')
    })

    releaseRevalidate()
    expect(await screen.findByText('Dash Job 42')).toBeInTheDocument()
  })
})
