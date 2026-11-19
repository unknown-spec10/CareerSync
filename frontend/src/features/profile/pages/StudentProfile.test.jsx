import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import StudentProfile from './StudentProfile'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
  apiUrl: (path) => path,
}))

import api from '../../../shared/api/api'
import { clearQueryCache, invalidate, CACHE_KEYS } from '../../../shared/hooks/useCachedQuery'

const enc = (value) => btoa(JSON.stringify(value))

const me = {
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  phone: '+911234567890',
  location: 'Pune',
  skills: [],
  is_active: true,
}

const parsedResume = {
  applicant_id: 'app_profile000000000000000000000000',
  id: 7,
  resume_filename: 'ada_resume.pdf',
  summary: 'Backend engineer with Python and React experience.',
  skills: ['Python', 'React'],
  education: [
    {
      institution: 'MIT',
      degree: 'BSc',
      field: 'Computer Science',
      start_date: '2018',
      end_date: '2022',
    },
  ],
  experience: [
    {
      title: 'Engineer',
      company: 'Acme Corp',
      start_date: '2022',
      end_date: 'Present',
      description: 'Built APIs',
    },
  ],
}

const scorecardPayload = {
  total: 78,
  target_job_title: 'Backend Engineer',
  breakdown: { keyword_match: 80, formatting: 70 },
  suggestions: ['Add measurable impact to bullet points'],
}

const PREVIEW_TOKEN = 'minted-preview-token-9f3a'
const SESSION_JWT = 'session-jwt-must-never-reach-the-preview-url'

let resumePayload
let scorecardQueue
let meResponse
let meQueue
let creditsQueue

function mockProfileApi() {
  api.get.mockImplementation((url) => {
    if (url === '/api/auth/me') {
      return meQueue.length > 0 ? meQueue.shift()() : Promise.resolve({ data: meResponse })
    }
    if (url === '/api/student/profile') return Promise.resolve({ data: resumePayload })
    if (url === '/api/credits/balance') {
      if (creditsQueue.length > 0) return creditsQueue.shift()()
      return Promise.resolve({
        data: {
          current_credits: 42,
          costs: { deep_analysis: 5 },
          next_refill_days: 2,
          next_refill_hours: 3,
        },
      })
    }
    if (url === '/api/student/resume/scorecard') {
      const next = scorecardQueue.shift()
      return next ? next() : Promise.resolve({ data: scorecardPayload })
    }
    if (url.startsWith('/api/recommendations/')) {
      return Promise.resolve({ data: { job_recommendations: [] } })
    }
    return Promise.reject(new Error(`unexpected GET ${url}`))
  })

  api.post.mockImplementation((url) => {
    if (url === '/api/student/resume/preview-token') {
      return Promise.resolve({ data: { preview_token: PREVIEW_TOKEN } })
    }
    return Promise.reject(new Error(`unexpected POST ${url}`))
  })
}

const renderPage = () =>
  render(
    <MemoryRouter>
      <StudentProfile />
    </MemoryRouter>
  )

