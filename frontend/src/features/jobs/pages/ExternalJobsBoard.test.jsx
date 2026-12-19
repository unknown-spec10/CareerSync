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
    window.open = vi.fn(() => ({}))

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
    api.post.mockResolvedValue({ data: { application: { status: 'in_progress' } } })
    api.patch.mockResolvedValue({ data: {} })
  })

  afterEach(() => {
    clearQueryCache()
    sessionStorage.clear()
  })

  it('renders external metadata and applies through the popup-safe redirect flow', async () => {
    render(<MemoryRouter><JobsPage /></MemoryRouter>)

    expect(await screen.findByText('SDE Intern')).toBeInTheDocument()
    expect(screen.getByText('External')).toBeInTheDocument()
    expect(screen.getByText('New')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /apply on company site/i }))

    expect(window.open).toHaveBeenCalledWith(
      'https://acme.example/jobs/55',
      '_blank',
      'noopener,noreferrer'
    )
    expect(api.post).toHaveBeenCalledWith('/api/jobs/55/click')
    await waitFor(() => {
      expect(JSON.parse(sessionStorage.getItem(PENDING_APPLY_KEY))).toMatchObject({ jobId: 55 })
    })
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
