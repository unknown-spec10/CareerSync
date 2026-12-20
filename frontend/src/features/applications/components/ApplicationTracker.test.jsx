import { useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import ApplicationTracker, { formatInterviewDateTime, mapStatusToColumn } from './ApplicationTracker'

// Same HTTP boundary convention as the rest of the suite: the shared api
// module is mocked, never anything inside the component. The tracker is
// presentational, so these tests assert it never talks to the network itself.
vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), patch: vi.fn() },
}))

import api from '../../../shared/api/api'

const applications = [
  { id: 1, application_id: 71, job_id: 11, job_title: 'Frontend Dev', company: 'Acme', status: 'interview', applied_at: '2026-08-01' },
  { id: 2, application_id: 72, job_id: 12, job_title: 'Backend Dev', company: 'Globex', status: 'applied', applied_at: '2026-08-05' },
  { id: 3, application_id: 73, job_id: 13, job_title: 'Fullstack Dev', company: 'Initech', status: 'offered', applied_at: '2026-07-20' },
  { id: 4, application_id: 74, job_id: 14, job_title: 'Data Eng', company: 'Umbrella', status: 'rejected', applied_at: '2026-07-11' },
  { id: 5, application_id: 75, job_id: 15, job_title: 'Platform Eng', company: 'Vandelay', status: 'accepted', applied_at: '2026-06-30' },
  { id: 6, application_id: 76, job_id: 16, job_title: 'Mobile Dev', company: 'Hooli', status: 'withdrawn', applied_at: '2026-06-01' },
  { id: 7, application_id: 77, job_id: 17, job_title: 'Systems Eng', company: 'Datadog', status: 'declined', applied_at: '2026-06-15' },
]

const renderTracker = (props = {}) =>
  render(
    <MemoryRouter>
      <ApplicationTracker
        applications={applications}
        onOfferDecision={() => {}}
        onPrepareAI={() => {}}
        {...props}
      />
    </MemoryRouter>
  )

const lane = (name) => screen.getByRole('region', { name })

