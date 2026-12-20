import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

import api from '../../../shared/api/api'
import JobsPage from './JobsPage'
import { PENDING_APPLY_KEY } from '../utils/externalApply'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'
import { __resetAuthTokenForTests } from '../../../shared/utils/authToken'

const enc = (v) => btoa(JSON.stringify(v))

const externalJob = {
  id: 55,
  title: 'SDE Intern',
  company: 'Acme',
  location_city: 'Bengaluru, India',
  locations: ['Bengaluru, India'],
  work_type: null,
  workplace_type: 'remote',
  source_type: 'external',
  experience_tier: 'intern',
  apply_url: 'https://acme.example/jobs/55',
  description: 'Build things with Python.',
  required_skills: [{ name: 'python', level: 'required' }],
  is_active: true,
  first_seen_at: new Date().toISOString(),
}

describe('unified external jobs board', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    __resetAuthTokenForTests()
    clearQueryCache()
    sessionStorage.setItem('_secure_user', enc({ id: 5, role: 'student' }))
    sessionStorage.setItem('_secure_token', enc('tok'))
    sessionStorage.setItem('_secure_login_time', enc(Date.now()))
    // Standards-compliant browsers return null whenever `noopener` is set.
    window.open = vi.fn(() => null)

    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') {
        return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
      }
      if (url === '/api/student/profile') return Promise.resolve({ data: { skills: [], personal_info: {} } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/jobs') {
        return Promise.resolve({
          data: {
            jobs: [externalJob],
            total: 1,
            page: 1,
            page_size: 12,
            facets: { companies: [{ id: 9, name: 'Acme', count: 1 }], experience_tiers: { intern: 1 } },
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.post.mockResolvedValue({ data: { application: { job_id: 55, status: 'in_progress' } } })
    api.patch.mockResolvedValue({ data: {} })
  })

  afterEach(() => {
    clearQueryCache()
    sessionStorage.clear()
  })

  it('renders external metadata, shows info toast with fallback link, and refreshes In Progress after click tracking resolves', async () => {
    let applications = []
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications } })
      }
      if (url === '/api/student/applicant') {
        return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
      }
      if (url === '/api/student/profile') return Promise.resolve({ data: { skills: [], personal_info: {} } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/jobs') {
        return Promise.resolve({
          data: {
            jobs: [externalJob],
            total: 1,
            page: 1,
            page_size: 12,
            facets: { companies: [{ id: 9, name: 'Acme', count: 1 }], experience_tiers: { intern: 1 } },
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    let resolveClick
    api.post.mockReturnValue(new Promise((resolve) => { resolveClick = resolve }))

    render(<MemoryRouter><JobsPage /></MemoryRouter>)

    expect(await screen.findByText('SDE Intern')).toBeInTheDocument()
    expect(screen.getByText('External')).toBeInTheDocument()
    expect(screen.getByText('New')).toBeInTheDocument()
    expect(screen.queryByText('In Progress')).not.toBeInTheDocument()

    const initialAppsCalls = api.get.mock.calls.filter(([url]) => url === '/api/student/applications/jobs').length

    await userEvent.click(screen.getByRole('button', { name: /apply on company site/i }))

    expect(window.open).toHaveBeenCalledWith(
      'https://acme.example/jobs/55',
      '_blank',
      'noopener,noreferrer'
    )
    expect(api.post).toHaveBeenCalledWith('/api/jobs/55/click')
    expect(screen.queryByText(/could not open the company site/i)).not.toBeInTheDocument()
    expect(
      await screen.findByText(/opened acme application in a new tab\. tracked as in progress\./i)
    ).toBeInTheDocument()

    // Cache invalidation must wait until POST /api/jobs/55/click settles.
    expect(
      api.get.mock.calls.filter(([url]) => url === '/api/student/applications/jobs').length
    ).toBe(initialAppsCalls)

    // Fallback Open link button re-opens the URL with noopener,noreferrer.
    await userEvent.click(screen.getByRole('button', { name: /open link/i, hidden: true }))
    expect(window.open).toHaveBeenCalledTimes(2)
    expect(window.open).toHaveBeenLastCalledWith(
      'https://acme.example/jobs/55',
      '_blank',
      'noopener,noreferrer'
    )

    applications = [{ job_id: 55, status: 'in_progress' }]
    resolveClick({ data: { application: { job_id: 55, status: 'in_progress' } } })

    expect(await screen.findByText('In Progress')).toBeInTheDocument()
    await waitFor(() => {
      expect(JSON.parse(sessionStorage.getItem(PENDING_APPLY_KEY))).toMatchObject({ jobId: 55 })
    })
  })

  it('shows an error toast and skips window.open and click tracking when apply_url is invalid', async () => {
    const badExternalJob = { ...externalJob, apply_url: 'javascript:alert(1)' }
    api.get.mockImplementation((url) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') {
        return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
      }
      if (url === '/api/student/profile') return Promise.resolve({ data: { skills: [], personal_info: {} } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/jobs') {
        return Promise.resolve({
          data: {
            jobs: [badExternalJob],
            total: 1,
            page: 1,
            page_size: 12,
            facets: { companies: [{ id: 9, name: 'Acme', count: 1 }], experience_tiers: { intern: 1 } },
          },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    render(<MemoryRouter><JobsPage /></MemoryRouter>)
    expect(await screen.findByText('SDE Intern')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /apply on company site/i }))

    expect(window.open).not.toHaveBeenCalled()
    expect(api.post).not.toHaveBeenCalled()
    expect(
      await screen.findByText(/this listing does not have a valid application url\./i)
    ).toBeInTheDocument()
  })

  it('sends tier filter to the server when an experience pill is selected', async () => {
    render(<MemoryRouter><JobsPage /></MemoryRouter>)
    await screen.findByText('SDE Intern')

    await userEvent.click(screen.getByLabelText('Fresher'))
    await waitFor(() => {
      const call = api.get.mock.calls.find(([url, config]) =>
        url === '/api/jobs' && config?.params?.tier === 'fresher'
      )
      expect(call).toBeTruthy()
    })
  })
})
