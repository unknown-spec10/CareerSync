import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import ApplicationTracker, { mapStatusToColumn } from './ApplicationTracker'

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
]

const renderTracker = (props = {}) =>
  render(
    <MemoryRouter>
      <ApplicationTracker
        applications={applications}
        onStatusChange={() => {}}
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
    // accepted and withdrawn both collapse into Closed
    expect(within(lane('Closed')).getByText('Platform Eng')).toBeInTheDocument()
    expect(within(lane('Closed')).getByText('Mobile Dev')).toBeInTheDocument()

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
  let onStatusChange

  beforeEach(() => {
    vi.clearAllMocks()
    onStatusChange = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('reports Accept and Decline on an offer through the onStatusChange callback', async () => {
    renderTracker({ onStatusChange })

    const offered = lane('Offered')
    await userEvent.click(within(offered).getByRole('button', { name: 'Accept' }))
    expect(onStatusChange).toHaveBeenLastCalledWith(73, 'accepted')

    await userEvent.click(within(offered).getByRole('button', { name: 'Decline' }))
    expect(onStatusChange).toHaveBeenLastCalledWith(73, 'rejected')

    expect(onStatusChange).toHaveBeenCalledTimes(2)
    // The write is the page's job: the component never PATCHes by itself.
    expect(api.patch).not.toHaveBeenCalled()
  })

  it('disables the offer actions while a status write is pending', () => {
    renderTracker({ onStatusChange, pendingStatusIds: new Set([73]) })

    const offered = lane('Offered')
    expect(within(offered).getByRole('button', { name: 'Accept' })).toBeDisabled()
    expect(within(offered).getByRole('button', { name: 'Decline' })).toBeDisabled()
  })

  it('leaves non-offer lanes without status actions', () => {
    renderTracker({ onStatusChange })

    expect(within(lane('Applied')).queryByRole('button', { name: 'Accept' })).toBeNull()
    expect(within(lane('Closed')).queryByRole('button', { name: 'Decline' })).toBeNull()
    expect(within(lane('Applied')).getByRole('link', { name: /view details/i })).toBeInTheDocument()
  })
})
