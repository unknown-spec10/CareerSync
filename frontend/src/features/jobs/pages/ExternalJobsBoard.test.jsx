import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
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
      await screen.findByText(
        /opened acme application in a new tab\. use open link if no tab appeared\./i
      )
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
      expect(call[1].params.include_facets).toBe(false)
    })
  })

  it('sends include_facets=false on Load More, tier, company_id, and sort while preserving company facets, and include_facets=true on scope changes', async () => {
    let intersectionCallback = null
    const originalIntersectionObserver = window.IntersectionObserver
    window.IntersectionObserver = class {
      constructor(cb) {
        intersectionCallback = cb
      }
      observe() {}
      disconnect() {}
    }

    const secondPageJob = {
      ...externalJob,
      id: 56,
      title: 'Backend Engineer',
      company: 'BetaCorp',
    }
    const initialCompanies = [
      { id: 9, name: 'Acme', count: 14 },
      { id: 10, name: 'BetaCorp', count: 6 },
    ]
    const filteredCompanies = [{ id: 10, name: 'BetaCorp', count: 3 }]

    api.get.mockImplementation((url, config) => {
      if (url === '/api/student/applications/jobs') return Promise.resolve({ data: { applications: [] } })
      if (url === '/api/student/applicant') {
        return Promise.reject({ response: { status: 404, data: { detail: 'No applicant' } } })
      }
      if (url === '/api/student/profile') return Promise.resolve({ data: { skills: [], personal_info: {} } })
      if (url === '/api/credits/balance') return Promise.resolve({ data: { current_credits: 50 } })
      if (url === '/api/jobs') {
        const params = config?.params || {}
        const jobs = params.page === 2 ? [secondPageJob] : [externalJob]
        const payload = {
          jobs,
          total: 20,
          page: params.page || 1,
          page_size: params.page_size || 12,
        }
        if (params.include_facets) {
          payload.facets = {
            companies: params.work_type ? filteredCompanies : initialCompanies,
            experience_tiers: {},
          }
        }
        return Promise.resolve({ data: payload })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const getJobsCalls = () => api.get.mock.calls.filter(([url]) => url === '/api/jobs')

    try {
      render(<MemoryRouter><JobsPage /></MemoryRouter>)
      await screen.findByText('SDE Intern')

      // 1. Initial load requests facets and populates the company dropdown.
      expect(getJobsCalls()[0][1].params.include_facets).toBe(true)
      const companySelect = screen.getByLabelText('Company filter')
      expect(screen.getByRole('option', { name: 'Acme (14)' })).toBeInTheDocument()
      expect(screen.getByRole('option', { name: 'BetaCorp (6)' })).toBeInTheDocument()

      // 2. Paginating to page 2 sends include_facets=false and preserves company options.
      expect(intersectionCallback).toBeTypeOf('function')
      act(() => {
        intersectionCallback([{ isIntersecting: true }])
      })
      await screen.findByText('Backend Engineer')
      const loadMoreCall = getJobsCalls().find(([, cfg]) => cfg?.params?.page === 2)
      expect(loadMoreCall[1].params.include_facets).toBe(false)
      expect(screen.getByRole('option', { name: 'Acme (14)' })).toBeInTheDocument()

      // 3. Selecting a company sends include_facets=false and preserves company options.
      await userEvent.selectOptions(companySelect, '9')
      await waitFor(() => {
        const companyCall = getJobsCalls().find(([, cfg]) => cfg?.params?.company_id === '9')
        expect(companyCall).toBeTruthy()
        expect(companyCall[1].params.include_facets).toBe(false)
      })
      expect(screen.getByRole('option', { name: 'Acme (14)' })).toBeInTheDocument()

      // 4. Changing sort sends include_facets=false and preserves company options.
      await userEvent.selectOptions(screen.getByLabelText('Sort jobs'), 'title')
      await waitFor(() => {
        const sortCall = getJobsCalls().find(([, cfg]) => cfg?.params?.sort === 'title')
        expect(sortCall).toBeTruthy()
        expect(sortCall[1].params.include_facets).toBe(false)
      })
      expect(screen.getByRole('option', { name: 'Acme (14)' })).toBeInTheDocument()

      // 5. Changing a facet scope filter (work_type) sends include_facets=true and refreshes companies.
      await userEvent.selectOptions(screen.getByLabelText('Work type filter'), 'remote')
      await waitFor(() => {
        const scopeCall = getJobsCalls().find(([, cfg]) => cfg?.params?.work_type === 'remote')
        expect(scopeCall).toBeTruthy()
        expect(scopeCall[1].params.include_facets).toBe(true)
      })
      expect(await screen.findByRole('option', { name: 'BetaCorp (3)' })).toBeInTheDocument()
      expect(screen.queryByRole('option', { name: 'Acme (14)' })).not.toBeInTheDocument()
    } finally {
      window.IntersectionObserver = originalIntersectionObserver
    }
  })
})
