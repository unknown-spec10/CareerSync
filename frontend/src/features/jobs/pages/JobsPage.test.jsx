import { StrictMode } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within, act, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom'
import JobsPage from './JobsPage'
import ScrollableRegion from '../../../shared/components/ScrollableRegion'
import { expectSequentialHeadings } from '../../../test/headingOrder'

// jsdom has no native dialog methods/events; emulate just enough of them to
// reproduce the browser QA finding: StrictMode's teardown close() queues a
// close event that is delivered after the open effect has re-run.
function installBrowserDialog() {
  const proto = window.HTMLDialogElement?.prototype
  if (!proto) return () => {}
  const originalShowModal = proto.showModal
  const originalClose = proto.close
  proto.showModal = function showModal() {
    this.setAttribute('open', '')
  }
  proto.close = function close() {
    if (!this.open) return
    this.open = false
    setTimeout(() => this.dispatchEvent(new Event('close')), 0)
  }
  return () => {
    if (originalShowModal === undefined) delete proto.showModal
    else proto.showModal = originalShowModal
    if (originalClose === undefined) delete proto.close
    else proto.close = originalClose
  }
}

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))

import api from '../../../shared/api/api'
import { __resetAuthTokenForTests } from '../../../shared/utils/authToken'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'
import * as skillMatch from '../../../shared/utils/skillMatch'

const job = {
  id: 11,
  title: 'React Developer',
  company: 'Acme Corp',
  location_city: 'Kolkata',
  work_type: 'remote',
  description: 'Build UIs.',
  required_skills: [{ name: 'React' }],
}

const recommendation = {
  job,
  match_score: 0.87,
  match_factors: [
    { key: 'skills', label: 'Skills Match', score: 82, tier: 'Strong', reason: 'Matches React on your profile.' },
    { key: 'location', label: 'Location Fit', score: 100, tier: 'Exact', reason: 'Remote role matches your location preference.' },
    { key: 'experience', label: 'Experience Fit', score: 90, tier: 'Strong', reason: 'Your experience aligns with the 3+ years requirement.' },
    { key: 'academic', label: 'Academic Fit', score: 100, tier: 'Met', reason: 'Meets the CGPA 6.8+ requirement.' },
  ],
  experience_met: true,
  academic_met: true,
  matched_skills: ['React'],
  partial_skills: [],
}

const enc = (v) => btoa(JSON.stringify(v))

const deferred = () => {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}

function seedStudentSession() {
  sessionStorage.setItem('_secure_user', enc({ id: 5, email: 's@x.com', role: 'student' }))
  sessionStorage.setItem('_secure_token', enc('tok'))
  sessionStorage.setItem('_secure_db_applicant_id', enc(7))
  sessionStorage.setItem('_secure_login_time', enc(Date.now()))
}

const renderJobs = (initialEntry = '/jobs') =>
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <JobsPage />
    </MemoryRouter>
  )