describe('StudentProfile', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    // The shared `user`/`credits` cache outlives a test: a warm entry would
    // skip the reads these assertions describe.
    clearQueryCache()
    sessionStorage.setItem('_secure_user', enc({ id: 5, email: 'ada@example.com', role: 'student' }))
    sessionStorage.setItem('_secure_token', enc(SESSION_JWT))
    sessionStorage.setItem('_secure_db_applicant_id', enc(7))
    resumePayload = parsedResume
    scorecardQueue = []
    meResponse = me
    meQueue = []
    creditsQueue = []
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    mockProfileApi()
  })

  afterEach(() => {
    sessionStorage.clear()
    vi.restoreAllMocks()
  })

  it('renders profile fields from GET /api/auth/me and GET /api/student/profile', async () => {
    renderPage()

    expect(await screen.findByDisplayValue('Ada Lovelace')).toBeInTheDocument()
    expect(screen.getByDisplayValue('ada@example.com')).toBeInTheDocument()
    expect(screen.getByDisplayValue('+911234567890')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Pune')).toBeInTheDocument()

    // Parsed resume sections fill the education/experience cards.
    expect(await screen.findByText('MIT')).toBeInTheDocument()
    expect(screen.getByText('Engineer')).toBeInTheDocument()
    expect(screen.getByText('Acme Corp')).toBeInTheDocument()

    expect(api.get).toHaveBeenCalledWith('/api/auth/me')
    expect(api.get).toHaveBeenCalledWith('/api/student/profile')
  })

  it('reads identity and credits from the shared cache instead of fetching its own copies', async () => {
    // First visit populates the shared `user`/`credits` entries the layout owns.
    const first = renderPage()
    expect(await screen.findByDisplayValue('Ada Lovelace')).toBeInTheDocument()
    expect(screen.getByText('42')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledWith('/api/auth/me')
    expect(api.get).toHaveBeenCalledWith('/api/credits/balance')
    first.unmount()

    api.get.mockClear()
    renderPage()

    // A warm entry is rendered in place: mounting this page is not a second
    // request path for either key.
    expect(await screen.findByDisplayValue('Ada Lovelace')).toBeInTheDocument()
    expect(screen.getByText('42')).toBeInTheDocument()
    expect(api.get).not.toHaveBeenCalledWith('/api/auth/me')
    expect(api.get).not.toHaveBeenCalledWith('/api/credits/balance')
  })

  it('sends the opaque applicant_id, never the numeric DB id, to recommendations', async () => {
    const opaque = 'app_' + 'b'.repeat(32)
    resumePayload = { ...parsedResume, applicant_id: opaque, id: 7 }

    renderPage()

    await screen.findByDisplayValue('Ada Lovelace')
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(`/api/recommendations/${opaque}`)
    })
    expect(api.get).not.toHaveBeenCalledWith('/api/recommendations/7')
  })

  it('does not send a stale numeric applicant_id in the opaque slot', async () => {
    resumePayload = { ...parsedResume, applicant_id: 7, id: 7 }

    renderPage()

    await screen.findByDisplayValue('Ada Lovelace')
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith('/api/student/profile')
    })
    expect(
      api.get.mock.calls.some(([url]) => url.startsWith('/api/recommendations/'))
    ).toBe(false)
  })

  it('renders the parsed summary and skills plus a Download control', async () => {
    renderPage()

    expect(
      await screen.findByText('Backend engineer with Python and React experience.')
    ).toBeInTheDocument()
    expect(screen.getByText('Summary')).toBeInTheDocument()
    expect(screen.getByText('Python')).toBeInTheDocument()
    expect(screen.getByText('React')).toBeInTheDocument()

    const download = await screen.findByRole('link', { name: /download/i })
    expect(download.getAttribute('href')).toContain('/api/student/resume/preview?token=')
    expect(download).toHaveAttribute('download', 'ada_resume.pdf')
  })

  it('renders the honest empty state when there is no parsed resume data', async () => {
    resumePayload = {}
    const first = renderPage()
    expect(await screen.findByText('No resume uploaded yet')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /download/i })).not.toBeInTheDocument()
    first.unmount()

    // A file exists but nothing was parsed out of it: the page says exactly
    // that instead of claiming no resume was uploaded.
    resumePayload = { resume_filename: 'old_upload.pdf' }
    renderPage()
    expect(
      await screen.findByText('Your file is uploaded, but nothing has been parsed yet')
    ).toBeInTheDocument()
    expect(screen.queryByText('No resume uploaded yet')).not.toBeInTheDocument()
  })

  it('mints a preview token and uses it in the preview URL instead of the session JWT', async () => {
    const user = userEvent.setup()
    renderPage()

    const download = await screen.findByRole('link', { name: /download/i })
    expect(api.post).toHaveBeenCalledWith('/api/student/resume/preview-token')

    const downloadHref = download.getAttribute('href')
    expect(downloadHref).toContain(`token=${PREVIEW_TOKEN}`)
    expect(downloadHref).not.toContain(SESSION_JWT)

    await user.click(screen.getByRole('button', { name: /view preview/i }))

    const iframe = await screen.findByTitle('Resume Preview')
    const src = iframe.getAttribute('src')
    expect(src).toContain(`token=${PREVIEW_TOKEN}`)
    expect(src).not.toContain(SESSION_JWT)
  })

  it('shows the ATS scorecard failure inline with Retry instead of hiding the grader', async () => {
    scorecardQueue = [
      () =>
        Promise.reject({
          response: { status: 500, data: { detail: 'Grader offline' } },
        }),
    ]
    const user = userEvent.setup()

    renderPage()

    expect(await screen.findByText('Grader offline')).toBeInTheDocument()
    // The failure is not swallowed: no grader is shown, but the reason is.
    expect(screen.queryByText('ATS Resume Grader')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /^retry$/i }))

    expect(await screen.findByText('ATS Resume Grader')).toBeInTheDocument()
    expect(screen.getByText('78%')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByText('Grader offline')).not.toBeInTheDocument()
    })
    expect(
      api.get.mock.calls.filter(([url]) => url === '/api/student/resume/scorecard')
    ).toHaveLength(2)
  })

  it('fills blank draft fields from the parsed resume (restored fallback)', async () => {
    meResponse = { ...me, phone: '', location: '' }
    resumePayload = {
      ...parsedResume,
      personal_info: { phone: '+918888888888', location: 'Delhi' },
    }

    renderPage()

    // The account has no phone/location; the parsed resume supplies them.
    expect(await screen.findByDisplayValue('+918888888888')).toBeInTheDocument()
    expect(screen.getByDisplayValue('Delhi')).toBeInTheDocument()
  })

  it('keeps an unsaved edit when the shared user entry revalidates', async () => {
    const user = userEvent.setup()
    renderPage()

    const nameInput = await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.clear(nameInput)
    await user.type(nameInput, 'Grace Hopper')

    // A background refresh of the shared `user` key (the avatar-upload flow
    // invalidates it) arrives while the draft is being edited.
    meResponse = { ...me, name: 'Ada Server' }
    act(() => {
      invalidate(CACHE_KEYS.user)
    })

    await waitFor(() => {
      expect(
        api.get.mock.calls.filter(([url]) => url === '/api/auth/me')
      ).toHaveLength(2)
    })
    // The refresh must not clobber the unsaved field; the server copy is only
    // allowed to fill what is still blank.
    expect(screen.getByDisplayValue('Grace Hopper')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('Ada Server')).not.toBeInTheDocument()
  })

  it('dismisses the profile alert once the page retry succeeds', async () => {
    meQueue = [
      () =>
        Promise.reject({
          response: { status: 500, data: { detail: 'Identity service offline' } },
        }),
    ]
    const user = userEvent.setup()

    renderPage()

    expect(await screen.findByText('Your profile could not be loaded')).toBeInTheDocument()
    expect(screen.getByText('Identity service offline')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /^retry$/i }))

    expect(await screen.findByDisplayValue('Ada Lovelace')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByText('Your profile could not be loaded')).not.toBeInTheDocument()
    })
    expect(screen.queryByText('Identity service offline')).not.toBeInTheDocument()
  })

  it('shows a credits error with a Retry instead of spinning forever', async () => {
    creditsQueue = [
      () =>
        Promise.reject({
          response: { status: 500, data: { detail: 'Wallet service offline' } },
        }),
    ]
    const user = userEvent.setup()

    renderPage()

    expect(await screen.findByText('Wallet service offline')).toBeInTheDocument()
    expect(screen.queryByText('Loading credit information...')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /^retry$/i }))

    expect(await screen.findByText('42')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.queryByText('Wallet service offline')).not.toBeInTheDocument()
    })
    expect(
      api.get.mock.calls.filter(([url]) => url === '/api/credits/balance')
    ).toHaveLength(2)
  })
})