describe('ApplicationTracker — lane mapping', () => {
  it('maps every status the backend can store onto a lane, defaulting unknown values to Applied', () => {
    expect(mapStatusToColumn('applied')).toBe('applied')
    expect(mapStatusToColumn('reviewing')).toBe('interviewing')
    expect(mapStatusToColumn('under_review')).toBe('interviewing')
    expect(mapStatusToColumn('shortlisted')).toBe('interviewing')
    expect(mapStatusToColumn('interview')).toBe('interviewing')
    expect(mapStatusToColumn('INTERVIEWING')).toBe('interviewing')
    expect(mapStatusToColumn('offered')).toBe('offered')
    expect(mapStatusToColumn('rejected')).toBe('rejected')
    expect(mapStatusToColumn('accepted')).toBe('closed')
    expect(mapStatusToColumn('declined')).toBe('closed')
    expect(mapStatusToColumn('withdrawn')).toBe('closed')
    expect(mapStatusToColumn(undefined)).toBe('applied')
    expect(mapStatusToColumn('something_new')).toBe('applied')
  })

  it('renders five lanes and files each application under its mapped lane', () => {
    renderTracker()

    const lanes = ['Applied', 'Interviewing', 'Offered', 'Rejected', 'Closed']
    lanes.forEach((name) => expect(lane(name)).toBeInTheDocument())

    expect(within(lane('Applied')).getByText('Backend Dev')).toBeInTheDocument()
    expect(within(lane('Interviewing')).getByText('Frontend Dev')).toBeInTheDocument()
    expect(within(lane('Offered')).getByText('Fullstack Dev')).toBeInTheDocument()
    expect(within(lane('Rejected')).getByText('Data Eng')).toBeInTheDocument()
    // accepted, declined, and withdrawn all collapse into Closed
    expect(within(lane('Closed')).getByText('Platform Eng')).toBeInTheDocument()
    expect(within(lane('Closed')).getByText('Mobile Dev')).toBeInTheDocument()
    expect(within(lane('Closed')).getByText('Systems Eng')).toBeInTheDocument()
    expect(within(lane('Closed')).getByText('Offer declined')).toBeInTheDocument()

    // No card is duplicated across lanes.
    expect(screen.getAllByText('Frontend Dev')).toHaveLength(1)
    expect(screen.getAllByText('Platform Eng')).toHaveLength(1)
    expect(within(lane('Applied')).queryByText('Frontend Dev')).not.toBeInTheDocument()
    expect(within(lane('Interviewing')).queryByText('Data Eng')).not.toBeInTheDocument()
  })

  it('counts each lane from the applications it renders and keeps payload order', () => {
    const ordered = [
      { id: 1, application_id: 91, job_id: 1, job_title: 'First Role', company: 'A', status: 'applied' },
      { id: 2, application_id: 92, job_id: 2, job_title: 'Second Role', company: 'B', status: 'applied' },
    ]
    renderTracker({ applications: ordered })

    const applied = lane('Applied')
    expect(within(applied).getByText('2')).toBeInTheDocument()
    // Closed lane is empty (both rows are applied), so it shows its empty copy,
    // not a fabricated count.
    expect(within(lane('Closed')).getByText('0')).toBeInTheDocument()

    const first = within(applied).getByText('First Role')
    const second = within(applied).getByText('Second Role')
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('ApplicationTracker — empty and loading states', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows an honest empty state per lane when there are no applications', () => {
    renderTracker({ applications: [] })

    expect(within(lane('Applied')).getByText('No applications yet')).toBeInTheDocument()
    expect(within(lane('Interviewing')).getByText('No active interviews')).toBeInTheDocument()
    expect(within(lane('Offered')).getByText('No offers yet — keep going!')).toBeInTheDocument()
    expect(within(lane('Rejected')).getByText('No rejections — great!')).toBeInTheDocument()
    expect(within(lane('Closed')).getByText('Nothing accepted or withdrawn yet')).toBeInTheDocument()

    expect(lane('Applied').querySelector('h4')).toBeNull()
    // The tracker renders what it was given; fetching belongs to the page.
    expect(api.get).not.toHaveBeenCalled()
  })

  it('shows a loading state in every lane instead of empty copy', () => {
    renderTracker({ applications: [], loading: true })

    const lanes = ['Applied', 'Interviewing', 'Offered', 'Rejected', 'Closed']
    lanes.forEach((name) => {
      const region = lane(name)
      // Each lane announces that it is loading and shows an unknown count
      // rather than a fabricated 0.
      expect(region).toHaveAttribute('aria-busy', 'true')
      expect(within(region).getByText('—')).toBeInTheDocument()
      // While loading, no lane falls through to its "nothing here" copy.
      expect(within(region).queryByText('No applications yet')).not.toBeInTheDocument()
      expect(within(region).queryByText('No active interviews')).not.toBeInTheDocument()
      expect(within(region).queryByText('No offers yet — keep going!')).not.toBeInTheDocument()
      expect(within(region).queryByText('No rejections — great!')).not.toBeInTheDocument()
      expect(within(region).queryByText('Nothing accepted or withdrawn yet')).not.toBeInTheDocument()
    })
  })

  it('leaves the loaded lanes out of the busy state', () => {
    renderTracker({ applications: [] })

    const lanes = ['Applied', 'Interviewing', 'Offered', 'Rejected', 'Closed']
    lanes.forEach((name) => {
      expect(lane(name)).toHaveAttribute('aria-busy', 'false')
    })
  })
})

describe('ApplicationTracker — status-change boundary', () => {
  let onOfferDecision

  beforeEach(() => {
    vi.clearAllMocks()
    onOfferDecision = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reports Accept and Decline on an offer through the onOfferDecision callback', async () => {
    renderTracker({ onOfferDecision })

    const offered = lane('Offered')
    await userEvent.click(within(offered).getByRole('button', { name: 'Accept' }))
    expect(onOfferDecision).toHaveBeenLastCalledWith(applications[2], 'accepted')

    await userEvent.click(within(offered).getByRole('button', { name: 'Decline' }))
    expect(onOfferDecision).toHaveBeenLastCalledWith(applications[2], 'declined')

    expect(onOfferDecision).toHaveBeenCalledTimes(2)
    // The write is the page's job: the component never PATCHes by itself.
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('disables the offer actions while a status write is pending', () => {
    renderTracker({ onOfferDecision, pendingStatusIds: new Set([73]) })

    const offered = lane('Offered')
    expect(within(offered).getByRole('button', { name: 'Accept' })).toBeDisabled()
    expect(within(offered).getByRole('button', { name: 'Decline' })).toBeDisabled()
  })

  it('leaves non-offer lanes without Accept/Decline actions', () => {
    renderTracker({ onOfferDecision })

    expect(within(lane('Applied')).queryByRole('button', { name: 'Accept' })).toBeNull()
    expect(within(lane('Closed')).queryByRole('button', { name: 'Decline' })).toBeNull()
    expect(within(lane('Applied')).getByRole('link', { name: /view details/i })).toBeInTheDocument()
  })

  it('renders Withdraw on active lanes only and reports it through onWithdraw without patching', async () => {
    const onWithdraw = vi.fn()
    renderTracker({ onWithdraw })

    await userEvent.click(within(lane('Applied')).getByRole('button', { name: 'Withdraw' }))
    expect(onWithdraw).toHaveBeenLastCalledWith(applications[1])

    await userEvent.click(within(lane('Interviewing')).getByRole('button', { name: 'Withdraw' }))
    expect(onWithdraw).toHaveBeenLastCalledWith(applications[0])

    await userEvent.click(within(lane('Offered')).getByRole('button', { name: 'Withdraw' }))
    expect(onWithdraw).toHaveBeenLastCalledWith(applications[2])

    expect(onWithdraw).toHaveBeenCalledTimes(3)
    expect(within(lane('Rejected')).queryByRole('button', { name: 'Withdraw' })).toBeNull()
    expect(within(lane('Closed')).queryByRole('button', { name: 'Withdraw' })).toBeNull()
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('disables Withdraw while an application status write is pending', () => {
    renderTracker({ pendingStatusIds: new Set([71, 72, 73]) })

    expect(within(lane('Interviewing')).getByRole('button', { name: 'Withdraw' })).toBeDisabled()
    expect(within(lane('Applied')).getByRole('button', { name: 'Withdraw' })).toBeDisabled()
    expect(within(lane('Offered')).getByRole('button', { name: 'Withdraw' })).toBeDisabled()
  })

  it('links card titles and View Details to /job/:jobId across all lanes when job_id exists', () => {
    renderTracker()

    const expected = [
      { laneName: 'Applied', title: 'Backend Dev', href: '/job/12' },
      { laneName: 'Interviewing', title: 'Frontend Dev', href: '/job/11' },
      { laneName: 'Offered', title: 'Fullstack Dev', href: '/job/13' },
      { laneName: 'Rejected', title: 'Data Eng', href: '/job/14' },
    ]

    expected.forEach(({ laneName, title, href }) => {
      const region = lane(laneName)
      expect(within(region).getByRole('link', { name: title })).toHaveAttribute('href', href)
      expect(within(region).getByRole('link', { name: /view details/i })).toHaveAttribute('href', href)
    })

    const closed = lane('Closed')
    expect(within(closed).getByRole('link', { name: 'Platform Eng' })).toHaveAttribute('href', '/job/15')
    expect(within(closed).getByRole('link', { name: 'Mobile Dev' })).toHaveAttribute('href', '/job/16')
    expect(within(closed).getByRole('link', { name: 'Systems Eng' })).toHaveAttribute('href', '/job/17')
    const closedDetailsLinks = within(closed).getAllByRole('link', { name: /view details/i })
    expect(closedDetailsLinks.map((link) => link.getAttribute('href'))).toEqual(['/job/15', '/job/16', '/job/17'])
  })

  it('omits job links when job_id is absent', () => {
    const withoutJobIds = [
      { id: 1, application_id: 81, job_title: 'Orphan Applied', company: 'A', status: 'applied' },
      { id: 2, application_id: 82, job_title: 'Orphan Interview', company: 'B', status: 'interview' },
      { id: 3, application_id: 83, job_title: 'Orphan Offered', company: 'C', status: 'offered' },
      { id: 4, application_id: 84, job_title: 'Orphan Rejected', company: 'D', status: 'rejected' },
      { id: 5, application_id: 85, job_title: 'Orphan Closed', company: 'E', status: 'withdrawn' },
    ]
    renderTracker({ applications: withoutJobIds })

    expect(screen.queryByRole('link', { name: /view details/i })).toBeNull()
    withoutJobIds.forEach(({ job_title }) => {
      expect(screen.getByText(job_title).closest('a')).toBeNull()
    })
  })

  it('de-emphasizes rejected cards with opaque sunken surfaces instead of container opacity', () => {
    renderTracker()

    const rejectedCard = within(lane('Rejected')).getByText('Data Eng').closest('.surface-card')
    expect(rejectedCard).not.toBeNull()
    expect(rejectedCard).toHaveClass('bg-surface-sunken', 'shadow-none')
    expect(rejectedCard.className).not.toMatch(/\b(?:dark:)?opacity-\d+\b/)

    const appliedCard = within(lane('Applied')).getByText('Backend Dev').closest('.surface-card')
    expect(appliedCard).not.toBeNull()
    expect(appliedCard).not.toHaveClass('bg-surface-sunken', 'shadow-none')
    expect(appliedCard.className).not.toMatch(/\b(?:dark:)?opacity-\d+\b/)
  })

  it('toggles cover letter preview only on cards that have a cover letter', async () => {
    const withCoverLetter = [
      {
        id: 1,
        application_id: 91,
        job_id: 11,
        job_title: 'Backend Dev',
        company: 'Acme',
        status: 'applied',
        cover_letter: 'Excited to contribute to your Python platform team.',
      },
      {
        id: 2,
        application_id: 92,
        job_id: 12,
        job_title: 'Frontend Dev',
        company: 'Globex',
        status: 'applied',
        cover_letter: null,
      },
    ]

    renderTracker({ applications: withCoverLetter })

    const applied = lane('Applied')
    const toggleButtons = within(applied).getAllByRole('button', { name: /view cover letter/i })
    expect(toggleButtons).toHaveLength(1)
    expect(toggleButtons[0]).toHaveAttribute('aria-expanded', 'false')
    expect(
      within(applied).queryByText('Excited to contribute to your Python platform team.')
    ).not.toBeInTheDocument()

    await userEvent.click(toggleButtons[0])
    expect(within(applied).getByRole('button', { name: /hide cover letter/i })).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    expect(
      within(applied).getByText('Excited to contribute to your Python platform team.')
    ).toBeInTheDocument()

    await userEvent.click(within(applied).getByRole('button', { name: /hide cover letter/i }))
    expect(
      within(applied).queryByText('Excited to contribute to your Python platform team.')
    ).not.toBeInTheDocument()
  })

  it('displays submitted resume label between status and cover letter toggle with filename tooltip on hover', () => {
    const withResume = [
      {
        id: 1,
        application_id: 101,
        job_id: 21,
        job_title: 'Recommendation Systems Engineer',
        company: 'Meta',
        status: 'shortlisted',
        cover_letter: 'Tailored note for Meta.',
        upload_id: 5,
        resume_label: 'ML & Systems Resume',
        resume_filename: 'aarav_ml_systems_2026.pdf',
      },
    ]

    renderTracker({ applications: withResume })

    const interviewing = lane('Interviewing')
    const statusEl = within(interviewing).getByText('Shortlisted')
    const resumeTextEl = within(interviewing).getByText('Resume: ML & Systems Resume')
    const coverLetterBtn = within(interviewing).getByRole('button', { name: /view cover letter/i })

    expect(resumeTextEl.closest('[title]')).toHaveAttribute('title', 'aarav_ml_systems_2026.pdf')
    expect(statusEl.compareDocumentPosition(resumeTextEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(resumeTextEl.compareDocumentPosition(coverLetterBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('falls back to resume_filename when resume_label is empty, preserves archived labels, and omits row for legacy no-upload cards', () => {
    const mixedApps = [
      {
        id: 1,
        application_id: 102,
        job_id: 22,
        job_title: 'Infra Engineer',
        company: 'Google',
        status: 'applied',
        upload_id: 6,
        resume_label: '',
        resume_filename: 'infra_sre_resume.pdf',
      },
      {
        id: 2,
        application_id: 103,
        job_id: 23,
        job_title: 'Archived Resume Role',
        company: 'Stripe',
        status: 'interviewing',
        upload_id: 7,
        resume_label: 'Archived Backend Resume (2025)',
        resume_filename: 'archived_backend_2025.pdf',
      },
      {
        id: 3,
        application_id: 104,
        job_id: 24,
        job_title: 'Legacy Role',
        company: 'OldCorp',
        status: 'offered',
        upload_id: null,
        resume_label: null,
        resume_filename: null,
      },
    ]

    renderTracker({ applications: mixedApps })

    const applied = lane('Applied')
    const fallbackEl = within(applied).getByText('Resume: infra_sre_resume.pdf')
    expect(fallbackEl.closest('[title]')).toHaveAttribute('title', 'infra_sre_resume.pdf')

    const interviewing = lane('Interviewing')
    const archivedEl = within(interviewing).getByText('Resume: Archived Backend Resume (2025)')
    expect(archivedEl.closest('[title]')).toHaveAttribute('title', 'archived_backend_2025.pdf')

    const offered = lane('Offered')
    expect(within(offered).getByText('Legacy Role')).toBeInTheDocument()
    expect(within(offered).queryByText(/^Resume:/)).not.toBeInTheDocument()
  })

  it('renders External badge, formatted interview_date, stage selector, and Details & Notes controls', async () => {
    const onStageChange = vi.fn()
    const onOpenDetails = vi.fn()
    const mixed = [
      {
        application_id: 201,
        job_id: null,
        is_external: true,
        job_title: 'Software Engineer',
        company: 'Linear',
        status: 'interviewing',
        interview_date: '2026-12-18T00:00:00',
      },
      {
        application_id: 202,
        job_id: 42,
        is_external: false,
        job_title: 'Platform Intern',
        company: 'Acme Corp',
        status: 'applied',
        applied_at: '2026-12-12T00:00:00',
      },
    ]

    renderTracker({ applications: mixed, onStageChange, onOpenDetails })

    const interviewing = lane('Interviewing')
    expect(within(interviewing).getByText('External')).toBeInTheDocument()
    expect(within(interviewing).getByText('Interviewing • Dec 18')).toBeInTheDocument()

    const applied = lane('Applied')
    expect(within(applied).queryByText('External')).not.toBeInTheDocument()

    const stageSelect = within(applied).getByRole('combobox', { name: /stage for platform intern/i })
    await userEvent.selectOptions(stageSelect, 'interviewing')
    expect(onStageChange).toHaveBeenCalledWith(mixed[1], 'interviewing')

    await userEvent.click(within(interviewing).getByRole('button', { name: /details & notes/i }))
    expect(onOpenDetails).toHaveBeenCalledWith(mixed[0])
  })

  it('shows Copy on expanded cover letters for all roles and Edit only on external roles', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    })
    const onOpenDetails = vi.fn()
    const appsWithLetters = [
      {
        application_id: 301,
        job_id: null,
        is_external: true,
        job_title: 'Product Engineer',
        company: 'Linear',
        status: 'applied',
        cover_letter: 'External cover letter text.',
      },
      {
        application_id: 302,
        job_id: 55,
        is_external: false,
        job_title: 'Backend Intern',
        company: 'Stripe',
        status: 'interviewing',
        cover_letter: 'Submitted internal cover letter.',
      },
    ]

    renderTracker({ applications: appsWithLetters, onOpenDetails })

    const applied = lane('Applied')
    await userEvent.click(within(applied).getByRole('button', { name: /view cover letter/i }))
    expect(within(applied).getByText('External cover letter text.')).toBeInTheDocument()
    await userEvent.click(within(applied).getByRole('button', { name: /^copy$/i }))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('External cover letter text.')
    await userEvent.click(within(applied).getByRole('button', { name: /^edit$/i }))
    expect(onOpenDetails).toHaveBeenCalledWith(appsWithLetters[0])

    const interviewing = lane('Interviewing')
    await userEvent.click(within(interviewing).getByRole('button', { name: /view cover letter/i }))
    expect(within(interviewing).getByText('Submitted internal cover letter.')).toBeInTheDocument()
    expect(within(interviewing).getByRole('button', { name: /^copy$/i })).toBeInTheDocument()
    expect(within(interviewing).queryByRole('button', { name: /^edit$/i })).not.toBeInTheDocument()
  })

  it('displays formatted interview date/time and keyboard-accessible calendar export actions on scheduled interviewing cards', () => {
    const timed = [
      {
        application_id: 401,
        job_id: null,
        is_external: true,
        job_title: 'Frontend Engineer',
        company: 'Stripe',
        status: 'interviewing',
        interview_date: '2026-12-20T22:30:00',
      },
      {
        application_id: 402,
        job_id: 55,
        is_external: false,
        job_title: 'Unscheduled Role',
        company: 'Acme',
        status: 'interviewing',
        interview_date: null,
      },
    ]

    renderTracker({ applications: timed })

    const interviewing = lane('Interviewing')
    // Naive backend timestamps are UTC; assert against the same local formatter so the test holds in any timezone.
    const expectedInterviewLabel = `Interviewing • ${formatInterviewDateTime('2026-12-20T22:30:00')}`
    expect(within(interviewing).getByText(expectedInterviewLabel)).toBeInTheDocument()

    const googleLink = within(interviewing).getByRole('link', {
      name: 'Add Frontend Engineer interview to Google Calendar',
    })
    expect(googleLink).toHaveAttribute('target', '_blank')
    expect(googleLink).toHaveAttribute('rel', 'noopener noreferrer')
    expect(googleLink.getAttribute('href')).toContain('calendar.google.com/calendar/render')

    expect(
      within(interviewing).getByRole('button', {
        name: 'Download .ics file for Frontend Engineer interview',
      })
    ).toBeInTheDocument()

    // Undated interviewing card does not render calendar export controls.
    expect(
      within(interviewing).queryByRole('link', {
        name: /Add Unscheduled Role interview to Google Calendar/i,
      })
    ).toBeNull()
  })

it('announces cover letter copy success and failure via LiveRegion while keeping focus on Copy', async () => {
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Denied'))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    renderTracker({
      applications: [
        {
          application_id: 401,
          job_id: 60,
          job_title: 'Frontend Engineer',
          company: 'Vercel',
          status: 'applied',
          cover_letter: 'Saved cover letter content.',
        },
      ],
    })

    const applied = lane('Applied')
    const liveRegion = within(applied).getByRole('status')
    expect(liveRegion).toHaveAttribute('aria-live', 'polite')
    expect(liveRegion).toHaveTextContent('')

    await userEvent.click(within(applied).getByRole('button', { name: /view cover letter/i }))
    const copyBtn = within(applied).getByRole('button', { name: /^copy$/i })

    await userEvent.click(copyBtn)
    expect(liveRegion).toHaveTextContent('Cover letter copied to clipboard.')
    expect(copyBtn).toHaveTextContent('Copied')
    expect(copyBtn).toHaveFocus()

    await userEvent.click(copyBtn)
    expect(liveRegion).toHaveTextContent('Could not copy cover letter to clipboard.')
    expect(copyBtn).toHaveTextContent('Copy failed')
    expect(copyBtn).toHaveFocus()
  })
})

describe('ApplicationTracker — memoization', () => {
  it('skips re-rendering when parent state changes with stable props, and re-renders when applications change', () => {
    const renderSpy = vi.spyOn(ApplicationTracker, 'type')
    const stableHandler = vi.fn()
    const stablePending = new Set()
    const initialApps = [
      { id: 1, application_id: 71, job_id: 11, job_title: 'Frontend Dev', company: 'Acme', status: 'applied' },
    ]
    const updatedApps = [
      ...initialApps,
      { id: 2, application_id: 72, job_id: 12, job_title: 'Backend Dev', company: 'Globex', status: 'interviewing' },
    ]

    function Harness() {
      const [unrelatedCount, setUnrelatedCount] = useState(0)
      const [apps, setApps] = useState(initialApps)
      return (
        <MemoryRouter>
          <button type="button" onClick={() => setUnrelatedCount((c) => c + 1)}>
            Bump unrelated ({unrelatedCount})
          </button>
          <button type="button" onClick={() => setApps(updatedApps)}>
            Add app
          </button>
          <ApplicationTracker
            applications={apps}
            pendingStatusIds={stablePending}
            onOfferDecision={stableHandler}
            onWithdraw={stableHandler}
            onStageChange={stableHandler}
            onOpenDetails={stableHandler}
            onExternalStatusChange={stableHandler}
            onSaveNotes={stableHandler}
            onPrepareAI={stableHandler}
          />
        </MemoryRouter>
      )
    }

    try {
      render(<Harness />)
      expect(renderSpy).toHaveBeenCalledTimes(1)

      // Unrelated parent re-renders must not re-render memoized ApplicationTracker.
      fireEvent.click(screen.getByRole('button', { name: /bump unrelated/i }))
      fireEvent.click(screen.getByRole('button', { name: /bump unrelated/i }))
      expect(renderSpy).toHaveBeenCalledTimes(1)

      // Updating applications prop does re-render the board with the new card.
      fireEvent.click(screen.getByRole('button', { name: /add app/i }))
      expect(renderSpy).toHaveBeenCalledTimes(2)
      expect(within(lane('Interviewing')).getByText('Backend Dev')).toBeInTheDocument()
    } finally {
      renderSpy.mockRestore()
    }
  })
})