describe('JobsPage — job listing & application contract', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetAuthTokenForTests()
    sessionStorage.clear()
    // The Applied badges come from the shared applications entry; a warm entry
    // from an earlier test would suppress this test's read.
    clearQueryCache()
    seedStudentSession()
    vi.spyOn(console, 'error').mockImplementation(() => {})

    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/')) {
        // Students see jobs through the recommendation pipeline
        return Promise.resolve({ data: { recommended: [recommendation], more_matches: [] } })
      }
      if (url.startsWith('/api/jobs')) {
        return Promise.resolve({ data: { jobs: [job], total: 1 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    api.post.mockResolvedValue({ data: {} })
    api.patch.mockResolvedValue({ data: {} })
    api.delete.mockResolvedValue({ data: {} })
  })

  afterEach(() => {
    clearQueryCache()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('fetches recommendations and renders the recommended job cards for students', async () => {
    renderJobs()

    expect(await screen.findByText('React Developer')).toBeInTheDocument()
    expect(screen.getByText('Acme Corp')).toBeInTheDocument()
    const recCall = api.get.mock.calls.find(([url]) => url.startsWith('/api/recommendations/'))
    expect(recCall[0]).toMatch(/^\/api\/recommendations\/7\?purpose=browse&t=\d+$/)
  })

  it('batches the combined recommended + more_matches list in groups of 21 behind See more', async () => {
    const mkRec = (id) => ({
      job: {
        id,
        title: `Batch Job ${id}`,
        company: `Company ${id}`,
        location_city: 'Kolkata',
        work_type: 'remote',
        description: 'Desc.',
        required_skills: [],
      },
      match_score: 0.95 - id * 0.001,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    })
    const recommended = Array.from({ length: 15 }, (_, i) => mkRec(i + 1))
    const more = Array.from({ length: 10 }, (_, i) => mkRec(100 + i + 1))
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({
          data: {
            recommended,
            more_matches: more,
            total: 25,
            recommended_count: 15,
            more_total: 10,
            more_offset: 0,
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    renderJobs()

    // First batch of 21 renders (recommended first, then more_matches).
    expect(await screen.findByText('Batch Job 1')).toBeInTheDocument()
    expect(screen.getByText('Batch Job 106')).toBeInTheDocument()
    expect(screen.queryByText('Batch Job 107')).not.toBeInTheDocument()

    // Recommended slice precedes the more_matches slice.
    const cards = screen.getAllByText(/Batch Job \d+/)
    expect(cards[0]).toHaveTextContent('Batch Job 1')

    await userEvent.click(await screen.findByRole('button', { name: /^see more$/i }))
    expect(await screen.findByText('Batch Job 110')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^see more$/i })).not.toBeInTheDocument()
  })

  it('confirms a successful application honestly, without claiming a recruiter share', async () => {
    api.post.mockResolvedValueOnce({ data: { status: 'ok' } })
    renderJobs()

    await screen.findByText('React Developer')
    await userEvent.click(await screen.findByRole('button', { name: /easy apply/i }))
    expect(api.post).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByRole('button', { name: /submit application/i }))

    // There is no employer portal and no notification: the only true statement
    // is that the application now exists and is trackable.
    expect(
      await screen.findByText('Application submitted. Track it in My Applications.')
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/recruiter|shared with/i)
  })

  it('fetches the next more_matches page via purpose=browse & more_offset when the client batch is exhausted', async () => {
    const mkRec = (id, title) => ({
      job: {
        id,
        title,
        company: 'Acme Corp',
        location_city: 'Kolkata',
        work_type: 'remote',
        description: 'Desc.',
        required_skills: [],
      },
      match_score: 0.8,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    })
    const recA = mkRec(1, 'React Developer')
    const recB = mkRec(2, 'Vue Developer')
    const recExtra = mkRec(3, 'Svelte Developer')
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/')) {
        if (url.includes('more_offset=1')) {
          return Promise.resolve({ data: { more_matches: [recExtra], more_total: 2, more_offset: 1 } })
        }
        return Promise.resolve({
          data: {
            recommended: [recA],
            more_matches: [recB],
            total: 3,
            recommended_count: 1,
            more_total: 2,
            more_offset: 0,
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    renderJobs()

    // Small list fits in one 21-batch, but one server page remains.
    expect(await screen.findByText('React Developer')).toBeInTheDocument()
    expect(screen.getByText('Vue Developer')).toBeInTheDocument()
    expect(screen.queryByText('Svelte Developer')).not.toBeInTheDocument()

    await userEvent.click(await screen.findByRole('button', { name: /^see more$/i }))
    expect(await screen.findByText('Svelte Developer')).toBeInTheDocument()
    const pageCall = api.get.mock.calls.find(([url]) => url.includes('more_offset=1'))
    expect(pageCall[0]).toContain('purpose=browse')
  })

  it('applies to a job via the review modal with cover_letter and marks it applied', async () => {
    // The Applied badge is derived from the shared applications entry, not a
    // local list, so the post-apply re-read must report the server's new state.
    let applied = false
    const baseGet = api.get.getMockImplementation()
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: { applications: applied ? [{ id: 1, job_id: 11, status: 'applied' }] : [] },
        })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: {
            applicant_id: 'app_7',
            resume_filename: 'Aarav_Resume.pdf',
            personal_info: { name: 'Aarav', email: 's@x.com', location: 'Kolkata, India' },
            skills: [{ name: 'React' }],
          },
        })
      }
      return baseGet(url)
    })
    api.post.mockImplementation(() => {
      applied = true
      return Promise.resolve({ data: { status: 'ok' } })
    })
    renderJobs()

    await screen.findByText('React Developer')
    const applyBtn = await screen.findByRole('button', { name: /easy apply/i })
    await userEvent.click(applyBtn)

    // Clicking Easy Apply opens the review modal without sending POST yet.
    expect(api.post).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Aarav_Resume.pdf')).toBeInTheDocument()
    await userEvent.type(
      within(dialog).getByLabelText(/cover letter \(optional\)/i),
      'Looking forward to joining Acme!'
    )
    await userEvent.click(within(dialog).getByRole('button', { name: /submit application/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/jobs/11/apply', {
        job_id: 11,
        cover_letter: 'Looking forward to joining Acme!',
      })
    })
    // Applied state replaces the Easy Apply affordance
    await waitFor(() => {
      expect(screen.getByText('Applied')).toBeInTheDocument()
    })
    // The write invalidated the shared entry: one mount read, one re-read.
    expect(
      api.get.mock.calls.filter(([url]) => url === '/api/student/applications/jobs')
    ).toHaveLength(2)
  })

  it('re-enables Easy Apply when a previous application was withdrawn', async () => {
    const baseGet = api.get.getMockImplementation()
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: { applications: [{ id: 1, job_id: 11, status: 'withdrawn' }] },
        })
      }
      return baseGet(url)
    })

    renderJobs()
    await screen.findByText('React Developer')
    expect(await screen.findByRole('button', { name: /easy apply/i })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /^applied$/i })).not.toBeInTheDocument()
  })

  it('sends one POST for two rapid submit clicks in the same tick', async () => {
    // The disabled attribute lands a render late; the ref guard in
    // JobsPage.jsx must swallow a second click that arrives before it.
    const apply = deferred()
    api.post.mockReturnValue(apply.promise)
    renderJobs()

    await userEvent.click(await screen.findByRole('button', { name: /easy apply/i }))
    expect(api.post).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    const submitBtn = within(dialog).getByRole('button', { name: /submit application/i })

    await act(async () => {
      fireEvent.click(submitBtn)
      fireEvent.click(submitBtn)
    })

    expect(api.post.mock.calls.filter(([url]) => url === '/api/jobs/11/apply')).toHaveLength(1)

    await act(async () => {
      apply.resolve({ data: { status: 'ok' } })
    })
  })

  it('re-reads applications and flips the badge when the backend answers 409 (already applied)', async () => {
    // The backend answers 409 for a duplicate application, including when two
    // requests race the unique index. That rejection means the application
    // exists: the shared entry must be invalidated and re-read, not left
    // claiming the job was never applied to.
    let applicationsReads = 0
    const baseGet = api.get.getMockImplementation()
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        applicationsReads += 1
        return Promise.resolve({
          data: {
            applications:
              applicationsReads === 1
                ? []
                : [{ id: 1, job_id: 11, status: 'applied' }],
          },
        })
      }
      return baseGet(url)
    })
    api.post.mockRejectedValueOnce({
      response: { status: 409, data: { detail: 'You have already applied to this job' } },
    })
    renderJobs()

    await screen.findByText('React Developer')
    await userEvent.click(await screen.findByRole('button', { name: /easy apply/i }))
    await userEvent.click(await screen.findByRole('button', { name: /submit application/i }))

    // The rejection is still reported honestly…
    expect(await screen.findByText('You have already applied to this job')).toBeInTheDocument()
    // …and the shared list was re-read, so the badge flips.
    await waitFor(() => expect(screen.getByText('Applied')).toBeInTheDocument())
    expect(applicationsReads).toBeGreaterThanOrEqual(2)
    expect(screen.queryByRole('button', { name: /easy apply/i })).not.toBeInTheDocument()
    // No second POST for a request the server will only answer 409 again.
    expect(api.post.mock.calls.filter(([url]) => url === '/api/jobs/11/apply')).toHaveLength(1)
  })

  it('keeps ApplyReviewModal open with cover letter intact and shows inline alert on non-409 failure', async () => {
    api.post.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Unable to submit application right now' } },
    })
    renderJobs()

    await screen.findByText('React Developer')
    await userEvent.click(await screen.findByRole('button', { name: /easy apply/i }))

    const dialog = await screen.findByRole('dialog')
    const coverLetter = within(dialog).getByLabelText(/cover letter \(optional\)/i)
    await userEvent.type(coverLetter, 'Preserve my cover letter text')
    await userEvent.click(within(dialog).getByRole('button', { name: /submit application/i }))

    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Unable to submit application right now')
    expect(coverLetter).toHaveValue('Preserve my cover letter text')
    expect(screen.getAllByText('Unable to submit application right now')).toHaveLength(1)

    // Closing and reopening clears the stale submit error.
    await userEvent.click(within(dialog).getByRole('button', { name: /^cancel$/i }))
    await userEvent.click(screen.getByRole('button', { name: /easy apply/i }))
    const reopenedDialog = await screen.findByRole('dialog')
    expect(within(reopenedDialog).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the badge applied when a successful apply is followed by a failed re-read', async () => {
    // The POST succeeded, so the application exists. A failed applications
    // re-read must not throw that confirmation away and leave Easy Apply as a
    // button whose only possible answer is another 409.
    let applicationsReads = 0
    const baseGet = api.get.getMockImplementation()
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        applicationsReads += 1
        if (applicationsReads === 1) return Promise.resolve({ data: { applications: [] } })
        return Promise.reject({
          response: { status: 500, data: { detail: 'Applications service is down' } },
        })
      }
      return baseGet(url)
    })
    renderJobs()

    await screen.findByText('React Developer')
    await userEvent.click(await screen.findByRole('button', { name: /easy apply/i }))
    await userEvent.click(await screen.findByRole('button', { name: /submit application/i }))

    await waitFor(() => expect(screen.getByText('Applied')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /^applied$/i })).toBeDisabled()
    expect(screen.queryByRole('button', { name: /easy apply/i })).not.toBeInTheDocument()
    // The failed re-read is still reported on the page, not hidden behind the badge.
    expect(await screen.findByText('Applications service is down')).toBeInTheDocument()
    expect(applicationsReads).toBeGreaterThanOrEqual(2)
  })

  it('reconciles the optimistic applied id once a later applications read succeeds', async () => {
    // The optimistic id is a stopgap for a failed re-read, not a permanent
    // override: a later successful read is authoritative and must be able to
    // correct the badge.
    let applicationsReads = 0
    const baseGet = api.get.getMockImplementation()
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        applicationsReads += 1
        if (applicationsReads === 1) return Promise.resolve({ data: { applications: [] } })
        if (applicationsReads === 2) {
          return Promise.reject({ response: { status: 500, data: {} } })
        }
        // The server's successful read says there is no application after all.
        return Promise.resolve({ data: { applications: [] } })
      }
      return baseGet(url)
    })
    api.post.mockRejectedValueOnce({
      response: { status: 409, data: { detail: 'You have already applied to this job' } },
    })
    renderJobs()

    await screen.findByText('React Developer')
    await userEvent.click(await screen.findByRole('button', { name: /easy apply/i }))
    await userEvent.click(await screen.findByRole('button', { name: /submit application/i }))

    // 409 + failed re-read: the badge flips optimistically.
    await waitFor(() => expect(screen.getByText('Applied')).toBeInTheDocument())
    // The failed shared read owns the banner and its Retry.
    await userEvent.click(screen.getByRole('button', { name: /^retry$/i }))

    // The successful read is the authority: it reconciles the optimistic state.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /easy apply/i })).toBeInTheDocument()
    })
    expect(screen.queryByText('Applied')).not.toBeInTheDocument()
    expect(applicationsReads).toBeGreaterThanOrEqual(3)
  })

  it('tracks application guards per job: a pending job A stays disabled while submitting', async () => {
    const jobB = { ...job, id: 12, title: 'Vue Developer' }
    const recA = { ...recommendation, match_score: 0.9 }
    const recB = {
      job: jobB,
      match_score: 0.8,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [recA, recB], more_matches: [], total: 2 } })
      }
      if (url.startsWith('/api/jobs')) {
        return Promise.resolve({ data: { jobs: [job, jobB], total: 2 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    let resolveA
    api.post.mockImplementation((url) => {
      if (url === '/api/jobs/11/apply') {
        return new Promise((resolve) => { resolveA = resolve })
      }
      return Promise.resolve({ data: {} })
    })

    renderJobs()

    const applyButtons = await screen.findAllByRole('button', { name: /easy apply/i })
    expect(applyButtons).toHaveLength(2)

    await userEvent.click(applyButtons[0])
    const dialogA = await screen.findByRole('dialog')
    await userEvent.click(within(dialogA).getByRole('button', { name: /submit application/i }))
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/jobs/11/apply', {
        job_id: 11,
        cover_letter: null,
      })
    })
    // A's request is pending: A's card button is disabled and the modal submit button is busy/aria-disabled.
    expect(applyButtons[0]).toBeDisabled()
    const submittingBtn = within(dialogA).getByRole('button', { name: /submitting/i })
    expect(submittingBtn).toHaveAttribute('aria-disabled', 'true')
    expect(submittingBtn).toHaveAttribute('aria-busy', 'true')

    await act(async () => {
      resolveA({ data: { status: 'ok' } })
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    // Job B can then be reviewed and submitted independently.
    const afterApplyButtons = await screen.findAllByRole('button', { name: /easy apply/i })
    await userEvent.click(afterApplyButtons[afterApplyButtons.length - 1])
    const dialogB = await screen.findByRole('dialog')
    await userEvent.click(within(dialogB).getByRole('button', { name: /submit application/i }))
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/jobs/12/apply', {
        job_id: 12,
        cover_letter: null,
      })
    })
    expect(api.post.mock.calls.filter(([url]) => url === '/api/jobs/11/apply')).toHaveLength(1)
  })

  it('disables the inline Re-run Recommendations trigger while a run is in flight', async () => {
    const noSkillJob = { ...job, required_skills: [] }
    const rec = {
      job: noSkillJob,
      match_score: 0.9,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url === '/api/job/11') {
        return Promise.resolve({
          data: {
            job: noSkillJob,
            employer: { company_name: 'Acme Corp', website: 'https://acme.example.com', location_city: 'Kolkata' },
          },
        })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [rec], more_matches: [], total: 1 } })
      }
      if (url.startsWith('/api/jobs')) {
        return Promise.resolve({ data: { jobs: [noSkillJob], total: 1 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    let resolvePost
    api.post.mockImplementation(() => new Promise((resolve) => { resolvePost = resolve }))

    renderJobs()
    await screen.findByText('React Developer')
    await userEvent.click(await screen.findByRole('button', { name: /^quick view$/i }))

    const rerun = await screen.findByRole('button', { name: /re-run recommendations/i })
    await userEvent.click(rerun)

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith('/api/applicant/7/generate-recommendations')
    })
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(rerun).toBeDisabled()

    // A second click while the first run is pending is swallowed by the guard.
    await userEvent.click(rerun)
    expect(api.post).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolvePost({ data: {} })
    })
  })

  it('keeps the job Details dialog visible after 500 ms under StrictMode', async () => {
    // Regression for the browser QA finding: clicking Details used to open
    // the <dialog closedby="any"> and then lose it to a close event queued by
    // useDialog's teardown during StrictMode's double-invoked effects.
    const restoreDialog = installBrowserDialog()
    try {
      const baseGet = api.get.getMockImplementation()
      api.get.mockImplementation((url) => {
        if (url === '/api/job/11') {
          return Promise.resolve({
            data: {
              job,
              employer: { company_name: 'Acme Corp', website: 'https://acme.example.com', location_city: 'Kolkata' },
            },
          })
        }
        return baseGet(url)
      })

      render(
        <StrictMode>
          <MemoryRouter>
            <JobsPage />
          </MemoryRouter>
        </StrictMode>
      )

      await screen.findByText('React Developer')
      await userEvent.click(await screen.findByRole('button', { name: /^quick view$/i }))

      const dialog = await screen.findByRole('dialog', { name: 'React Developer' })
      // Hold past the 74–364 ms window in which the stale close event arrived.
      await new Promise((resolve) => setTimeout(resolve, 500))

      expect(screen.getByRole('dialog', { name: 'React Developer' })).toBe(dialog)
      expect(dialog).toBeVisible()
      expect(within(dialog).getByText('About This Role')).toBeInTheDocument()
    } finally {
      restoreDialog()
    }
  })

  it('keeps the bypass dialog open and shows the 402 detail inline', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({
          data: {
            recommended: [recommendation],
            more_matches: [],
            cooldown_active: true,
            cooldown_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            bypass_cost: 5,
          },
        })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockRejectedValueOnce({
      response: { status: 402, data: { detail: 'No credits left for a bypass' } },
    })

    renderJobs()
    await screen.findByText('React Developer')
    await userEvent.click(await screen.findByRole('button', { name: /refresh matches/i }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/free once every 24 hours/i)).toBeInTheDocument()
    expect(dialog.textContent).not.toMatch(/multi-tiered matching pipelines|instant recomputation/i)
    await userEvent.click(within(dialog).getByRole('button', { name: /spend 5 credits/i }))

    // The failure is reported inside the dialog, not by a toast that expires
    // unseen behind the top layer. A failed paid run never closes the dialog.
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('No credits left for a bypass')
    expect(screen.getAllByText(/No credits left for a bypass/)).toHaveLength(1)
    const link = within(alert).getByRole('link', { name: 'See plans' })
    expect(link).toHaveAttribute('href', '/dashboard/upgrade')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(api.post).toHaveBeenCalledWith(
      '/api/applicant/7/generate-recommendations?bypass_cooldown=true'
    )
    await userEvent.click(link)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows a See plans link inside the insufficient-credits notice in BypassModal and closes on click', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({
          data: {
            recommended: [recommendation],
            more_matches: [],
            cooldown_active: true,
            cooldown_expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
            bypass_cost: 5,
          },
        })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 2 } })
      }
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderJobs()
    await screen.findByText('React Developer')
    await userEvent.click(await screen.findByRole('button', { name: /refresh matches/i }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Insufficient Credits')).toBeInTheDocument()
    const link = within(dialog).getByRole('link', { name: 'See plans' })
    expect(link).toHaveAttribute('href', '/dashboard/upgrade')

    await userEvent.click(link)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('shows an honest error banner when recommendation fetching fails', async () => {
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/recommendations/')) {
        return Promise.reject({ response: { status: 500, data: {} } })
      }
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      return Promise.resolve({ data: {} })
    })
    renderJobs()

    expect(await screen.findByText(/unable to fetch recommendations right now/i)).toBeInTheDocument()
    expect(screen.queryByText('React Developer')).not.toBeInTheDocument()
  })

  it('hides apply buttons for signed-in employers and shows read-only notices on cards and quick view', async () => {
    sessionStorage.setItem('_secure_user', enc({ id: 9, email: 'e@x.com', role: 'employer' }))
    renderJobs()

    expect(await screen.findByText(/you are browsing as an employer account/i)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /account status/i })).toHaveAttribute('href', '/no-portal')
    expect(screen.queryByRole('button', { name: /easy apply/i })).not.toBeInTheDocument()
    expect(screen.getByText('Student accounts only')).toBeInTheDocument()

    // Quick View stays active and shows the same read-only notice instead of Apply Now.
    await userEvent.click(screen.getByRole('button', { name: /quick view/i }))
    const fullJobLink = await screen.findByText(/^full job page$/i)
    expect(fullJobLink.closest('a')).toHaveAttribute('href', '/job/11')
    expect(screen.queryByRole('button', { name: /apply now/i, hidden: true })).not.toBeInTheDocument()
    expect(screen.getAllByText('Student accounts only').length).toBeGreaterThanOrEqual(2)
    expect(api.post).not.toHaveBeenCalled()
  })

  it('hides apply buttons for signed-in admins and shows read-only notice', async () => {
    sessionStorage.setItem('_secure_user', enc({ id: 10, email: 'a@x.com', role: 'admin' }))
    renderJobs()

    expect(await screen.findByText('Student accounts only')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /easy apply/i })).not.toBeInTheDocument()
  })

  it('never calls the student-only applications read when an anonymous visitor retries a failed listing', async () => {
    // C16: Retry used to refetch the shared applications read unconditionally.
    // With no stored user that read is disabled, but refetch() ignored the
    // flag, so a failing /api/jobs sent an unauthenticated GET to a
    // student-only endpoint — whose 401 ended the session and hard-redirected
    // the visitor to /login.
    sessionStorage.clear()
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url.startsWith('/api/jobs')) {
        return Promise.reject({ response: { status: 500, data: {} } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    renderJobs()

    expect(await screen.findByText(/unable to fetch jobs right now/i)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^retry$/i }))

    // Retry re-issues the public listing…
    await waitFor(() => {
      const publicReads = api.get.mock.calls.filter(([url]) => url.startsWith('/api/jobs'))
      expect(publicReads.length).toBeGreaterThanOrEqual(2)
    })
    // …and never the student-only applications read.
    expect(api.get.mock.calls.map(([url]) => url)).not.toContain(
      '/api/student/applications/jobs'
    )
    // No credential was created or torn down by the retry.
    expect(sessionStorage.getItem('_secure_token')).toBeNull()
  })

  it('keeps the filter toolbar sticky below the header above the scrolling job grid (opaque curtain wrapper, inner card not sticky)', async () => {
    renderJobs()

    await screen.findByText('React Developer')
    // Curtain structure: outer wrapper sticks, inner card is plain rounded
    // styling only (locate via testid; no layout engine needed —
    // asserts the Tailwind sticky contract, not computed position).
    const toolbar = screen.getByTestId('jobs-filter-toolbar')
    expect(toolbar.className).toMatch(/(^|\s)sticky(\s|$)/)
    // Header lives outside the scrollport (sibling above main.flex-1.overflow-y-auto),
    // but main carries top padding (16px mobile / 32px desktop), so plain
    // top-0 would dock below that padding and leave a strip where scrolled
    // cards stay visible. The negative offset exactly cancels main's top
    // padding (-top-4 = 16px mobile, md:-top-8 = 32px desktop): when stuck,
    // the curtain's padded opaque region slides under the header (z-30
    // covers it) and its visible edge lands flush at the header bottom.
    expect(toolbar.className).toMatch(/-top-4/)
    expect(toolbar.className).toMatch(/md:-top-8/)
    expect(toolbar.className).not.toMatch(/(^|\s)top-0(\s|$)/)
    expect(toolbar.className).not.toMatch(/top-16/)
    // Below the header (z-30) so the header always covers it.
    expect(toolbar.className).toMatch(/z-20/)
    expect(toolbar.className).not.toMatch(/z-30/)
    // Fully opaque curtain in the page background: cards sliding underneath
    // vanish before reaching the card edge. No translucency allowed.
    expect(toolbar.className).toMatch(/bg-canvas/)
    expect(toolbar.className).not.toMatch(/\/\d+/)
    // Curtain padding covers main's top padding zone above the card and adds
    // a band below it (mirrors DashboardLayout main p-margin tokens).
    expect(toolbar.className).toMatch(/pt-margin-mobile/)
    expect(toolbar.className).toMatch(/md:pt-margin-desktop/)
    expect(toolbar.className).toMatch(/pb-lg/)
    // Inner card keeps rounded styling but must NOT stick on its own — only
    // the outer curtain wrapper sticks.
    const innerCard = toolbar.querySelector('[class*="surface-card"]')
    expect(innerCard).not.toBeNull()
    expect(innerCard).not.toBe(toolbar)
    expect(innerCard.className).not.toMatch(/(^|\s)sticky(\s|$)/)
    expect(innerCard.className).toMatch(/rounded-panel/)
    // Overlays (modals, toasts, dropdowns at z-50) must stay above it.
    expect(toolbar.className).not.toMatch(/z-50/)
    // Job grid carries scroll margin so the first row never clips under the stickies.
    const grid = toolbar.parentElement.querySelector('.grid.scroll-mt-24')
    expect(grid).not.toBeNull()
  })

  it('renders the compact single-row toolbar: no card title/hint/button rows, reset is an icon-button with tooltip', async () => {
    renderJobs()

    await screen.findByText('React Developer')
    const toolbar = screen.getByTestId('jobs-filter-toolbar')

    // Removed: card title, subtitle, auto-update hint, skills field.
    // Student toolbar keeps the compact trailing actions (Saved searches picker,
    // Save search, and Reset filters) plus the expandable Eligibility strip
    // (Max Experience, Max CGPA, and Hide Applied).
    expect(screen.queryByText('Search Listings')).not.toBeInTheDocument()
    expect(screen.queryByText(/filters update automatically/i)).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText(/skills \(react, python\)/i)).not.toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Saved searches' })).toBeInTheDocument()
    expect(within(toolbar).getByRole('button', { name: 'Save search' })).toBeInTheDocument()
    expect(screen.getByLabelText(/max experience/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/max cgpa/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /hide applied/i })).toBeInTheDocument()

    // Single keyword input covers titles, companies, and skills.
    expect(screen.getByPlaceholderText(/keyword, title, company, or skills/i)).toBeInTheDocument()
    // Compact location / work-type / sort controls stay in the same row.
    expect(screen.getByPlaceholderText(/^location$/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/work type filter/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/sort jobs/i)).toBeInTheDocument()

    // Reset is a small always-visible icon-button with a tooltip; disabled
    // with no active filters and no count badge yet.
    const reset = screen.getByRole('button', { name: 'Reset filters' })
    expect(toolbar.contains(reset)).toBe(true)
    expect(reset).toBeDisabled()
    expect(reset.getAttribute('title')).toMatch(/no active filters/i)
    expect(screen.queryByTestId('filter-count-badge')).not.toBeInTheDocument()

    // "Learning Paths" is navigation, not a filter: it lives in the page
    // header row next to Refresh, outside the sticky bar.
    const learningPaths = screen.getByRole('link', { name: /learning paths/i })
    expect(toolbar.contains(learningPaths)).toBe(false)
  })

  it('matches a keyword against ex-title and ex-skill content identically to the old split fields (union)', async () => {
    const mkRec = (id, title, company, description, skills) => ({
      job: { id, title, company, location_city: 'Kolkata', work_type: 'remote', description, required_skills: skills.map((name) => ({ name })) },
      match_score: 0.8,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    })
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({
          data: {
            recommended: [
              // Title-hit job: keyword "react" matches the title (old `q`).
              mkRec(1, 'React Developer', 'Acme Corp', 'Build UIs.', ['React']),
              // Skill-only job: keyword "kubernetes" appears ONLY in
              // required_skills, never in title/company/description
              // (old `skills` field match).
              mkRec(2, 'Backend Engineer', 'Beta Ltd', 'Systems work.', ['Kubernetes']),
            ],
            more_matches: [],
            total: 2,
            recommended_count: 2,
            more_total: 0,
            more_offset: 0,
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    renderJobs()

    expect(await screen.findByText('React Developer')).toBeInTheDocument()
    expect(screen.getByText('Backend Engineer')).toBeInTheDocument()

    const keyword = screen.getByLabelText(/keyword search/i)

    // Ex-`q` behavior: title hit narrows to the React job.
    await userEvent.clear(keyword)
    await userEvent.type(keyword, 'react')
    expect(await screen.findByText('React Developer', {}, { timeout: 3000 })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByText('Backend Engineer')).not.toBeInTheDocument()
    }, { timeout: 3000 })
    // Compact active-filter indication: count badge on the reset icon.
    expect(await screen.findByTestId('filter-count-badge')).toHaveTextContent('1')

    // Ex-`skills` behavior: a keyword present ONLY in required_skills still
    // matches (union) — the old split Skills field would have matched it.
    await userEvent.clear(keyword)
    await userEvent.type(keyword, 'kubernetes')
    expect(await screen.findByText('Backend Engineer', {}, { timeout: 3000 })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByText('React Developer')).not.toBeInTheDocument()
    }, { timeout: 3000 })
    expect(screen.getByTestId('filter-count-badge')).toHaveTextContent('1')

    // Reset clears the keyword and restores both jobs.
    await userEvent.click(screen.getByRole('button', { name: 'Reset filters' }))
    expect(await screen.findByText('React Developer', {}, { timeout: 3000 })).toBeInTheDocument()
    expect(screen.getByText('Backend Engineer')).toBeInTheDocument()
    expect(screen.queryByTestId('filter-count-badge')).not.toBeInTheDocument()
  })

  it('switches between Recommended and All Jobs without spending credits and preserves Top Match enrichment', async () => {
    const extraCatalogJob = {
      id: 99,
      title: 'Platform Engineer',
      company: 'Cloud Co',
      location_city: 'Bengaluru',
      work_type: 'remote',
      min_experience_years: 1,
      min_cgpa: 7.0,
      description: 'Infra work.',
      required_skills: [{ name: 'Go' }],
    }

    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({
          data: {
            recommended: [recommendation],
            more_matches: [],
            total: 1,
            cooldown_active: true,
            cooldown_expires_at: new Date(Date.now() + 3600 * 1000).toISOString(),
            bypass_cost: 5,
          },
        })
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ data: { jobs: [job, extraCatalogJob], total: 2 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderJobs()
    expect(await screen.findByText('React Developer')).toBeInTheDocument()
    expect(screen.queryByText('Platform Engineer')).not.toBeInTheDocument()

    // Switch to All Jobs while in cooldown
    const allJobsTab = screen.getByRole('tab', { name: /all jobs/i })
    await userEvent.click(allJobsTab)

    expect(await screen.findByText('Platform Engineer')).toBeInTheDocument()
    expect(screen.getByText('React Developer')).toBeInTheDocument()
    // Top Match badge appears on the job that is in the recommendation cache, not on the unrecommended one
    expect(screen.getAllByTestId('top-match-badge')).toHaveLength(1)
    // No credits spent / no recommendation generation POST
    expect(api.post).not.toHaveBeenCalled()
  })

  it('orders Recommended jobs newest first when Sort: Recent is selected', async () => {
    const olderRec = {
      job: { ...job, id: 21, title: 'Older Role', created_at: '2026-01-01T00:00:00Z' },
      match_score: 0.95,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    }
    const newerRec = {
      job: { ...job, id: 22, title: 'Newer Role', created_at: '2026-06-01T00:00:00Z' },
      match_score: 0.70,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [olderRec, newerRec], more_matches: [], total: 2 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderJobs()
    await screen.findByText('Older Role')

    // Default relevance order: Older Role (0.95) before Newer Role (0.70)
    let headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings).toEqual(['Older Role', 'Newer Role'])

    // Switch to Sort: Recent -> Newer Role comes first
    await userEvent.selectOptions(screen.getByLabelText(/sort jobs/i), 'recent')
    headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings).toEqual(['Newer Role', 'Older Role'])
  })

  it('filters recommendations by max_experience, max_cgpa, and hide_applied and restores URL params on reload', async () => {
    const fresherApplied = {
      job: { ...job, id: 31, title: 'Applied Fresher', min_experience_years: 0, min_cgpa: null },
      match_score: 0.9,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    }
    const eligibleRole = {
      job: { ...job, id: 32, title: 'Eligible Mid', min_experience_years: 2, min_cgpa: 7.5 },
      match_score: 0.85,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    }
    const seniorHighCgpa = {
      job: { ...job, id: 33, title: 'Senior High CGPA', min_experience_years: 5, min_cgpa: 9.0 },
      match_score: 0.8,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [{ id: 1, job_id: 31, status: 'applied' }] } })
      }
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({
          data: { recommended: [fresherApplied, eligibleRole, seniorHighCgpa], more_matches: [], total: 3 },
        })
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ data: { jobs: [eligibleRole.job], total: 1 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    function LocationSpy() {
      const loc = useLocation()
      return <div data-testid="loc-search">{loc.search}</div>
    }

    render(
      <MemoryRouter
        initialEntries={[
          '/jobs?max_experience=2&max_cgpa=7.5&hide_applied=true',
        ]}
      >
        <Routes>
          <Route path="/jobs" element={<><JobsPage /><LocationSpy /></>} />
        </Routes>
      </MemoryRouter>
    )

    // Restored from URL: only Eligible Mid matches (Applied Fresher hidden by hide_applied, Senior excluded by exp/cgpa)
    expect(await screen.findByText('Eligible Mid')).toBeInTheDocument()
    expect(screen.queryByText('Applied Fresher')).not.toBeInTheDocument()
    expect(screen.queryByText('Senior High CGPA')).not.toBeInTheDocument()
    expect(screen.getByLabelText(/max experience/i)).toHaveValue('2')
    expect(screen.getByLabelText(/max cgpa/i)).toHaveValue('7.5')
    expect(screen.getByRole('button', { name: /hide applied/i })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('filter-count-badge')).toHaveTextContent('3')

    // Switch to All Jobs and then Reset filters: clears filter params while keeping view=all
    await userEvent.click(screen.getByRole('tab', { name: /all jobs/i }))
    await waitFor(() => {
      expect(screen.getByTestId('loc-search').textContent).toContain('view=all')
    })

    await userEvent.click(screen.getByRole('button', { name: 'Reset filters' }))
    await waitFor(() => {
      expect(screen.getByTestId('loc-search').textContent).toBe('?view=all')
    })
    expect(screen.getByRole('tab', { name: /all jobs/i })).toHaveAttribute('aria-selected', 'true')
  })

  it('renders employer identity, website link, and student next-step links in the quick-view modal and splits card actions', async () => {
    const baseGet = api.get.getMockImplementation()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/11') {
        return Promise.resolve({
          data: {
            job: { ...job, company: 'Acme Corp' },
            employer: {
              company_name: 'Acme Corp',
              website: 'https://acme.example.com',
              location_city: 'Kolkata',
            },
          },
        })
      }
      return baseGet(url)
    })

    renderJobs()
    await screen.findByText('React Developer')

    // Every card exposes a direct anchor link to /job/:jobId via the job title for students too.
    const cardLink = screen.getByRole('link', { name: 'React Developer' })
    expect(cardLink).toHaveAttribute('href', '/job/11')

    await userEvent.click(screen.getByRole('button', { name: /^quick view$/i }))

    const dialog = await screen.findByRole('dialog', { name: 'React Developer' })
    expect(within(dialog).getByText('Acme Corp')).toBeInTheDocument()

    const websiteLink = within(dialog).getByRole('link', { name: /company website/i })
    expect(websiteLink).toHaveAttribute('href', 'https://acme.example.com')
    expect(websiteLink).toHaveAttribute('target', '_blank')

    const interviewLink = within(dialog).getByRole('link', { name: /practice interview for this role/i })
    expect(interviewLink).toHaveAttribute('href', '/dashboard/interview?job=11')

    const bodyFullPageLink = within(dialog).getByRole('link', { name: /view full job page/i })
    expect(bodyFullPageLink).toHaveAttribute('href', '/job/11')

    const footerFullPageLink = within(dialog).getByRole('link', { name: /^full job page$/i })
    expect(footerFullPageLink).toHaveAttribute('href', '/job/11')
  })

  it('hides interview practice for visitors while still showing company name, skills, and full-page links', async () => {
    sessionStorage.clear()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/11') {
        return Promise.resolve({
          data: {
            job: { ...job, company: undefined },
            employer: { company_name: 'Acme Corp', website: null, location_city: 'Kolkata' },
          },
        })
      }
      if (url.startsWith('/api/jobs')) {
        return Promise.resolve({ data: { jobs: [job], total: 1 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderJobs()
    await screen.findByText('React Developer')

    expect(screen.getByRole('link', { name: 'React Developer' })).toHaveAttribute('href', '/job/11')

    await userEvent.click(screen.getByRole('button', { name: /^quick view$/i }))
    const dialog = await screen.findByRole('dialog', { name: 'React Developer' })

    expect(within(dialog).getByText('Acme Corp')).toBeInTheDocument()
    expect(within(dialog).queryByRole('link', { name: /company website/i })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('link', { name: /practice interview for this role/i })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: /view full job page/i })).toHaveAttribute('href', '/job/11')
    expect(within(dialog).getByRole('link', { name: /^full job page$/i })).toHaveAttribute('href', '/job/11')
    expect(within(dialog).getByText('Key Skills')).toBeInTheDocument()
    expect(within(dialog).getByText('React')).toBeInTheDocument()
  })

  it('falls back to the list item payload when GET /api/job/:id fails', async () => {
    const baseGet = api.get.getMockImplementation()
    api.get.mockImplementation((url) => {
      if (url === '/api/job/11') {
        return Promise.reject(new Error('network down'))
      }
      return baseGet(url)
    })

    renderJobs()
    await screen.findByText('React Developer')
    await userEvent.click(screen.getByRole('button', { name: /^quick view$/i }))

    const dialog = await screen.findByRole('dialog', { name: 'React Developer' })
    expect(within(dialog).getByText('Acme Corp')).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: /view full job page/i })).toHaveAttribute('href', '/job/11')
  })

  it('does not re-render unchanged JobCard rows while typing before the debounce delay', async () => {
    const mkRec = (id, title, company, description, skills) => ({
      job: {
        id,
        title,
        company,
        location_city: 'Kolkata',
        work_type: 'remote',
        description,
        required_skills: skills.map((name) => ({ name })),
      },
      match_score: 0.85,
      scoring_breakdown: { skills_breakdown: { matched_skills: [], partial_matches: [] } },
    })

    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: {
            skills: ['React', 'TypeScript', 'Kubernetes'],
            personal_info: { location: 'Kolkata, India' },
          },
        })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({
          data: {
            recommended: [
              mkRec(1, 'React Developer', 'Acme Corp', 'Build **React** UIs.', ['React', 'TypeScript']),
              mkRec(2, 'Backend Engineer', 'Beta Ltd', 'Build **Go** services.', ['Kubernetes']),
            ],
            more_matches: [],
            total: 2,
            recommended_count: 2,
            more_total: 0,
            more_offset: 0,
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const skillMatchSpy = vi.spyOn(skillMatch, 'checkSkillMatch')
    renderJobs()

    expect(await screen.findByText('React Developer')).toBeInTheDocument()
    expect(screen.getByText('Backend Engineer')).toBeInTheDocument()
    await waitFor(() => {
      expect(skillMatchSpy).toHaveBeenCalled()
    })
    skillMatchSpy.mockClear()

    const keyword = screen.getByLabelText(/keyword search/i)
    for (const partial of ['r', 're', 'rea', 'reac', 'react']) {
      fireEvent.change(keyword, { target: { value: partial } })
    }

    // Input value and filter badge update immediately.
    expect(keyword).toHaveValue('react')
    expect(screen.getByTestId('filter-count-badge')).toHaveTextContent('1')
    // Before the 500 ms debounce window elapses, unchanged JobCard rows do not re-render.
    expect(screen.getByText('Backend Engineer')).toBeInTheDocument()
    expect(skillMatchSpy).not.toHaveBeenCalled()

    // After the debounce delay, recommendations filter to the matching job.
    await waitFor(() => {
      expect(screen.queryByText('Backend Engineer')).not.toBeInTheDocument()
    }, { timeout: 3000 })
    expect(screen.getByText('React Developer')).toBeInTheDocument()
  })

  it('renders plain-language match factor progress bars in the Job Details modal and highlights JobCard fit chips', async () => {
    const detailedJob = {
      ...job,
      min_experience_years: 3,
      min_cgpa: 6.8,
      required_skills: [{ name: 'React' }, { name: 'SQL' }],
    }
    const detailedRec = {
      ...recommendation,
      job: detailedJob,
      experience_met: true,
      academic_met: true,
      matched_skills: ['React'],
      partial_skills: [],
    }
    const baseGet = api.get.getMockImplementation()
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [detailedRec], more_matches: [] } })
      }
      if (url === '/api/job/11') {
        return Promise.resolve({ data: { job: detailedJob } })
      }
      return baseGet(url)
    })

    renderJobs()

    // Plain-language header subtitle, no engineering jargon.
    expect(
      await screen.findByText('Personalized job matches ranked by your skills, experience, and preferences.')
    ).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/algorithmic suitability/i)

    // JobCard highlights experience, CGPA, and matched skills using structured flags.
    const expChip = screen.getByText('3+ years').closest('div')
    const cgpaChip = screen.getByText('CGPA 6.8+').closest('div')
    expect(expChip.className).toContain('text-success-ink')
    expect(cgpaChip.className).toContain('text-success-ink')

    await userEvent.click(screen.getByRole('button', { name: /^quick view$/i }))
    const dialog = await screen.findByRole('dialog', { name: 'React Developer' })

    expect(within(dialog).getByText('Skills Match')).toBeInTheDocument()
    expect(within(dialog).getByText('82% · Strong')).toBeInTheDocument()
    expect(within(dialog).getByText('Matches React on your profile.')).toBeInTheDocument()
    expect(within(dialog).getByText('Location Fit')).toBeInTheDocument()
    expect(within(dialog).getByText('100% · Exact')).toBeInTheDocument()
    expect(within(dialog).getByText('Experience Fit')).toBeInTheDocument()
    expect(within(dialog).getByText('90% · Strong')).toBeInTheDocument()
    expect(within(dialog).getByText('Academic Fit')).toBeInTheDocument()
    expect(within(dialog).getByText('100% · Met')).toBeInTheDocument()
    expect(within(dialog).getAllByRole('progressbar')).toHaveLength(4)

    // No raw ML debug keys or 0-1 decimals appear in the modal.
    expect(dialog.textContent).not.toMatch(/tfidf|doc similarity|semantic understanding|0\.82/i)
  })

  describe('needsResume fallback and inline resume upload', () => {
    function seedNewStudentWithoutResume() {
      sessionStorage.clear()
      sessionStorage.setItem('_secure_user', enc({ id: 5, email: 'new@x.com', role: 'student' }))
      sessionStorage.setItem('_secure_token', enc('tok'))
      sessionStorage.setItem('_secure_login_time', enc(Date.now()))
    }

    it('falls back to public jobs with an inline onboarding banner and hides recommendation-only controls when applicant returns 404', async () => {
      seedNewStudentWithoutResume()
      api.get.mockImplementation((url) => {
        if (url === '/api/student/applications/jobs') {
          return Promise.resolve({ data: { applications: [] } })
        }
        if (url === '/api/student/applicant') {
          return Promise.reject({
            response: { status: 404, data: { detail: 'Applicant profile not found. Please upload your resume.' } },
          })
        }
        if (url === '/api/student/profile') {
          return Promise.resolve({ data: { skills: [], personal_info: {} } })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        if (url === '/api/jobs') {
          return Promise.resolve({ data: { jobs: [job], total: 1 } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      renderJobs()

      // Public job listing loads without any error banner.
      expect(await screen.findByText('React Developer')).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^retry$/i })).not.toBeInTheDocument()

      // Header switches to public student copy with Learning Paths only.
      expect(screen.getByRole('heading', { name: 'Browse Open Roles' })).toBeInTheDocument()
      expect(screen.getByRole('link', { name: /learning paths/i })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /refresh matches/i })).not.toBeInTheDocument()

      // Inline onboarding banner renders with Upload Resume button.
      const banner = screen.getByRole('region', { name: /resume upload prompt/i })
      expect(within(banner).getByRole('button', { name: /upload resume/i })).toBeInTheDocument()

      // Sort defaults to recent and omits Sort: Relevance.
      const sortSelect = screen.getByLabelText(/sort jobs/i)
      expect(sortSelect).toHaveValue('recent')
      expect(within(sortSelect).queryByRole('option', { name: /relevance/i })).not.toBeInTheDocument()

      // GET /api/jobs was requested with sort=recent.
      const jobsCall = api.get.mock.calls.find(([url]) => url === '/api/jobs')
      expect(jobsCall[1]?.params?.sort).toBe('recent')
    })

    it('opens the inline resume upload modal from the banner, Easy Apply on a card, and Apply Now in the details modal without posting /apply', async () => {
      seedNewStudentWithoutResume()
      api.get.mockImplementation((url) => {
        if (url === '/api/student/applications/jobs') {
          return Promise.resolve({ data: { applications: [] } })
        }
        if (url === '/api/student/applicant') {
          return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
        }
        if (url === '/api/student/profile') {
          return Promise.resolve({ data: { skills: [], personal_info: {} } })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        if (url === '/api/jobs') {
          return Promise.resolve({ data: { jobs: [job], total: 1 } })
        }
        if (url === '/api/job/11') {
          return Promise.resolve({ data: { job } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      renderJobs()
      await screen.findByText('React Developer')

      // 1. Clicking Upload Resume in the banner opens the modal.
      await userEvent.click(screen.getByRole('button', { name: /upload resume/i }))
      expect(await screen.findByRole('dialog', { name: 'Upload Resume' })).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: /close/i }))

      // 2. Clicking Easy Apply on a card opens the upload modal instead of POST /apply.
      await userEvent.click(screen.getByRole('button', { name: /easy apply/i }))
      expect(await screen.findByRole('dialog', { name: 'Upload Resume' })).toBeInTheDocument()
      expect(api.post).not.toHaveBeenCalled()
      await userEvent.click(screen.getByRole('button', { name: /close/i }))

      // 3. Clicking Apply Now inside the job details modal also opens the upload modal.
      await userEvent.click(screen.getByRole('button', { name: /^quick view$/i }))
      const detailsDialog = await screen.findByRole('dialog', { name: 'React Developer' })
      await userEvent.click(within(detailsDialog).getByRole('button', { name: /apply now/i }))
      expect(await screen.findByRole('dialog', { name: 'Upload Resume' })).toBeInTheDocument()
      expect(api.post).not.toHaveBeenCalled()
    })

    it('transitions automatically from needsResume public listings to personalized recommendations after resume upload completes', async () => {
      seedNewStudentWithoutResume()
      let hasResume = false
      const personalizedJob = {
        ...job,
        id: 22,
        title: 'Personalized Staff Engineer',
        company: 'MatchCorp',
      }
      const personalizedRec = {
        job: personalizedJob,
        match_score: 0.94,
        scoring_breakdown: { skills_breakdown: { matched_skills: ['React'], partial_matches: [] } },
      }

      api.get.mockImplementation((url) => {
        if (url === '/api/student/applications/jobs') {
          return Promise.resolve({ data: { applications: [] } })
        }
        if (url === '/api/student/applicant') {
          if (!hasResume) {
            return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
          }
          return Promise.resolve({ data: { id: 42, location_city: 'kolkata' } })
        }
        if (url.startsWith('/api/student/profile')) {
          if (!hasResume) {
            return Promise.resolve({ data: { skills: [], personal_info: {} } })
          }
          return Promise.resolve({
            data: {
              applicant_id: 'app_1234',
              skills: [{ name: 'React' }],
              personal_info: { name: 'New Student', location: 'Kolkata, India' },
            },
          })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        if (url === '/api/jobs') {
          // The unified server catalog reflects the newly unlocked personalized listing.
          return Promise.resolve({ data: { jobs: [hasResume ? personalizedJob : job], total: 1 } })
        }
        if (url.startsWith('/api/recommendations/42')) {
          return Promise.resolve({ data: { recommended: [personalizedRec], more_matches: [], total: 1 } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      api.post.mockImplementation((url) => {
        if (url === '/api/upload/resume') {
          return Promise.resolve({ data: { ok: true, applicant_id: 'app_1234' } })
        }
        if (url === '/parse/app_1234') {
          hasResume = true
          return Promise.resolve({ data: { ok: true, status: 'completed' } })
        }
        return Promise.reject(new Error(`unexpected POST ${url}`))
      })

      renderJobs()

      // Starts in needsResume public browse mode.
      expect(await screen.findByText('React Developer')).toBeInTheDocument()
      expect(screen.getByRole('region', { name: /resume upload prompt/i })).toBeInTheDocument()

      // Open upload modal, select a PDF, and submit.
      await userEvent.click(screen.getByRole('button', { name: /upload resume/i }))
      const uploadDialog = await screen.findByRole('dialog', { name: 'Upload Resume' })
      const fileInput = within(uploadDialog).getByLabelText(/resume file/i)
      const file = new File(['resume content'], 'resume.pdf', { type: 'application/pdf' })
      await userEvent.upload(fileInput, file)
      await userEvent.click(within(uploadDialog).getByRole('button', { name: /upload & process/i }))

      // Modal closes, banner disappears, and personalized recommendations appear automatically.
      expect(await screen.findByText('Personalized Staff Engineer')).toBeInTheDocument()
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: 'Upload Resume' })).not.toBeInTheDocument()
      })
      expect(screen.queryByRole('region', { name: /resume upload prompt/i })).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { name: 'Recommended Match Roles' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /refresh matches/i })).toBeInTheDocument()
    })

    it('renders accessible FormField labels in the Upload Resume modal and links + focuses missing-file errors', async () => {
      seedNewStudentWithoutResume()
      api.get.mockImplementation((url) => {
        if (url === '/api/student/applications/jobs') {
          return Promise.resolve({ data: { applications: [] } })
        }
        if (url === '/api/student/applicant') {
          return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
        }
        if (url === '/api/student/profile') {
          return Promise.resolve({ data: { skills: [], personal_info: {} } })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        if (url === '/api/jobs') {
          return Promise.resolve({ data: { jobs: [job], total: 1 } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      renderJobs()
      expect(await screen.findByText('React Developer')).toBeInTheDocument()

      await userEvent.click(screen.getByRole('button', { name: /upload resume/i }))
      const uploadDialog = await screen.findByRole('dialog', { name: 'Upload Resume' })

      const locationInput = within(uploadDialog).getByLabelText('Preferred Location')
      expect(locationInput).toHaveAttribute('name', 'location')
      expect(within(uploadDialog).queryByLabelText('JEE Rank (Optional)')).not.toBeInTheDocument()

      const fileInput = within(uploadDialog).getByLabelText(/resume file/i)
      expect(fileInput).toHaveAttribute('id', 'jobs-resume-file')
      expect(fileInput).toHaveAttribute('aria-invalid', 'false')
      expect(fileInput).not.toHaveAttribute('aria-describedby')

      await userEvent.click(within(uploadDialog).getByRole('button', { name: /upload & process/i }))

      const alert = within(uploadDialog).getByRole('alert')
      expect(alert).toHaveAttribute('id', 'jobs-resume-file-error')
      expect(alert).toHaveTextContent('Please select a resume file')
      expect(fileInput).toHaveAttribute('aria-invalid', 'true')
      expect(fileInput).toHaveAttribute('aria-describedby', 'jobs-resume-file-error')
      expect(fileInput).toHaveFocus()
    })

    it('closes the upload modal and shows a confirmation toast with View in Library action on library-only save', async () => {
      seedNewStudentWithoutResume()
      api.get.mockImplementation((url) => {
        if (url === '/api/student/applications/jobs') {
          return Promise.resolve({ data: { applications: [] } })
        }
        if (url === '/api/student/applicant') {
          return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
        }
        if (url === '/api/student/profile') {
          return Promise.resolve({ data: { skills: [], personal_info: {} } })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        if (url === '/api/jobs') {
          return Promise.resolve({ data: { jobs: [job], total: 1 } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      api.post.mockImplementation((url) => {
        if (url === '/api/upload/resume') {
          return Promise.resolve({
            data: {
              ok: true,
              applicant_id: 'app_1234',
              upload_id: 42,
              profile_synced: false,
            },
          })
        }
        return Promise.reject(new Error(`unexpected POST ${url}`))
      })

      let latestLocation = null
      function ProfileDestination() {
        latestLocation = useLocation()
        return <div>Student Profile Destination</div>
      }

      render(
        <MemoryRouter initialEntries={['/jobs']}>
          <Routes>
            <Route path="/jobs" element={<JobsPage />} />
            <Route path="/student/profile" element={<ProfileDestination />} />
          </Routes>
        </MemoryRouter>
      )

      expect(await screen.findByText('React Developer')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: /upload resume/i }))
      const uploadDialog = await screen.findByRole('dialog', { name: 'Upload Resume' })

      const fileInput = within(uploadDialog).getByLabelText(/resume file/i)
      await userEvent.upload(fileInput, new File(['resume'], 'tailored_cv.pdf', { type: 'application/pdf' }))
      await userEvent.click(within(uploadDialog).getByRole('button', { name: /upload & process/i }))

      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: 'Upload Resume' })).not.toBeInTheDocument()
      })

      expect(
        await screen.findByText('Resume added to your library. Your master profile was not modified.')
      ).toBeInTheDocument()
      fireEvent.click(screen.getByText('View in Library').closest('button'))
      expect(await screen.findByText('Student Profile Destination')).toBeInTheDocument()
      expect(latestLocation?.pathname).toBe('/student/profile')
      expect(latestLocation?.hash).toBe('#resume')
    })

    it('omits filter copy and Clear All Filters when zero jobs exist with no active filters, and shows Clear All Filters when filters are active', async () => {
      seedNewStudentWithoutResume()
      api.get.mockImplementation((url, config) => {
        if (url === '/api/student/applications/jobs') {
          return Promise.resolve({ data: { applications: [] } })
        }
        if (url === '/api/student/applicant') {
          return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
        }
        if (url === '/api/student/profile') {
          return Promise.resolve({ data: { skills: [], personal_info: {} } })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        if (url === '/api/jobs') {
          const q = config?.params?.q || ''
          return Promise.resolve({
            data: { jobs: q ? [] : [], total: 0 },
          })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      renderJobs()

      // Zero active filters -> honest empty state with no filter mention or Clear All Filters button.
      expect(await screen.findByText('No open jobs available right now')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /clear all filters/i })).not.toBeInTheDocument()
      expect(screen.queryByText(/adjusting your filters/i)).not.toBeInTheDocument()

      // Activate a filter -> shows Clear All Filters and clicking it resets filters.
      const keyword = screen.getByLabelText(/keyword search/i)
      await userEvent.type(keyword, 'rust')
      const clearBtn = await screen.findByRole('button', { name: /clear all filters/i }, { timeout: 3000 })
      expect(screen.getByText(/adjusting your filters/i)).toBeInTheDocument()

      await userEvent.click(clearBtn)
      expect(keyword).toHaveValue('')
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: /clear all filters/i })).not.toBeInTheDocument()
      })
    })

    it('still displays ErrorNotice with a working Retry button on a 500 error from /api/student/applicant or /api/jobs', async () => {
      seedNewStudentWithoutResume()
      let applicantAttempts = 0
      api.get.mockImplementation((url) => {
        if (url === '/api/student/applications/jobs') {
          return Promise.resolve({ data: { applications: [] } })
        }
        if (url === '/api/student/applicant') {
          applicantAttempts += 1
          if (applicantAttempts === 1) {
            return Promise.reject({ response: { status: 500, data: { detail: 'Applicant service unavailable' } } })
          }
          return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
        }
        if (url === '/api/student/profile') {
          return Promise.resolve({ data: { skills: [], personal_info: {} } })
        }
        if (url === '/api/credits/balance') {
          return Promise.resolve({ data: { current_credits: 50 } })
        }
        if (url === '/api/jobs') {
          return Promise.reject({ response: { status: 500, data: { detail: 'Jobs service unavailable' } } })
        }
        return Promise.reject(new Error(`unexpected GET ${url}`))
      })

      renderJobs()

      // 500 on /api/student/applicant surfaces ErrorNotice with Retry.
      expect(await screen.findByText('Applicant service unavailable')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: /^retry$/i }))

      // After retry returns 404 -> falls back to /api/jobs, whose 500 also surfaces ErrorNotice with Retry.
      expect(await screen.findByText('Jobs service unavailable')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: /^retry$/i }))
      await waitFor(() => {
        expect(api.get.mock.calls.filter(([url]) => url === '/api/jobs').length).toBeGreaterThanOrEqual(2)
      })
    })
  })

  it('saves and unsaves a job optimistically, updates Saved count, and filters via Saved tab', async () => {
    api.patch.mockResolvedValueOnce({
      data: { job_id: 11, is_saved: true, status: 'recommended', is_dismissed: false, saved_count: 1 },
    })
    renderJobs()

    expect(await screen.findByText('React Developer')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /saved \(0\)/i })).toBeInTheDocument()

    const saveBtn = screen.getByRole('button', { name: /^save job$/i })
    await userEvent.click(saveBtn)

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/recommendations/7/jobs/11/save',
        { is_saved: true }
      )
    })
    expect(screen.getByRole('tab', { name: /saved \(1\)/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /remove from saved jobs/i })).toHaveAttribute('aria-pressed', 'true')

    // Switching to Saved tab queries with saved_only=true
    await userEvent.click(screen.getByRole('tab', { name: /saved \(1\)/i }))
    await waitFor(() => {
      const savedCall = api.get.mock.calls.find(([url]) => url.includes('saved_only=true'))
      expect(savedCall).toBeTruthy()
    })
  })

  it('wires FilterBar saved recommendations tabs with roving tabIndex, arrow keys, and linked job results tabpanel', async () => {
    const user = userEvent.setup()
    renderJobs()

    expect(await screen.findByText('React Developer')).toBeInTheDocument()

    expect(screen.getByRole('tablist', { name: 'Filter saved recommendations' })).toBeInTheDocument()
    const allTab = screen.getByRole('tab', { name: 'All Matches' })
    const savedTab = screen.getByRole('tab', { name: /saved \(0\)/i })

    expect(allTab).toHaveAttribute('aria-selected', 'true')
    expect(allTab).toHaveAttribute('tabindex', '0')
    expect(allTab).toHaveAttribute('aria-controls', 'jobs-results-panel')
    expect(savedTab).toHaveAttribute('aria-selected', 'false')
    expect(savedTab).toHaveAttribute('tabindex', '-1')
    expect(savedTab).toHaveAttribute('aria-controls', 'jobs-results-panel')

    const panel = screen.getByRole('tabpanel')
    expect(panel).toHaveAttribute('id', 'jobs-results-panel')
    expect(panel).toHaveAttribute('aria-labelledby', allTab.getAttribute('id'))

    allTab.focus()
    await user.keyboard('{ArrowRight}')
    expect(savedTab).toHaveFocus()
    expect(savedTab).toHaveAttribute('aria-selected', 'true')
    expect(savedTab).toHaveAttribute('tabindex', '0')
    expect(allTab).toHaveAttribute('tabindex', '-1')
    expect(panel).toHaveAttribute('aria-labelledby', savedTab.getAttribute('id'))

    await user.keyboard('{Home}')
    expect(allTab).toHaveFocus()
    expect(allTab).toHaveAttribute('aria-selected', 'true')
    expect(panel).toHaveAttribute('aria-labelledby', allTab.getAttribute('id'))

    await user.keyboard('{End}')
    expect(savedTab).toHaveFocus()
    expect(savedTab).toHaveAttribute('aria-selected', 'true')

    await user.keyboard('{ArrowLeft}')
    expect(allTab).toHaveFocus()
    expect(allTab).toHaveAttribute('aria-selected', 'true')
  })

  it('dismisses a job optimistically and restores it when Undo is clicked in the toast', async () => {
    api.patch
      .mockResolvedValueOnce({
        data: { job_id: 11, is_saved: false, status: 'dismissed', is_dismissed: true, saved_count: 0 },
      })
      .mockResolvedValueOnce({
        data: { job_id: 11, is_saved: false, status: 'recommended', is_dismissed: false, saved_count: 0 },
      })

    renderJobs()
    expect(await screen.findByText('React Developer')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /dismiss recommendation/i }))

    await waitFor(() => {
      expect(screen.queryByText('React Developer')).not.toBeInTheDocument()
    })
    expect(api.patch).toHaveBeenCalledWith(
      '/api/recommendations/7/jobs/11/dismiss',
      { dismissed: true }
    )

    const undoBtn = await screen.findByRole('button', { name: /^undo$/i, hidden: true })
    await userEvent.click(undoBtn)

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/recommendations/7/jobs/11/dismiss',
        { dismissed: false }
      )
    })
    expect(await screen.findByText('React Developer')).toBeInTheDocument()
  })

  it('rolls back optimistic save when the API call fails', async () => {
    api.patch.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Save failed' } },
    })

    renderJobs()
    expect(await screen.findByText('React Developer')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /^save job$/i }))

    expect(await screen.findByText('Save failed')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /saved \(0\)/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^save job$/i })).toHaveAttribute('aria-pressed', 'false')
  })

  it('sorts merged recommended and more_matches across the 20-item boundary for Sort: Recent and Sort: A-Z', async () => {
    const mkRec = (id, title, score, createdAt) => ({
      job: {
        id,
        title,
        company: `Company ${id}`,
        location_city: 'Kolkata',
        work_type: 'remote',
        description: 'Desc.',
        required_skills: [],
        created_at: createdAt,
        expires_at: null,
      },
      match_score: score,
      match_factors: [],
      experience_met: false,
      academic_met: false,
      matched_skills: [],
      partial_skills: [],
    })

    // 20 recommended items with older dates and mid/late titles, plus null & invalid dates
    const recommended = Array.from({ length: 20 }, (_, i) => {
      const num = i + 1
      if (num === 19) {
        return mkRec(num, `Zeta NullDate ${num}`, 0.89, null)
      }
      if (num === 20) {
        return mkRec(num, `Zeta BadDate ${num}`, 0.85, 'not-a-date')
      }
      const day = String(num).padStart(2, '0')
      return mkRec(
        num,
        `Middle Role ${String(num).padStart(2, '0')}`,
        0.95 - i * 0.005,
        `2026-01-${day}T10:00:00Z`
      )
    })

    // 4 more_matches items (indices 21-24) with newer dates and earlier alphabetical titles
    const more = [
      mkRec(101, 'Alpha Newer Role', 0.65, '2026-05-20T10:00:00Z'),
      mkRec(102, 'Beta Newest Role', 0.60, '2026-06-01T10:00:00Z'),
      mkRec(103, 'Charlie NullDate Tie', 0.72, null),
      mkRec(104, 'Delta Older Role', 0.55, '2026-01-05T10:00:00Z'),
    ]

    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({
          data: {
            recommended,
            more_matches: more,
            total: 24,
            recommended_count: 20,
            more_total: 4,
            more_offset: 0,
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderJobs()
    expect(await screen.findByText('Middle Role 01')).toBeInTheDocument()

    const sortSelect = screen.getByLabelText(/sort jobs/i)

    // Switch to Sort: Recent -> newest jobs from more_matches must bubble to the top
    await userEvent.selectOptions(sortSelect, 'recent')
    await waitFor(() => {
      const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
      expect(headings.slice(0, 3)).toEqual([
        'Beta Newest Role',
        'Alpha Newer Role',
        'Middle Role 18',
      ])
    })

    // Click "See more" to reveal all 24 items and verify null/invalid dates fall to the end
    // ordered by match_score descending (0.89 > 0.85 > 0.72).
    await userEvent.click(await screen.findByRole('button', { name: /^see more$/i }))
    await waitFor(() => {
      const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
      expect(headings).toHaveLength(24)
      expect(headings.slice(-3)).toEqual([
        'Zeta NullDate 19',
        'Zeta BadDate 20',
        'Charlie NullDate Tie',
      ])
    })

    // Switch to Sort: A-Z -> Alpha..Delta from more_matches must precede Middle Role 01..18
    await userEvent.selectOptions(sortSelect, 'title')
    await waitFor(() => {
      const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
      expect(headings.slice(0, 5)).toEqual([
        'Alpha Newer Role',
        'Beta Newest Role',
        'Charlie NullDate Tie',
        'Delta Older Role',
        'Middle Role 01',
      ])
    })
  })

  it('registers FilterBar height on an enclosing ScrollableRegion --scroll-pad-top and resets to 0px on unmount', async () => {
    const { rerender } = render(
      <MemoryRouter>
        <ScrollableRegion as="main" id="main-content" data-testid="main-scrollport">
          <JobsPage />
        </ScrollableRegion>
      </MemoryRouter>
    )

    await screen.findByText('React Developer')
    const main = screen.getByTestId('main-scrollport')
    const toolbar = screen.getByTestId('jobs-filter-toolbar')

    // Simulate desktop sticky curtain: 120px height with -32px top offset => 88px + 16px = 104px
    toolbar.style.top = '-32px'
    toolbar.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 120,
      width: 1000,
      height: 120,
      toJSON: () => ({}),
    })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(main.style.getPropertyValue('--scroll-pad-top')).toBe('104px')

    // Unmounting JobsPage resets --scroll-pad-top on #main-content to 0px
    rerender(
      <MemoryRouter>
        <ScrollableRegion as="main" id="main-content" data-testid="main-scrollport">
          <div>Other page</div>
        </ScrollableRegion>
      </MemoryRouter>
    )
    expect(main.style.getPropertyValue('--scroll-pad-top')).toBe('0px')
  })

  it('renders rounded match percentage badges with score color tiers, deduplicates Remote chips, links titles, and limits footer to two buttons', async () => {
    const remoteDuplicateJob = {
      id: 21,
      title: 'FastAPI & Vue Full Stack Engineer',
      company: 'Netflix',
      location_city: 'Remote',
      work_type: 'remote',
      min_experience_years: 2,
      min_cgpa: 6.5,
      description: 'Build studio tooling.',
      required_skills: [{ name: 'Python' }],
    }
    const emptyLocRemoteJob = {
      id: 22,
      title: 'FastAPI Web Services Engineer',
      company: 'Apple',
      location_city: '',
      work_type: 'remote',
      min_experience_years: 2,
      description: 'Build web services.',
      required_skills: [{ name: 'Python' }],
    }
    const cityRemoteJob = {
      id: 23,
      title: 'Platform Engineer',
      company: 'Stripe',
      location_city: 'Hyderabad',
      work_type: 'remote',
      description: 'Build payments.',
      required_skills: [{ name: 'Go' }],
    }
    const noScoreJob = {
      id: 24,
      title: 'Unscored Role',
      company: 'NoScore Inc',
      location_city: 'Pune',
      work_type: 'onsite',
      description: 'General role.',
      required_skills: [],
    }

    const recs = [
      { job: remoteDuplicateJob, match_score: 0.924, experience_met: true, academic_met: true, matched_skills: ['Python'], partial_skills: [] },
      { job: emptyLocRemoteJob, match_score: 87.6, experience_met: true, academic_met: false, matched_skills: ['Python'], partial_skills: [] },
      { job: cityRemoteJob, match_score: 68.2, experience_met: false, academic_met: false, matched_skills: [], partial_skills: [] },
      { job: noScoreJob, match_score: null, experience_met: false, academic_met: false, matched_skills: [], partial_skills: [] },
    ]

    const baseGet = api.get.getMockImplementation()
    api.get.mockImplementation((url) => {
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({
          data: {
            recommended: recs,
            more_matches: [],
            cooldown_active: true,
            cooldown_expires_at: new Date(Date.now() + 3600_000).toISOString(),
            bypass_cost: 5,
          },
        })
      }
      return baseGet(url)
    })

    renderJobs()

    // 1. Match percentage badges and color tiers (>=90 success, >=75 primary, <75 warning)
    const highBadge = await screen.findByText('92% Match')
    expect(highBadge.className).toContain('text-success-ink')
    const midBadge = screen.getByText('88% Match')
    expect(midBadge.className).toContain('text-primary-700')
    const lowBadge = screen.getByText('68% Match')
    expect(lowBadge.className).toContain('text-warning-ink')

    // Missing score must never fabricate a percentage
    const unscoredCard = screen.getByRole('link', { name: 'Unscored Role' }).closest('.surface-card')
    expect(within(unscoredCard).queryByText(/% Match/i)).not.toBeInTheDocument()

    // 2. Deduplicated Remote chip for location_city='Remote' and location_city=''
    const netflixCard = screen.getByRole('link', { name: 'FastAPI & Vue Full Stack Engineer' }).closest('.surface-card')
    expect(within(netflixCard).getAllByText(/^remote$/i)).toHaveLength(1)
    expect(within(netflixCard).getByText(/^remote$/i).closest('div').className).toContain('text-success-ink')

    const appleCard = screen.getByRole('link', { name: 'FastAPI Web Services Engineer' }).closest('.surface-card')
    expect(within(appleCard).getAllByText(/^remote$/i)).toHaveLength(1)

    // Distinct city + remote work_type keeps both chips
    const stripeCard = screen.getByRole('link', { name: 'Platform Engineer' }).closest('.surface-card')
    expect(within(stripeCard).getByText('Hyderabad')).toBeInTheDocument()
    expect(within(stripeCard).getAllByText(/^remote$/i)).toHaveLength(1)

    // 3. Card title links to /job/:id and footer has only Quick View + Easy Apply (no third link)
    expect(screen.getByRole('link', { name: 'FastAPI & Vue Full Stack Engineer' })).toHaveAttribute('href', '/job/21')
    expect(screen.queryByText(/view full job details/i)).not.toBeInTheDocument()
    expect(within(netflixCard).getByRole('button', { name: /^quick view$/i })).toBeInTheDocument()
    expect(within(netflixCard).getByRole('button', { name: /easy apply/i })).toBeInTheDocument()

    // 4. Cooldown-locked Refresh Matches (5 credits) uses secondary button styling
    const refreshBtn = screen.getByRole('button', { name: /refresh matches \(5 credits\)/i })
    expect(refreshBtn.className).toContain('app-btn-secondary')
    expect(refreshBtn.className).not.toContain('app-btn-primary')
  })

  it('ignores external applications with null job_id when computing appliedJobIds', async () => {
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: {
            applications: [
              { application_id: 101, job_id: null, is_external: true, job_title: 'External Role', company: 'Stripe', status: 'applied' },
            ],
          },
        })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [recommendation], more_matches: [] } })
      }
      if (url.startsWith('/api/jobs')) {
        return Promise.resolve({ data: { jobs: [job], total: 1 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderJobs()
    expect(await screen.findByText('React Developer')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /easy apply/i })).toBeInTheDocument()
  })

  it('saves, reapplies, toggles alerts on, and deletes a student saved search', async () => {
    const restoreDialog = installBrowserDialog()
    const savedList = [
      {
        id: 10,
        name: 'Kolkata Remote',
        q: 'React',
        location: 'Kolkata',
        work_type: 'remote',
        sort: 'title',
        alerts_enabled: true,
      },
    ]
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/student/saved-searches') return Promise.resolve({ data: { saved_searches: savedList, limit: 10 } })
      if (url.startsWith('/api/recommendations/')) return Promise.resolve({ data: { recommended: [recommendation], more_matches: [] } })
      if (url.startsWith('/api/jobs')) return Promise.resolve({ data: { jobs: [job], total: 1 } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockImplementation((url, body) => {
      if (url === '/api/student/saved-searches') {
        return Promise.resolve({
          data: {
            saved_search: { id: 11, ...body },
          },
        })
      }
      return Promise.resolve({ data: {} })
    })
    api.patch.mockImplementation((url, body) => {
      if (url === '/api/student/saved-searches/10') {
        return Promise.resolve({
          data: {
            saved_search: { ...savedList[0], ...body },
          },
        })
      }
      return Promise.resolve({ data: {} })
    })
    api.delete.mockResolvedValue({ data: { deleted: true, id: 10 } })

    try {
      const user = userEvent.setup()
      renderJobs()

      await screen.findByText('React Developer')
      expect(await screen.findByTestId('saved-searches-count')).toHaveTextContent('1')

      // Open Saved searches menu and apply existing saved search
      await user.click(screen.getByRole('button', { name: 'Saved searches' }))
      const menu = screen.getByTestId('saved-searches-menu')
      await user.click(within(menu).getByRole('button', { name: /^kolkata remote/i }))

      expect(screen.getByPlaceholderText(/keyword, title, company, or skills/i)).toHaveValue('React')
      expect(screen.getByPlaceholderText(/^location$/i)).toHaveValue('Kolkata')
      expect(screen.getByLabelText(/work type filter/i)).toHaveValue('remote')
      expect(screen.getByLabelText(/sort jobs/i)).toHaveValue('title')

      // Save current search with a new name
      await user.click(screen.getByRole('button', { name: 'Save search' }))
      const dialog = await screen.findByRole('dialog', { name: /save job search/i })
      const nameInput = within(dialog).getByLabelText(/search name/i)
      await user.clear(nameInput)
      await user.type(nameInput, 'React Alert')
      await user.click(within(dialog).getByRole('button', { name: /^save search$/i }))

      await waitFor(() =>
        expect(api.post).toHaveBeenCalledWith(
          '/api/student/saved-searches',
          expect.objectContaining({
            name: 'React Alert',
            q: 'React',
            location: 'Kolkata',
            work_type: 'remote',
            sort: 'title',
            alerts_enabled: true,
          })
        )
      )
      expect(screen.getByTestId('saved-searches-count')).toHaveTextContent('2')

      // Toggle alerts off and delete the original saved search
      await user.click(screen.getByRole('button', { name: 'Saved searches' }))
      const updatedMenu = screen.getByTestId('saved-searches-menu')
      await user.click(within(updatedMenu).getByRole('button', { name: 'Disable alerts for Kolkata Remote' }))
      await waitFor(() =>
        expect(api.patch).toHaveBeenCalledWith('/api/student/saved-searches/10', { alerts_enabled: false })
      )

      await user.click(within(updatedMenu).getByRole('button', { name: 'Delete saved search Kolkata Remote' }))
      await waitFor(() =>
        expect(api.delete).toHaveBeenCalledWith('/api/student/saved-searches/10')
      )
      expect(screen.getByTestId('saved-searches-count')).toHaveTextContent('1')
    } finally {
      restoreDialog()
    }
  })

  it('shows inline modal errors on HTTP 400, 422, and network failures without queueing a toast, and clears on edit or reopen', async () => {
    const restoreDialog = installBrowserDialog()
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/student/saved-searches') return Promise.resolve({ data: { saved_searches: [], limit: 10 } })
      if (url.startsWith('/api/recommendations/')) return Promise.resolve({ data: { recommended: [recommendation], more_matches: [] } })
      if (url.startsWith('/api/jobs')) return Promise.resolve({ data: { jobs: [job], total: 1 } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    try {
      const user = userEvent.setup()
      renderJobs()

      await screen.findByText('React Developer')
      await user.click(screen.getByRole('button', { name: 'Save search' }))
      const dialog = await screen.findByRole('dialog', { name: /save job search/i })
      const nameInput = within(dialog).getByLabelText(/search name/i)
      await user.clear(nameInput)
      await user.type(nameInput, 'My Alert')

      // 1. HTTP 400 limit error renders inline inside the open modal
      const limitMessage = 'You can save at most 10 searches. Delete an existing search to add a new one.'
      api.post.mockRejectedValueOnce({
        response: { status: 400, data: { detail: limitMessage } },
      })
      await user.click(within(dialog).getByRole('button', { name: /^save search$/i }))

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(limitMessage)
      expect(screen.getByRole('dialog', { name: /save job search/i })).toBeInTheDocument()

      // Editing the search name clears the inline error
      await user.type(nameInput, ' 2')
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()

      // 2. HTTP 422 validation error renders inline inside the open modal
      api.post.mockRejectedValueOnce({
        response: {
          status: 422,
          data: { detail: [{ loc: ['body', 'name'], msg: 'Saved search name cannot be blank' }] },
        },
      })
      await user.click(within(dialog).getByRole('button', { name: /^save search$/i }))
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'name: Saved search name cannot be blank'
      )

      // Closing and reopening clears the inline error and does not reveal a deferred toast
      await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }))
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: /save job search/i })).not.toBeInTheDocument()
      )
      expect(screen.queryByText(limitMessage)).not.toBeInTheDocument()
      expect(screen.queryByText(/saved search name cannot be blank/i)).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Save search' }))
      const reopenedDialog = await screen.findByRole('dialog', { name: /save job search/i })
      expect(within(reopenedDialog).queryByRole('alert')).not.toBeInTheDocument()

      // 3. Network error renders fallback message inline
      const reopenedNameInput = within(reopenedDialog).getByLabelText(/search name/i)
      await user.clear(reopenedNameInput)
      await user.type(reopenedNameInput, 'Network Test')
      api.post.mockRejectedValueOnce(new Error('Network Error'))
      await user.click(within(reopenedDialog).getByRole('button', { name: /^save search$/i }))
      expect(await within(reopenedDialog).findByRole('alert')).toHaveTextContent('Failed to save search')
    } finally {
      restoreDialog()
    }
  })

  it('displays parsed comma-separated skills inside Filters included in the Save job search modal', async () => {
    const restoreDialog = installBrowserDialog()
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/student/saved-searches') return Promise.resolve({ data: { saved_searches: [], limit: 10 } })
      if (url.startsWith('/api/recommendations/')) return Promise.resolve({ data: { recommended: [recommendation], more_matches: [] } })
      if (url.startsWith('/api/jobs')) return Promise.resolve({ data: { jobs: [job], total: 1 } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    try {
      const user = userEvent.setup()
      renderJobs()

      await screen.findByText('React Developer')
      const keywordInput = screen.getByPlaceholderText(/keyword, title, company, or skills/i)
      await user.type(keywordInput, 'Python, React')

      await user.click(screen.getByRole('button', { name: 'Save search' }))
      const dialog = await screen.findByRole('dialog', { name: /save job search/i })

      expect(within(dialog).getByText('Skills (all required):')).toBeInTheDocument()
      const skillTags = within(dialog).getByTestId('save-search-skill-tags')
      expect(within(skillTags).getByText('Python')).toBeInTheDocument()
      expect(within(skillTags).getByText('React')).toBeInTheDocument()
      expect(within(dialog).queryByText('Keyword:')).not.toBeInTheDocument()
    } finally {
      restoreDialog()
    }
  })

  it('shows save-search failures inline inside the dialog without firing an error toast and clears on close or retry', async () => {
    const restoreDialog = installBrowserDialog()
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/student/saved-searches') return Promise.resolve({ data: { saved_searches: [], limit: 10 } })
      if (url.startsWith('/api/recommendations/')) return Promise.resolve({ data: { recommended: [recommendation], more_matches: [] } })
      if (url.startsWith('/api/jobs')) return Promise.resolve({ data: { jobs: [job], total: 1 } })
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const retryRequest = deferred()
    api.post
      .mockRejectedValueOnce({
        response: { status: 409, data: { detail: 'Saved search limit reached' } },
      })
      .mockImplementationOnce(() => retryRequest.promise)

    try {
      const user = userEvent.setup()
      renderJobs()

      await screen.findByText('React Developer')
      await user.click(screen.getByRole('button', { name: 'Save search' }))
      const dialog = await screen.findByRole('dialog', { name: /save job search/i })
      const nameInput = within(dialog).getByLabelText(/search name/i)
      await user.type(nameInput, 'Remote React')
      await user.click(within(dialog).getByRole('button', { name: /^save search$/i }))

      // Error renders inline inside the open dialog, preserves input, and does not emit an error toast.
      const alert = await within(dialog).findByRole('alert')
      expect(alert).toHaveTextContent('Saved search limit reached')
      expect(screen.getAllByRole('alert')).toHaveLength(1)
      expect(nameInput).toHaveValue('Remote React')
      // No error toast was emitted for the inline failure.
      expect(
        within(screen.getByRole('region', { name: /notifications/i })).queryByText(
          'Saved search limit reached'
        )
      ).not.toBeInTheDocument()

      // Retrying clears the inline alert immediately while the request is in flight.
      await user.click(within(dialog).getByRole('button', { name: /^save search$/i }))
      await waitFor(() => expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument())

      retryRequest.resolve({
        data: {
          saved_search: {
            id: 22,
            name: 'Remote React',
            q: null,
            location: null,
            work_type: null,
            sort: 'relevance',
            alerts_enabled: true,
          },
        },
      })
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /save job search/i })).not.toBeInTheDocument())

      // Closing the modal via Cancel after an error clears the alert on reopen.
      api.post.mockRejectedValueOnce({
        response: { status: 500, data: { detail: 'Temporary server error' } },
      })
      await user.click(screen.getByRole('button', { name: 'Save search' }))
      const reopenedDialog = await screen.findByRole('dialog', { name: /save job search/i })
      await user.type(within(reopenedDialog).getByLabelText(/search name/i), 'Frontend Roles')
      await user.click(within(reopenedDialog).getByRole('button', { name: /^save search$/i }))
      expect(await within(reopenedDialog).findByRole('alert')).toHaveTextContent('Temporary server error')

      await user.click(within(reopenedDialog).getByRole('button', { name: /^cancel$/i }))
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /save job search/i })).not.toBeInTheDocument())

      await user.click(screen.getByRole('button', { name: 'Save search' }))
      const freshDialog = await screen.findByRole('dialog', { name: /save job search/i })
      expect(within(freshDialog).queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      restoreDialog()
    }
  })

  it('hides saved-search controls for non-student sessions', async () => {
    sessionStorage.clear()
    renderJobs()

    await screen.findByText('React Developer')
    expect(screen.queryByRole('button', { name: 'Saved searches' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save search' })).not.toBeInTheDocument()
  })

  it('maintains sequential heading levels for populated job cards and empty state', async () => {
    const { container, unmount } = renderJobs()
    await screen.findByText('React Developer')
    const populatedOutline = expectSequentialHeadings(container)
    expect(populatedOutline.some((h) => h.level === 2 && h.text === 'React Developer')).toBe(true)
    unmount()

    api.get.mockImplementation((url) => {
      if (url === '/api/student/profile') return Promise.resolve({ data: { id: 1, full_name: 'Student' } })
      if (url === '/api/applicant/me') return Promise.resolve({ data: { id: 10, skills: ['React'] } })
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/saved-searches') return Promise.resolve({ data: { saved_searches: [], limit: 5 } })
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommendations: [], more_matches: [], total_more: 0, more_offset: 0 } })
      }
      if (url === '/api/jobs') return Promise.resolve({ data: [] })
      return Promise.resolve({ data: {} })
    })

    const emptyRender = renderJobs()
    await screen.findByRole('heading', { level: 2, name: /no open jobs available right now/i })
    expectSequentialHeadings(emptyRender.container)
  })

  it('maintains sequential heading levels across JobCard previews and open Quick View modal with markdown headings', async () => {
    const user = userEvent.setup()
    const markdownJob = {
      ...job,
      description: '# Role Overview\n\n## Team Context\n\n### Responsibilities\n- Build accessible UIs',
    }
    const markdownRec = { ...recommendation, job: markdownJob }
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [markdownRec], more_matches: [] } })
      }
      if (url.startsWith('/api/jobs')) return Promise.resolve({ data: { jobs: [markdownJob], total: 1 } })
      return Promise.resolve({ data: {} })
    })

    const { container } = renderJobs()
    await screen.findByRole('heading', { level: 2, name: 'React Developer' })
    const cardOutline = expectSequentialHeadings(container)
    expect(cardOutline.some((h) => h.level === 3 && h.text === 'Role Overview')).toBe(true)

    await user.click(screen.getByRole('button', { name: /quick view/i }))
    await screen.findByRole('heading', { level: 3, name: 'About This Role' })
    const dialog = container.querySelector('dialog')
    expect(dialog).not.toBeNull()
    const modalOutline = expectSequentialHeadings(dialog, { requireH1: false })
    expect(modalOutline.some((h) => h.level === 2 && h.text === 'React Developer')).toBe(true)
    expect(modalOutline.some((h) => h.level === 3 && h.text === 'About This Role')).toBe(true)
    expect(modalOutline.some((h) => h.level === 4 && h.text === 'Role Overview')).toBe(true)
    expect(modalOutline.some((h) => h.level === 4 && h.text === 'Team Context')).toBe(true)
    expect(modalOutline.some((h) => h.level === 5 && h.text === 'Responsibilities')).toBe(true)
  })

  it('maintains sequential heading levels and renders tables for external jobs in Quick View modal', async () => {
    const user = userEvent.setup()
    const externalJob = {
      ...job,
      source_type: 'external',
      apply_url: 'https://boards.greenhouse.io/acme/jobs/123',
      description: 'Role overview plain text',
      description_html:
        '<h1>About Acme</h1><h2>What You Will Do</h2><h3>Core Stack</h3><h4>Nice to Have</h4>'
        + '<table><caption>Compensation</caption><thead><tr><th scope="col">Level</th><th scope="col">Range</th></tr></thead>'
        + '<tbody><tr><th scope="row">L4</th><td>INR 35L - 45L</td></tr></tbody></table>',
    }
    const externalRec = { ...recommendation, job: externalJob }
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [externalRec], more_matches: [] } })
      }
      if (url.startsWith('/api/jobs')) return Promise.resolve({ data: { jobs: [externalJob], total: 1 } })
      return Promise.resolve({ data: {} })
    })

    const { container } = renderJobs()
    await screen.findByRole('heading', { level: 2, name: 'React Developer' })

    await user.click(screen.getByRole('button', { name: /quick view/i }))
    await screen.findByRole('heading', { level: 3, name: 'About This Role' })
    const dialog = container.querySelector('dialog')
    expect(dialog).not.toBeNull()

    const modalOutline = expectSequentialHeadings(dialog, { requireH1: false })
    expect(modalOutline.some((h) => h.level === 2 && h.text === 'React Developer')).toBe(true)
    expect(modalOutline.some((h) => h.level === 3 && h.text === 'About This Role')).toBe(true)
    expect(modalOutline.some((h) => h.level === 4 && h.text === 'About Acme')).toBe(true)
    expect(modalOutline.some((h) => h.level === 5 && h.text === 'What You Will Do')).toBe(true)
    expect(modalOutline.some((h) => h.level === 6 && h.text === 'Core Stack')).toBe(true)
    expect(modalOutline.some((h) => h.level === 6 && h.text === 'Nice to Have')).toBe(true)

    const table = dialog.querySelector('table')
    expect(table).not.toBeNull()
    expect(table.querySelector('caption')?.textContent).toBe('Compensation')
    expect(table.querySelector('th[scope="col"]')?.textContent).toBe('Level')
    expect(table.querySelector('th[scope="row"]')?.textContent).toBe('L4')
    expect(table.querySelector('td')?.textContent).toBe('INR 35L - 45L')
  })

  it('defers GET /api/student/resumes until ApplyReviewModal opens and reuses the cached list', async () => {
    const resumes = [
      { id: 10, label: 'Backend CV', is_primary: false },
      { id: 42, label: 'Primary CV', is_primary: true },
    ]
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      }
      if (url === '/api/student/resumes') {
        return Promise.resolve({ data: { resumes, max_resumes: 10 } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [recommendation], more_matches: [] } })
      }
      if (url.startsWith('/api/jobs')) {
        return Promise.resolve({ data: { jobs: [job], total: 1 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const countResumeGets = () =>
      api.get.mock.calls.filter(([url]) => url === '/api/student/resumes').length

    renderJobs()
    await screen.findByText('React Developer')
    expect(countResumeGets()).toBe(0)

    await userEvent.click(await screen.findByRole('button', { name: /easy apply/i }))
    await waitFor(() => expect(countResumeGets()).toBe(1))

    // Closing and reopening the modal within TTL reuses the cached resumes entry.
    await userEvent.click(screen.getByRole('button', { name: /cancel/i }))
    await userEvent.click(await screen.findByRole('button', { name: /easy apply/i }))
    await screen.findByRole('button', { name: /submit application/i })
    expect(countResumeGets()).toBe(1)
  })

  it('previews, saves, and reapplies experience tiers and company filters without undefined keys', async () => {
    const restoreDialog = installBrowserDialog()
    const savedList = [
      {
        id: 21,
        name: 'Acme Interns',
        q: 'React',
        location: 'Bengaluru',
        work_type: 'remote',
        experience_tiers: ['intern', 'fresher'],
        company_id: 42,
        company_name: 'Acme Corp',
        sort: 'relevance',
        alerts_enabled: true,
      },
      {
        id: 22,
        name: 'Cleared Company Search',
        q: '',
        location: '',
        work_type: '',
        experience_tiers: ['early_career'],
        company_id: null,
        company_name: null,
        sort: 'recent',
        alerts_enabled: false,
      },
    ]
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'bengaluru' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Bengaluru, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/student/saved-searches') return Promise.resolve({ data: { saved_searches: savedList, limit: 10 } })
      if (url.startsWith('/api/recommendations/')) return Promise.resolve({ data: { recommended: [recommendation], more_matches: [] } })
      if (url.startsWith('/api/jobs')) {
        return Promise.resolve({
          data: {
            jobs: [job],
            total: 1,
            facets: {
              companies: [{ id: 42, name: 'Acme Corp', count: 12 }],
              experience_tiers: { intern: 5, fresher: 7 },
            },
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockImplementation((url, body) => {
      if (url === '/api/student/saved-searches') {
        return Promise.resolve({
          data: {
            saved_search: {
              id: 23,
              ...body,
              experience_tiers: body.experience_tiers || [],
              company_name: body.company_id === 42 ? 'Acme Corp' : null,
            },
          },
        })
      }
      return Promise.resolve({ data: {} })
    })

    try {
      const user = userEvent.setup()
      renderJobs('/jobs?view=all')

      await screen.findByText('React Developer')

      // Select Intern + Fresher tiers and Acme Corp in FilterBar
      await user.click(screen.getByLabelText('Intern'))
      await user.click(screen.getByLabelText('Fresher'))
      await user.selectOptions(screen.getByLabelText('Company filter'), '42')

      // Open Save job search modal and verify preview & suggested name
      await user.click(screen.getByRole('button', { name: 'Save search' }))
      const dialog = await screen.findByRole('dialog', { name: /save job search/i })

      expect(within(dialog).getByLabelText(/search name/i)).toHaveValue('Intern, Fresher · Acme Corp')
      const tierTags = within(dialog).getByTestId('save-search-tier-tags')
      expect(within(tierTags).getByText('Intern')).toBeInTheDocument()
      expect(within(tierTags).getByText('Fresher')).toBeInTheDocument()
      expect(within(dialog).getByTestId('save-search-company')).toHaveTextContent('Acme Corp')

      // Submit and verify payload includes experience_tiers and numeric company_id
      await user.click(within(dialog).getByRole('button', { name: /^save search$/i }))
      await waitFor(() =>
        expect(api.post).toHaveBeenCalledWith(
          '/api/student/saved-searches',
          expect.objectContaining({
            name: 'Intern, Fresher · Acme Corp',
            experience_tiers: ['intern', 'fresher'],
            company_id: 42,
            alerts_enabled: true,
          })
        )
      )

      // Apply the saved search whose employer was removed (company_id: null)
      await user.click(screen.getByRole('button', { name: 'Saved searches' }))
      const menu = screen.getByTestId('saved-searches-menu')
      expect(within(menu).getByText('"React" · Bengaluru · remote · Intern, Fresher · Acme Corp')).toBeInTheDocument()
      expect(within(menu).getByText('Early Career')).toBeInTheDocument()

      await user.click(within(menu).getByRole('button', { name: /^cleared company search/i }))
      expect(screen.getByLabelText('Intern')).not.toBeChecked()
      expect(screen.getByLabelText('Early Career')).toBeChecked()
      expect(screen.getByLabelText('Company filter')).toHaveValue('')

      // Reapply Acme Interns and verify tiers + company restore cleanly
      await user.click(screen.getByRole('button', { name: 'Saved searches' }))
      await user.click(within(menu).getByRole('button', { name: /^acme interns/i }))
      expect(screen.getByPlaceholderText(/keyword, title, company, or skills/i)).toHaveValue('React')
      expect(screen.getByPlaceholderText(/^location$/i)).toHaveValue('Bengaluru')
      expect(screen.getByLabelText(/work type filter/i)).toHaveValue('remote')
      expect(screen.getByLabelText('Intern')).toBeChecked()
      expect(screen.getByLabelText('Fresher')).toBeChecked()
      expect(screen.getByLabelText('Early Career')).not.toBeChecked()
      expect(screen.getByLabelText('Company filter')).toHaveValue('42')
    } finally {
      restoreDialog()
    }
  })

  it('sends sort=relevance for personalized students, shows inline sort-status line, and switches to sort=recent via Switch to Recent', async () => {
    const scoredJobs = [
      { ...job, id: 101, title: 'Backend Engineer Intern', company: 'Stripe', match_score: 0.96, is_saved: true },
      { ...job, id: 102, title: 'Full Stack Developer', company: 'Razorpay', match_score: 0.92, is_saved: false },
      { ...job, id: 103, title: 'Unscored New Role', company: 'FreshCo', is_saved: false },
    ]
    api.get.mockImplementation((url, config) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/student/saved-searches') return Promise.resolve({ data: { saved_searches: [], limit: 10 } })
      if (url.startsWith('/api/recommendations/')) {
        // Deliberately omit job 102 from recommendationDetailsByJobId to verify
        // JobCard renders job.match_score directly from GET /api/jobs.
        return Promise.resolve({ data: { recommended: [], more_matches: [], saved_count: 1 } })
      }
      if (url === '/api/jobs') {
        const list = config?.params?.sort === 'recent' ? [...scoredJobs].reverse() : scoredJobs
        return Promise.resolve({ data: { jobs: list, total: 24, page: 1, page_size: 12 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderJobs('/jobs?view=all')

    expect(await screen.findByText('Backend Engineer Intern')).toBeInTheDocument()
    // Server-side match_score badge renders even without recommendationDetailsByJobId.
    expect(screen.getByText('96% Match')).toBeInTheDocument()
    expect(screen.getByText('92% Match')).toBeInTheDocument()

    // Initial GET /api/jobs requested sort=relevance.
    const initialJobsCall = api.get.mock.calls.find(([url]) => url === '/api/jobs')
    expect(initialJobsCall[1]?.params?.sort).toBe('relevance')

    // Inline sort-status bar displays total count and Ranked by Match Score cue.
    const statusLine = screen.getByTestId('relevance-sort-status')
    expect(statusLine).toHaveTextContent(/Showing 24 jobs · Ranked by Match Score \(unscored roles follow\)/)

    // Clicking "Switch to Recent" updates sort to recent and requests GET /api/jobs?sort=recent.
    await userEvent.click(within(statusLine).getByRole('button', { name: /switch to recent/i }))
    await waitFor(() => {
      const recentCall = api.get.mock.calls.find(
        ([url, config]) => url === '/api/jobs' && config?.params?.sort === 'recent'
      )
      expect(recentCall).toBeTruthy()
    })
    expect(screen.queryByTestId('relevance-sort-status')).not.toBeInTheDocument()
    expect(screen.getByLabelText(/sort jobs/i)).toHaveValue('recent')
  })

  it('forwards saved_only=true with sort=relevance to GET /api/jobs when Saved tab is selected', async () => {
    const savedJob = { ...job, id: 201, title: 'Saved Backend Role', match_score: 0.91, is_saved: true }
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'kolkata' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Kolkata, India' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/student/saved-searches') return Promise.resolve({ data: { saved_searches: [], limit: 10 } })
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [], more_matches: [], saved_count: 1 } })
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ data: { jobs: [savedJob], total: 1, page: 1, page_size: 12 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderJobs('/jobs?view=all')
    await screen.findByText('Saved Backend Role')

    await userEvent.click(screen.getByRole('tab', { name: /saved \(1\)/i }))
    await waitFor(() => {
      const savedJobsCall = api.get.mock.calls.find(
        ([url, config]) =>
          url === '/api/jobs' &&
          config?.params?.saved_only === true &&
          config?.params?.sort === 'relevance'
      )
      expect(savedJobsCall).toBeTruthy()
    })
    expect(screen.getByText('Saved Backend Role')).toBeInTheDocument()
  })

  it('uses sort=recent and hides the relevance sort-status line for anonymous visitors', async () => {
    sessionStorage.clear()
    api.get.mockImplementation((url) => {
      if (url === '/api/jobs') {
        return Promise.resolve({ data: { jobs: [job], total: 1, page: 1, page_size: 12 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderJobs()
    expect(await screen.findByText('React Developer')).toBeInTheDocument()

    const anonJobsCall = api.get.mock.calls.find(([url]) => url === '/api/jobs')
    expect(anonJobsCall[1]?.params?.sort).toBe('recent')
    expect(screen.queryByTestId('relevance-sort-status')).not.toBeInTheDocument()
  })

  it('reversibly saves and unsaves an external catalog job from Quick View via recommendations, updates Saved tab, and preserves tracker badge', async () => {
    const externalJob = {
      id: 99,
      title: 'Frontend Software Engineer',
      company: 'Stripe',
      location_city: 'Bengaluru',
      work_type: 'hybrid',
      description: 'Build Core Payments UI.',
      required_skills: [{ name: 'React' }],
      source_type: 'external',
      experience_tier: 'intern',
      apply_url: 'https://stripe.com/jobs/99',
      user_status: 'in_progress',
    }
    let serverSaved = false

    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({
          data: { applications: [{ id: 501, job_id: 99, status: 'in_progress' }] },
        })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'bengaluru' } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({ data: { personal_info: { location: 'Bengaluru, India' }, skills: ['React'] } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url === '/api/student/saved-searches') {
        return Promise.resolve({ data: { saved_searches: [], limit: 10 } })
      }
      if (url === '/api/job/99') {
        return Promise.resolve({
          data: {
            job: externalJob,
            employer: { id: 3, company_name: 'Stripe' },
            recommendation_state: { is_saved: serverSaved, is_dismissed: false, status: serverSaved ? 'recommended' : null },
          },
        })
      }
      if (url.startsWith('/api/recommendations/')) {
        const savedList = serverSaved
          ? [{ job: externalJob, match_score: 0.92, is_saved: true, status: 'recommended', match_factors: [] }]
          : []
        if (url.includes('saved_only=true')) {
          return Promise.resolve({ data: { recommended: savedList, more_matches: [], saved_count: savedList.length } })
        }
        // Initially external job is only in the catalog (/api/jobs), absent from recommendations
        return Promise.resolve({
          data: { recommended: [recommendation], more_matches: [], saved_count: serverSaved ? 1 : 0 },
        })
      }
      if (url.startsWith('/api/jobs')) {
        return Promise.resolve({ data: { jobs: [job, externalJob], total: 2 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    api.patch.mockImplementation((url, body) => {
      if (url === '/api/recommendations/7/jobs/99/save') {
        serverSaved = Boolean(body?.is_saved)
        return Promise.resolve({
          data: {
            job_id: 99,
            is_saved: serverSaved,
            status: 'recommended',
            is_dismissed: false,
            saved_count: serverSaved ? 1 : 0,
          },
        })
      }
      return Promise.reject(new Error(`unexpected PATCH ${url}`))
    })

    renderJobs('/jobs?view=all')

    expect(await screen.findByText('Frontend Software Engineer')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /saved \(0\)/i })).toBeInTheDocument()
    // Tracker status badge ("In Progress") renders separately from bookmark state
    expect(screen.getByText('In Progress')).toBeInTheDocument()

    // Open Quick View for the external job
    const externalCard = screen.getByText('Frontend Software Engineer').closest('.surface-card')
    await userEvent.click(within(externalCard).getByRole('button', { name: /quick view/i }))

    const dialog = await screen.findByRole('dialog', { name: /frontend software engineer/i })
    const quickViewSaveBtn = within(dialog).getByRole('button', { name: /^save job$/i })
    expect(quickViewSaveBtn).toHaveAttribute('aria-pressed', 'false')

    // Save from Quick View
    await userEvent.click(quickViewSaveBtn)

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/recommendations/7/jobs/99/save',
        { is_saved: true }
      )
    })
    expect(api.patch).not.toHaveBeenCalledWith('/api/jobs/99/application', expect.anything())

    const quickViewSavedBtn = await within(dialog).findByRole('button', { name: /^saved$/i })
    expect(quickViewSavedBtn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('tab', { name: /saved \(1\)/i })).toBeInTheDocument()
    // Card bookmark button stays in sync
    expect(within(externalCard).getByRole('button', { name: /remove from saved jobs/i })).toHaveAttribute('aria-pressed', 'true')
    // Application tracker badge remains intact
    expect(within(externalCard).getByText('In Progress')).toBeInTheDocument()

    // Close Quick View and switch to the Saved (1) tab
    await userEvent.click(within(dialog).getByRole('button', { name: /^close$/i }))
    await userEvent.click(screen.getByRole('tab', { name: /saved \(1\)/i }))

    expect(await screen.findByText('Frontend Software Engineer')).toBeInTheDocument()
    expect(screen.queryByText('React Developer')).not.toBeInTheDocument()

    // Reopen Quick View from Saved tab and unsave reversibly
    const savedCard = screen.getByText('Frontend Software Engineer').closest('.surface-card')
    await userEvent.click(within(savedCard).getByRole('button', { name: /quick view/i }))
    const savedDialog = await screen.findByRole('dialog', { name: /frontend software engineer/i })
    await userEvent.click(within(savedDialog).getByRole('button', { name: /^saved$/i }))

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/recommendations/7/jobs/99/save',
        { is_saved: false }
      )
    })
    expect(api.patch).not.toHaveBeenCalledWith('/api/jobs/99/application', expect.anything())
    expect(await within(savedDialog).findByRole('button', { name: /^save job$/i })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('tab', { name: /saved \(0\)/i })).toBeInTheDocument()

    await userEvent.click(within(savedDialog).getByRole('button', { name: /^close$/i }))
    expect(screen.queryByText('Frontend Software Engineer')).not.toBeInTheDocument()
  })

  it('rolls back optimistic save for an external catalog job absent from recommendations on failure', async () => {
    const externalJob = {
      id: 99,
      title: 'Frontend Software Engineer',
      company: 'Stripe',
      location_city: 'Bengaluru',
      work_type: 'hybrid',
      description: 'Build Core Payments UI.',
      required_skills: [{ name: 'React' }],
      source_type: 'external',
      apply_url: 'https://stripe.com/jobs/99',
    }
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') return Promise.resolve({ data: { id: 7, location_city: 'bengaluru' } })
      if (url === '/api/student/profile') return Promise.resolve({ data: { personal_info: { location: 'Bengaluru' } } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/student/saved-searches') return Promise.resolve({ data: { saved_searches: [], limit: 10 } })
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [recommendation], more_matches: [], saved_count: 0 } })
      }
      if (url.startsWith('/api/jobs')) {
        return Promise.resolve({ data: { jobs: [job, externalJob], total: 2 } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch.mockRejectedValueOnce({
      response: { status: 500, data: { detail: 'Bookmark service unavailable' } },
    })

    renderJobs('/jobs?view=all')
    expect(await screen.findByText('Frontend Software Engineer')).toBeInTheDocument()

    const externalCard = screen.getByText('Frontend Software Engineer').closest('.surface-card')
    await userEvent.click(within(externalCard).getByRole('button', { name: /^save job$/i }))

    expect(await screen.findByText('Bookmark service unavailable')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /saved \(0\)/i })).toBeInTheDocument()
    expect(within(externalCard).getByRole('button', { name: /^save job$/i })).toHaveAttribute('aria-pressed', 'false')
  })
})
