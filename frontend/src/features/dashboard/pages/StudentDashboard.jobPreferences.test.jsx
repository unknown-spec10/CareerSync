import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import StudentDashboard from './StudentDashboard'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

import api from '../../../shared/api/api'
import { __resetAuthTokenForTests } from '../../../shared/utils/authToken'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'

const enc = (v) => btoa(JSON.stringify(v))

function seedSession() {
  sessionStorage.setItem('_secure_user', enc({ id: 5, email: 's@x.com', role: 'student' }))
  sessionStorage.setItem('_secure_token', enc('tok'))
  sessionStorage.setItem('_secure_db_applicant_id', enc(7))
  sessionStorage.setItem('_secure_login_time', enc(Date.now()))
}

function mockDashboard(jobPreferences) {
  api.get.mockImplementation((url) => {
    if (url.startsWith('/api/student/applicant')) {
      return Promise.resolve({
        data: { id: 7, applicant_id: 'app_x', full_name: 'Aarav Sharma' },
      })
    }
    if (url.startsWith('/api/student/profile')) {
      return Promise.resolve({ data: { job_preferences: jobPreferences } })
    }
    if (url.startsWith('/api/student/applications/jobs')) {
      return Promise.resolve({ data: { applications: [] } })
    }
    if (url.startsWith('/api/recommendations/')) {
      return Promise.resolve({
        data: { recommended: [], more_matches: [], total: 0, recommended_count: 0, more_total: 0 },
      })
    }
    if (url === '/api/live-interview/history') {
      return Promise.resolve({ data: [] })
    }
    if (url.startsWith('/api/student/resume/scorecard')) {
      return Promise.resolve({ data: { total: 82, breakdown: {}, suggestions: [] } })
    }
    return Promise.reject(new Error(`unexpected GET ${url}`))
  })
}

const renderDashboard = () =>
  render(
    <MemoryRouter initialEntries={['/student/dashboard']}>
      <Routes>
        <Route path="/student/dashboard" element={<StudentDashboard />} />
      </Routes>
    </MemoryRouter>
  )

describe('StudentDashboard — Job Preferences onboarding step', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetAuthTokenForTests()
    sessionStorage.clear()
    clearQueryCache()
    seedSession()
  })

  afterEach(() => {
    clearQueryCache()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('shows Set your job preferences linking to /student/profile#job-preferences when unset', async () => {
    mockDashboard({
      target_roles: [],
      preferred_locations: [],
      work_types: [],
      experience_tiers: [],
      visa_sponsorship: false,
      min_salary: null,
    })

    renderDashboard()

    const stepLabel = await screen.findByText('Set your job preferences')
    expect(stepLabel.className).not.toMatch(/line-through/)
    expect(screen.getByRole('link', { name: /set preferences/i })).toHaveAttribute(
      'href',
      '/student/profile#job-preferences'
    )
  })

  it('marks Set your job preferences complete once at least one preference is saved', async () => {
    mockDashboard({
      target_roles: ['Backend Developer'],
      preferred_locations: [],
      work_types: [],
      experience_tiers: [],
      visa_sponsorship: false,
      min_salary: null,
    })

    renderDashboard()

    const stepLabel = await screen.findByText('Set your job preferences')
    expect(stepLabel.className).toMatch(/line-through/)
    expect(screen.queryByRole('link', { name: /set preferences/i })).not.toBeInTheDocument()
  })
})
