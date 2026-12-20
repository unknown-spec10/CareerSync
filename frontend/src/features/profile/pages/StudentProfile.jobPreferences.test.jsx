import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import StudentProfile from './StudentProfile'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
  apiUrl: (path) => path,
}))

import api from '../../../shared/api/api'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'

const baseMe = {
  name: 'Aarav Sharma',
  email: 'aarav@example.com',
  phone: '+919876543210',
  location: 'Bengaluru, India',
  skills: [],
  is_active: true,
}

const baseProfile = {
  applicant_id: 'app_prefs_ui_000000000000000000000',
  id: 42,
  resume_filename: 'aarav_resume.pdf',
  summary: 'Backend engineer',
  skills: ['Python'],
  education: [],
  experience: [],
  job_preferences: {
    target_roles: ['Software Engineer'],
    preferred_locations: ['Bengaluru, KA'],
    work_types: ['remote'],
    experience_tiers: ['intern'],
    visa_sponsorship: false,
    min_salary: '',
  },
}

function renderProfile(initialEntry = '/student/profile#job-preferences') {
  const router = createMemoryRouter(
    [{ path: '/student/profile', element: <StudentProfile /> }],
    { initialEntries: [initialEntry] }
  )
  return render(<RouterProvider router={router} />)
}

describe('StudentProfile — Job Preferences section', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') return Promise.resolve({ data: baseMe })
      if (url === '/api/student/profile') return Promise.resolve({ data: baseProfile })
      if (url === '/api/student/resumes') return Promise.resolve({ data: { resumes: [] } })
      if (url === '/api/student/resume/scorecard') {
        return Promise.resolve({ data: { total: 80, breakdown: {}, suggestions: [] } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [], more_matches: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })
    api.patch.mockResolvedValue({
      data: {
        ...baseProfile,
        job_preferences: {
          target_roles: ['Software Engineer', 'Backend Developer'],
          preferred_locations: ['Bengaluru, KA', 'Hyderabad, TS'],
          work_types: ['remote', 'hybrid'],
          experience_tiers: ['intern', 'fresher'],
          visa_sponsorship: true,
          min_salary: '12 LPA',
        },
        recommendations_refresh_needed: false,
      },
    })
  })

  afterEach(() => {
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('places Job Preferences directly below Personal Information in sidebar and saves edits via PATCH', async () => {
    const user = userEvent.setup()
    renderProfile('/student/profile#job-preferences')

    const sidebarNav = await screen.findByRole('navigation', { name: /sections/i })
    const links = Array.from(sidebarNav.querySelectorAll('a')).map((a) => ({
      text: a.textContent,
      href: a.getAttribute('href'),
    }))
    expect(links[0]).toEqual({ text: 'Personal Information', href: '#personal' })
    expect(links[1]).toEqual({ text: 'Job Preferences', href: '#job-preferences' })

    // Enter edit mode
    await user.click(screen.getByRole('button', { name: /edit profile/i }))

    await user.click(screen.getByRole('button', { name: 'Backend Developer' }))
    await user.type(screen.getByLabelText('Preferred Locations'), 'Hyderabad, TS{Enter}')
    await user.click(screen.getByRole('button', { name: 'Hybrid' }))
    await user.click(screen.getByRole('button', { name: 'Fresher' }))
    await user.type(screen.getByLabelText(/Minimum Expected Salary/i), '12 LPA')
    await user.click(screen.getByRole('switch', { name: 'Require visa sponsorship' }))

    expect(screen.getByText(/1 section edited · Unsaved changes/i)).toBeInTheDocument()

    const saveButtons = screen.getAllByRole('button', { name: /^save changes$/i })
    await user.click(saveButtons[0])

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/student/profile',
        expect.objectContaining({
          job_preferences: {
            target_roles: ['Software Engineer', 'Backend Developer'],
            preferred_locations: ['Bengaluru, KA', 'Hyderabad, TS'],
            work_types: ['remote', 'hybrid'],
            experience_tiers: ['intern', 'fresher'],
            visa_sponsorship: true,
            min_salary: '12 LPA',
          },
        })
      )
    })
  })
})
