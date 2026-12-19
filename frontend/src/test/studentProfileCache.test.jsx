import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom'
import JobDetailsPage from '../features/jobs/pages/JobDetailsPage'
import { useRecommendations } from '../features/recommendations/hooks/useRecommendations'
import { useProfileOverview } from '../features/profile/hooks/useProfileOverview'
import {
  CACHE_KEYS,
  clearQueryCache,
  fetchCachedQuery,
  invalidate,
} from '../shared/hooks/useCachedQuery'
import { loadStudentApplicant, loadStudentProfile } from '../shared/api/queries'

vi.mock('../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
}))

import api from '../shared/api/api'

const enc = (value) => btoa(JSON.stringify(value))

const seedStudentSession = () => {
  sessionStorage.setItem('_secure_user', enc({ id: 7, role: 'student', name: 'Ada' }))
  sessionStorage.setItem('_secure_db_applicant_id', enc('7'))
}

const makeJobPayload = (id, skill) => ({
  job: {
    id,
    title: `Role #${id}`,
    company: 'Acme',
    description: 'Build reliable software.',
    work_type: 'remote',
    required_skills: [{ name: skill }],
  },
})

function JobSwitcher() {
  const navigate = useNavigate()
  return (
    <div>
      {[1, 2, 3, 4, 5].map((id) => (
        <button key={id} type="button" onClick={() => navigate(`/job/${id}`)}>
          open job {id}
        </button>
      ))}
    </div>
  )
}

describe('student profile and applicant shared cache integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    sessionStorage.clear()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    clearQueryCache()
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('sends at most 1 GET /api/student/profile request across 5 job detail pages within 2 minutes', async () => {
    seedStudentSession()
    const skillsByJob = { 1: 'React', 2: 'Python', 3: 'SQL', 4: 'Go', 5: 'React' }
    api.get.mockImplementation((url) => {
      const jobMatch = url.match(/^\/api\/job\/(\d+)$/)
      if (jobMatch) {
        const id = Number(jobMatch[1])
        return Promise.resolve({ data: makeJobPayload(id, skillsByJob[id]) })
      }
      if (url === '/api/student/applications/jobs') {
        return Promise.resolve({ data: { applications: [] } })
      }
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: { applicant_id: 'app_1', skills: [{ name: 'React' }] },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    render(
      <MemoryRouter initialEntries={['/job/1']}>
        <JobSwitcher />
        <Routes>
          <Route path="/job/:jobId" element={<JobDetailsPage />} />
        </Routes>
      </MemoryRouter>
    )

    expect(await screen.findByText('Role #1')).toBeInTheDocument()
    expect(await screen.findByText('1 / 1 Matched')).toBeInTheDocument()

    for (const id of [2, 3, 4, 5]) {
      await userEvent.click(screen.getByRole('button', { name: `open job ${id}` }))
      expect(await screen.findByText(`Role #${id}`)).toBeInTheDocument()
    }
    expect(await screen.findByText('1 / 1 Matched')).toBeInTheDocument()

    const profileGets = api.get.mock.calls.filter(([url]) => url === '/api/student/profile')
    expect(profileGets).toHaveLength(1)
  })

  it('sends 0 extra profile or applicant GETs when toggling savedOnly in useRecommendations', async () => {
    seedStudentSession()
    const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() }
    api.get.mockImplementation((url) => {
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: { skills: [{ name: 'Python' }], personal_info: { location: 'Pune, India' } },
        })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({ data: { id: 7, location_city: 'Bengaluru' } })
      }
      if (url === '/api/credits/balance') {
        return Promise.resolve({ data: { current_credits: 50 } })
      }
      if (url.startsWith('/api/recommendations/7')) {
        return Promise.resolve({
          data: { recommended: [], more_matches: [], total: 0, more_total: 0, saved_count: 0 },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const { result, rerender } = renderHook(
      ({ savedOnly }) => useRecommendations({ enabled: true, toast, savedOnly }),
      { initialProps: { savedOnly: false } }
    )

    await waitFor(() => expect(result.current.candidateSkills).toEqual(['python']))
    await waitFor(() => expect(result.current.candidateCity).toBe('bengaluru'))

    const initialProfileGets = api.get.mock.calls.filter(([url]) => url === '/api/student/profile').length
    const initialApplicantGets = api.get.mock.calls.filter(([url]) => url === '/api/student/applicant').length
    expect(initialProfileGets).toBe(1)
    expect(initialApplicantGets).toBe(1)

    // Toggle savedOnly true -> false -> true: only recommendations refetch.
    rerender({ savedOnly: true })
    await waitFor(() =>
      expect(api.get.mock.calls.some(([url]) => url.includes('saved_only=true'))).toBe(true)
    )
    rerender({ savedOnly: false })
    await waitFor(() =>
      expect(
        api.get.mock.calls.filter(([url]) => url.startsWith('/api/recommendations/7')).length
      ).toBeGreaterThanOrEqual(3)
    )

    expect(api.get.mock.calls.filter(([url]) => url === '/api/student/profile')).toHaveLength(1)
    expect(api.get.mock.calls.filter(([url]) => url === '/api/student/applicant')).toHaveLength(1)
  })

  it('renders cached resumeData immediately on StudentProfile mount with 0 extra GETs and forces a fresh fetch on reload', async () => {
    let profileVersion = 1
    api.get.mockImplementation((url) => {
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: {
            applicant_id: 'app_cached',
            skills: profileVersion === 1 ? ['Python'] : ['Python', 'TypeScript'],
            personal_info: { name: 'Ada', email: 'ada@example.com' },
          },
        })
      }
      if (url === '/api/auth/me') {
        return Promise.resolve({ data: { id: 7, name: 'Ada', email: 'ada@example.com' } })
      }
      if (url.startsWith('/api/recommendations/app_cached')) {
        return Promise.resolve({ data: { recommended: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    // Warm CACHE_KEYS.studentProfile as if StudentDashboard or JobsPage already ran.
    await fetchCachedQuery(CACHE_KEYS.studentProfile, loadStudentProfile)
    expect(api.get.mock.calls.filter(([url]) => url === '/api/student/profile')).toHaveLength(1)

    const { result } = renderHook(() => useProfileOverview({ editing: false }))

    // Immediately hydrated with 0 extra profile GETs.
    expect(result.current.data.resumeData?.skills).toEqual(['Python'])
    expect(result.current.loadingResumeData).toBe(false)
    expect(api.get.mock.calls.filter(([url]) => url === '/api/student/profile')).toHaveLength(1)

    // Clicking Retry (reload) forces a fresh fetch that updates the shared cache.
    profileVersion = 2
    act(() => {
      result.current.reload()
    })

    await waitFor(() =>
      expect(result.current.data.resumeData?.skills).toEqual(['Python', 'TypeScript'])
    )
    expect(api.get.mock.calls.filter(([url]) => url === '/api/student/profile')).toHaveLength(2)
  })

  it('clears the silent-refresh error suppression once the cached resume error clears', async () => {
    seedStudentSession()
    let profileFails = false
    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') {
        return Promise.resolve({ data: { id: 7, name: 'Ada', email: 'ada@example.com' } })
      }
      if (url === '/api/student/profile') {
        return profileFails
          ? Promise.reject({ response: { status: 500, data: { detail: 'Temporary profile outage.' } } })
          : Promise.resolve({ data: { applicant_id: 'app_1', skills: ['Python'] } })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const { result } = renderHook(() => useProfileOverview({ editing: false }))
    await waitFor(() => expect(result.current.data.resumeData?.skills).toEqual(['Python']))

    // A silent post-mutation refresh failure is suppressed from the page alert.
    profileFails = true
    await act(async () => {
      await expect(result.current.refreshResume({ reportError: false })).rejects.toBeDefined()
    })
    expect(result.current.error).toBeNull()

    // A successful refresh clears the shared error and must also clear suppression.
    profileFails = false
    await act(async () => {
      await result.current.refreshResume({ reportError: true })
    })
    expect(result.current.error).toBeNull()

    // A later cached read failure (from another consumer) is surfaced again.
    profileFails = true
    await act(async () => {
      await expect(
        fetchCachedQuery(CACHE_KEYS.studentProfile, loadStudentProfile, { force: true })
      ).rejects.toBeDefined()
    })
    await waitFor(() => expect(result.current.error).toBe('Temporary profile outage.'))
  })

  it('refetches updated skills and applicant data for the next consumer after invalidation', async () => {
    let version = 1
    api.get.mockImplementation((url) => {
      if (url === '/api/student/profile') {
        return Promise.resolve({
          data: { applicant_id: 'app_1', skills: version === 1 ? ['Python'] : ['Rust'] },
        })
      }
      if (url === '/api/student/applicant') {
        return Promise.resolve({
          data: { id: 7, location_city: version === 1 ? 'Delhi' : 'Mumbai' },
        })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    const initialProfile = await fetchCachedQuery(CACHE_KEYS.studentProfile, loadStudentProfile)
    const initialApplicant = await fetchCachedQuery(
      CACHE_KEYS.studentApplicant,
      loadStudentApplicant
    )
    expect(initialProfile.skills).toEqual(['Python'])
    expect(initialApplicant.location_city).toBe('Delhi')

    // Simulate a mutation (profile edit, primary resume switch, or upload completion).
    version = 2
    invalidate(CACHE_KEYS.studentProfile)
    invalidate(CACHE_KEYS.studentApplicant)

    const updatedProfile = await fetchCachedQuery(CACHE_KEYS.studentProfile, loadStudentProfile)
    const updatedApplicant = await fetchCachedQuery(
      CACHE_KEYS.studentApplicant,
      loadStudentApplicant
    )
    expect(updatedProfile.skills).toEqual(['Rust'])
    expect(updatedApplicant.location_city).toBe('Mumbai')
    expect(api.get.mock.calls.filter(([url]) => url === '/api/student/profile')).toHaveLength(2)
    expect(api.get.mock.calls.filter(([url]) => url === '/api/student/applicant')).toHaveLength(2)
  })
})
