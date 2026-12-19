import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, Link, RouterProvider } from 'react-router-dom'
import StudentProfile from './StudentProfile'
import { STARTER_ROLE_TEMPLATES } from '../utils/resumeTemplates'
import ScrollableRegion from '../../../shared/components/ScrollableRegion'
import { expectSequentialHeadings } from '../../../test/headingOrder'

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
          costs: { full_interview: 10, learning_path: 10 },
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
      return Promise.resolve({ data: { recommended: [], more_matches: [] } })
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

const renderPage = (initialEntries = ['/student/profile'], { withNavLink = false } = {}) => {
  const router = createMemoryRouter(
    [
      {
        path: '/student/profile',
        element: (
          <>
            {withNavLink && <Link to="/student/dashboard">Go to Dashboard</Link>}
            <StudentProfile />
          </>
        ),
      },
      {
        path: '/student/dashboard',
        element: <div>Dashboard Destination</div>,
      },
    ],
    { initialEntries }
  )
  return { ...render(<RouterProvider router={router} />), router }
}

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

  it('shows a rejected header upload inline inside the modal instead of silently swallowing it', async () => {
    const user = userEvent.setup()
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.reject({
          response: { status: 400, data: { detail: 'Invalid file type. Supported: PDF, DOCX, TXT' } },
        })
      }
      return Promise.resolve({ data: {} })
    })

    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /upload resume/i }))
    const dialog = await screen.findByRole('dialog', { name: 'Add Resume to Library' })
    const input = within(dialog).getByLabelText(/resume file/i)
    fireEvent.change(input, { target: { files: [new File(['x'], 'bad.png', { type: 'image/png' })] } })
    fireEvent.submit(within(dialog).getByRole('button', { name: /add to library/i }).closest('form'))

    const message = await within(dialog).findByText('Invalid file type. Supported: PDF, DOCX, TXT')
    expect(message.closest('[role="alert"]')).not.toBeNull()
    expect(screen.getAllByText('Invalid file type. Supported: PDF, DOCX, TXT')).toHaveLength(1)
  })

  it('clears a rejected upload rate-limit alert when the upload modal is closed and reopened', async () => {
    const user = userEvent.setup()
    const RATE_LIMIT_MESSAGE = 'Upload rate limit reached. Wait a minute and try again.'
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.reject({
          response: { status: 429, data: { detail: RATE_LIMIT_MESSAGE } },
        })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /upload resume/i }))
    const dialog = await screen.findByRole('dialog', { name: 'Add Resume to Library' })
    fireEvent.change(within(dialog).getByLabelText(/resume file/i), {
      target: { files: [new File(['x'], 'too-many.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.submit(within(dialog).getByRole('button', { name: /add to library/i }).closest('form'))
    expect(await within(dialog).findByText(RATE_LIMIT_MESSAGE)).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: /close dialog/i }))
    await user.click(screen.getByRole('button', { name: /upload resume/i }))
    expect(screen.queryByText(RATE_LIMIT_MESSAGE)).not.toBeInTheDocument()
  })

  it('reads identity from the shared cache and never fetches credits itself', async () => {
    // The shell owns both the identity and the wallet; the profile is a
    // composition surface and must not become a second read path for either.
    const first = renderPage()
    expect(await screen.findByDisplayValue('Ada Lovelace')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledWith('/api/auth/me')
    expect(api.get).not.toHaveBeenCalledWith('/api/credits/balance')
    first.unmount()

    api.get.mockClear()
    renderPage()

    // A warm entry is rendered in place: mounting this page is not a second
    // request path for the key.
    expect(await screen.findByDisplayValue('Ada Lovelace')).toBeInTheDocument()
    expect(api.get).not.toHaveBeenCalledWith('/api/auth/me')
    expect(api.get).not.toHaveBeenCalledWith('/api/credits/balance')
  })

  it('sends the opaque applicant_id, never the numeric DB id, to recommendations', async () => {
    const opaque = 'app_' + 'b'.repeat(32)
    resumePayload = { ...parsedResume, applicant_id: opaque, id: 7 }

    renderPage()

    await screen.findByDisplayValue('Ada Lovelace')
    await waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(`/api/recommendations/${opaque}?more_limit=0`)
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
    expect(download.getAttribute('href')).toContain('/api/student/resume/preview?download=1')
    expect(download.getAttribute('href')).not.toContain('token=')
    expect(download).not.toHaveAttribute('target', '_blank')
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
    clearQueryCache()
    resumePayload = { resume_filename: 'old_upload.pdf' }
    renderPage()
    expect(
      await screen.findByText('Your file is uploaded, but nothing has been parsed yet')
    ).toBeInTheDocument()
    expect(screen.queryByText('No resume uploaded yet')).not.toBeInTheDocument()
  })

  it('keeps the download anchor Bearer-only and mints the preview token on demand with invalidateCache: false', async () => {
    const user = userEvent.setup()
    renderPage()

    const download = await screen.findByRole('link', { name: /download/i })
    // Preview token must NOT be minted eagerly on mount.
    expect(api.post).not.toHaveBeenCalledWith(
      '/api/student/resume/preview-token',
      expect.anything(),
      expect.anything()
    )
    expect(api.post).not.toHaveBeenCalledWith('/api/student/resume/preview-token')

    // The anchor cannot send a header; its click handler downloads through the
    // authenticated client, so neither preview token nor session JWT is in href.
    const downloadHref = download.getAttribute('href')
    expect(downloadHref).toContain('/api/student/resume/preview?download=1')
    expect(downloadHref).not.toContain('token=')
    expect(downloadHref).not.toContain(SESSION_JWT)

    await user.click(screen.getByRole('button', { name: /view preview/i }))

    expect(api.post).toHaveBeenCalledWith('/api/student/resume/preview-token', null, {
      invalidateCache: false,
    })

    const iframe = await screen.findByTitle('Resume Preview')
    const src = iframe.getAttribute('src')
    expect(src).toContain(`token=${PREVIEW_TOKEN}`)
    expect(src).not.toContain(SESSION_JWT)
  })

  it('dispatches GET /api/student/resume/scorecard on mount before GET /api/student/profile resolves and fetches it once', async () => {
    let resolveProfile
    const profilePromise = new Promise((resolve) => {
      resolveProfile = resolve
    })

    api.get.mockImplementation((url) => {
      if (url === '/api/auth/me') return Promise.resolve({ data: meResponse })
      if (url === '/api/student/profile') return profilePromise
      if (url === '/api/student/resume/scorecard') {
        return Promise.resolve({ data: scorecardPayload })
      }
      if (url.startsWith('/api/recommendations/')) {
        return Promise.resolve({ data: { recommended: [], more_matches: [] } })
      }
      return Promise.reject(new Error(`unexpected GET ${url}`))
    })

    renderPage()

    // Scorecard GET starts on mount even while /api/student/profile is still pending.
    await waitFor(() => {
      expect(
        api.get.mock.calls.filter(([url]) => url === '/api/student/resume/scorecard')
      ).toHaveLength(1)
    })

    // Resolving /api/student/profile transitions resumeData null -> parsedResume
    // without triggering a duplicate scorecard fetch or an eager preview-token POST.
    await act(async () => {
      resolveProfile({ data: parsedResume })
    })

    expect(await screen.findByText('ATS Resume Grader')).toBeInTheDocument()
    expect(screen.getByText('78%')).toBeInTheDocument()
    expect(
      api.get.mock.calls.filter(([url]) => url === '/api/student/resume/scorecard')
    ).toHaveLength(1)
    expect(api.post).not.toHaveBeenCalled()
  })

  it('keeps the empty state when there is no parsed resume and the speculative scorecard returns 404', async () => {
    resumePayload = {}
    scorecardQueue = [
      () => Promise.reject({ response: { status: 404, data: { detail: 'No parsed resume found' } } }),
    ]

    renderPage()

    expect(await screen.findByText('No resume uploaded yet')).toBeInTheDocument()
    expect(screen.queryByText('No parsed resume found')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /download/i })).not.toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalled()
  })

  it('refreshes the scorecard once and invalidates a minted preview token after saving profile edits', async () => {
    const user = userEvent.setup()
    api.post
      .mockResolvedValueOnce({ data: { preview_token: 'tok-before-save' } })
      .mockResolvedValueOnce({ data: { preview_token: 'tok-after-save' } })
    api.patch.mockResolvedValue({ data: { ...parsedResume, skills: ['Python', 'React', 'Go'] } })

    renderPage()
    await screen.findByText('ATS Resume Grader')
    expect(
      api.get.mock.calls.filter(([url]) => url === '/api/student/resume/scorecard')
    ).toHaveLength(1)

    // Mint a preview token before editing.
    await user.click(screen.getByRole('button', { name: /view preview/i }))
    expect((await screen.findByTitle('Resume Preview')).getAttribute('src')).toContain(
      'token=tok-before-save'
    )

    // Save profile edits -> scorecard refreshes once, preview closes & cached token invalidates.
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.type(screen.getByLabelText('Add a skill'), 'Go{enter}')
    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])

    await waitFor(() => {
      expect(
        api.get.mock.calls.filter(([url]) => url === '/api/student/resume/scorecard')
      ).toHaveLength(2)
    })
    expect(screen.queryByTitle('Resume Preview')).not.toBeInTheDocument()

    // Reopening preview mints a fresh token rather than reusing tok-before-save.
    await user.click(screen.getByRole('button', { name: /view preview/i }))
    expect((await screen.findByTitle('Resume Preview')).getAttribute('src')).toContain(
      'token=tok-after-save'
    )
  })

  it('refreshes the scorecard once and invalidates a minted preview token after a new resume parses', async () => {
    const user = userEvent.setup()
    let previewPostCount = 0
    api.post.mockImplementation((url) => {
      if (url === '/api/student/resume/preview-token') {
        previewPostCount += 1
        return Promise.resolve({ data: { preview_token: `tok-upload-${previewPostCount}` } })
      }
      if (url === '/api/upload/resume') {
        return Promise.resolve({ data: { applicant_id: parsedResume.applicant_id } })
      }
      if (url.startsWith('/parse/')) {
        return Promise.resolve({ data: { status: 'completed' } })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderPage()
    await screen.findByText('ATS Resume Grader')
    expect(
      api.get.mock.calls.filter(([url]) => url === '/api/student/resume/scorecard')
    ).toHaveLength(1)

    // Open preview before uploading a new resume.
    await user.click(screen.getByRole('button', { name: /view preview/i }))
    expect((await screen.findByTitle('Resume Preview')).getAttribute('src')).toContain(
      'token=tok-upload-1'
    )

    // Upload a new resume via header modal with master-profile sync -> scorecard refreshes once after parse settles & preview token resets.
    await user.click(screen.getByRole('button', { name: /upload resume/i }))
    const dialog = await screen.findByRole('dialog', { name: 'Add Resume to Library' })
    fireEvent.change(within(dialog).getByLabelText(/resume file/i), {
      target: { files: [new File(['resume'], 'updated.pdf', { type: 'application/pdf' })] },
    })
    await user.click(within(dialog).getByLabelText(/also update my master profile/i))
    fireEvent.submit(within(dialog).getByRole('button', { name: /upload & update profile/i }).closest('form'))

    await waitFor(() => {
      expect(
        api.get.mock.calls.filter(([url]) => url === '/api/student/resume/scorecard')
      ).toHaveLength(2)
    })
    expect(
      await screen.findByText('Resume uploaded and your master profile has been updated.')
    ).toBeInTheDocument()
    expect(screen.queryByTitle('Resume Preview')).not.toBeInTheDocument()

    // Reopening preview mints a new token.
    await user.click(screen.getByRole('button', { name: /view preview/i }))
    expect((await screen.findByTitle('Resume Preview')).getAttribute('src')).toContain(
      'token=tok-upload-2'
    )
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

  it('restores the discarded draft when Cancel is clicked', async () => {
    const user = userEvent.setup()
    renderPage()

    const nameInput = await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.clear(nameInput)
    await user.type(nameInput, 'Grace Hopper')
    expect(screen.getByDisplayValue('Grace Hopper')).toBeInTheDocument()

    await user.click(screen.getAllByRole('button', { name: /^cancel$/i })[0])
    const discardDialog = await screen.findByRole('dialog', { name: /discard unsaved changes/i })
    await user.click(within(discardDialog).getByRole('button', { name: /discard changes/i }))

    // Cancel discards the edit: the disabled inputs show what was on screen
    // before editing started, not the abandoned draft.
    expect(screen.getByDisplayValue('Ada Lovelace')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('Grace Hopper')).not.toBeInTheDocument()
    expect(screen.getByDisplayValue('Ada Lovelace')).toBeDisabled()
    expect(api.patch).not.toHaveBeenCalled()

    // …and a later Save must persist the restored value, never the discarded one.
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.type(screen.getByLabelText('Add a skill'), 'SQL{enter}')
    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/student/profile',
        expect.objectContaining({
          personal: {
            name: 'Ada Lovelace',
            phone: '+911234567890',
            location: 'Pune',
          },
        })
      )
    })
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

  it('keeps the saved location on screen after Save without a page reload', async () => {
    const user = userEvent.setup()
    // The real /auth/me has no `location`: it lives on the applicant row.
    meResponse = { ...me, location: undefined }
    resumePayload = { ...parsedResume, personal_info: { location: 'Pune' } }
    api.patch.mockImplementation((url, payload) => {
      // The server writes the city on the applicant row, which the resume read
      // reports on the next GET.
      const loc = payload.personal?.location ?? payload.location
      const nm = payload.personal?.name ?? payload.name
      const ph = payload.personal?.phone ?? payload.phone
      resumePayload = {
        ...resumePayload,
        personal_info: { ...resumePayload.personal_info, location: loc },
      }
      meResponse = { ...meResponse, name: nm, phone: ph }
      return Promise.resolve({ data: resumePayload })
    })

    renderPage()
    expect(await screen.findByDisplayValue('Pune')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    const locationInput = screen.getByLabelText('Location')
    await user.clear(locationInput)
    await user.type(locationInput, 'Chennai')
    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/student/profile',
        expect.objectContaining({
          personal: {
            name: 'Ada Lovelace',
            phone: '+911234567890',
            location: 'Chennai',
          },
        })
      )
    })
    expect(await screen.findByDisplayValue('Chennai')).toBeInTheDocument()
    expect(screen.getByLabelText('Location').value).toBe('Chennai')

    // A later background revalidation of the shared user entry must not bring
    // back the pre-save value now that editing has ended.
    act(() => {
      invalidate(CACHE_KEYS.user)
    })
    await waitFor(() => {
      expect(api.get.mock.calls.filter(([url]) => url === '/api/auth/me')).toHaveLength(3)
    })
    expect(screen.getByLabelText('Location').value).toBe('Chennai')
  })

  it('round-trips special characters as literal text, never &lt;…&gt;', async () => {
    const user = userEvent.setup()
    const malicious = '<img src=x onerror="window.__xss=1">'
    meResponse = { ...me, name: malicious }

    const { container } = renderPage()
    const nameInput = await screen.findByLabelText('Full Name')
    expect(nameInput.value).toBe(malicious)
    expect(nameInput.value).not.toContain('&lt;')

    // The server value is raw; React escaping must keep it inert in the DOM.
    expect(container.querySelector('img[onerror]')).toBeNull()

    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.clear(nameInput)
    await user.type(nameInput, `${malicious}!`)
    await user.clear(nameInput)
    await user.type(nameInput, malicious)
    await user.type(screen.getByLabelText('Add a skill'), 'SQL{enter}')
    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/student/profile',
        expect.objectContaining({
          personal: {
            name: malicious,
            phone: '+911234567890',
            location: 'Pune',
          },
        })
      )
    })
    expect(screen.getByLabelText('Full Name').value).toBe(malicious)
    expect(screen.getByLabelText('Full Name').value).not.toContain('&lt;')
    expect(container.querySelector('img[onerror]')).toBeNull()
  })

  it('scrolls to #resume, focuses ATS Resume Grader, and shows Back to Dashboard when opened with #resume', async () => {
    const scrollIntoViewMock = vi.fn()
    const originalScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoViewMock

    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockReturnValue({ matches: false })

    try {
      renderPage([{ pathname: '/student/profile', hash: '#resume', state: { from: '/student/dashboard' } }])

      const graderHeading = await screen.findByRole('heading', { name: /ats resume grader/i })
      await waitFor(() => {
        expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
      })
      await waitFor(() => {
        expect(graderHeading).toHaveFocus()
      })

      const backLink = screen.getByRole('link', { name: /back to dashboard/i })
      expect(backLink).toHaveAttribute('href', '/student/dashboard')

      const resumeNavLink = screen.getByRole('link', { name: /^resume$/i })
      expect(resumeNavLink).toHaveAttribute('aria-current', 'location')
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView
      window.matchMedia = originalMatchMedia
    }
  })

  it('respects prefers-reduced-motion when scrolling to #resume', async () => {
    const scrollIntoViewMock = vi.fn()
    const originalScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoViewMock

    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockReturnValue({ matches: true })

    try {
      renderPage(['/student/profile#resume'])

      await screen.findByRole('heading', { name: /ats resume grader/i })
      await waitFor(() => {
        expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: 'auto', block: 'start' })
      })
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView
      window.matchMedia = originalMatchMedia
    }
  })

  it('omits Back to Dashboard inside #resume when visited without #resume or dashboard state', async () => {
    renderPage(['/student/profile'])

    await screen.findByRole('heading', { name: /ats resume grader/i })
    expect(screen.queryByRole('link', { name: /back to dashboard/i })).not.toBeInTheDocument()
  })

  it('opens directly in edit mode for ?setup=manual and ?edit=true', async () => {
    const first = renderPage(['/student/profile?setup=manual'])
    expect((await screen.findAllByRole('button', { name: /save changes/i })).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /add education/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /add experience/i })).toBeEnabled()
    expect(screen.getByLabelText('Add a skill')).toBeInTheDocument()
    first.unmount()

    renderPage(['/student/profile?edit=true'])
    expect((await screen.findAllByRole('button', { name: /save changes/i })).length).toBeGreaterThan(0)
  })

  it('confirms and completes browser Back from deep-linked edit mode without clearing the query first', async () => {
    const user = userEvent.setup()
    const { router } = renderPage(['/student/dashboard', '/student/profile?edit=true'])
    await screen.findByDisplayValue('Ada Lovelace')
    expect(screen.getAllByRole('button', { name: /save changes/i }).length).toBeGreaterThan(0)

    await user.type(screen.getByLabelText('Add a skill'), 'Rust{enter}')

    await act(async () => {
      await router.navigate(-1)
    })
    const dialog = await screen.findByRole('dialog', { name: /leave without saving/i })
    await user.click(within(dialog).getByRole('button', { name: /discard & leave/i }))

    expect(await screen.findByText('Dashboard Destination')).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/student/dashboard')
  })

  it('clears the manual-setup query param after saving or discarding deep-linked edits', async () => {
    const user = userEvent.setup()
    api.patch.mockResolvedValue({ data: { ...parsedResume, skills: ['Python', 'React', 'Go'] } })
    const { router, unmount } = renderPage(['/student/profile?setup=manual'])
    await screen.findByDisplayValue('Ada Lovelace')
    expect(router.state.location.search).toContain('setup=manual')
    await user.type(screen.getByLabelText('Add a skill'), 'Go{enter}')

    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])
    expect(await screen.findByText('Profile updated successfully')).toBeInTheDocument()
    expect(router.state.location.search).toBe('')
    unmount()

    const second = renderPage(['/student/profile?edit=true'])
    await screen.findByDisplayValue('Ada Lovelace')
    await user.type(screen.getByLabelText('Add a skill'), 'Rust{enter}')
    const stickyBar = screen.getByRole('region', { name: /unsaved profile changes/i })
    await user.click(within(stickyBar).getByRole('button', { name: /^cancel$/i }))
    const dialog = await screen.findByRole('dialog', { name: /discard unsaved changes/i })
    await user.click(within(dialog).getByRole('button', { name: /discard changes/i }))
    expect(second.router.state.location.search).toBe('')
  })

  it('adds, edits, and deletes skills, education, and experience inline and discards on Cancel', async () => {
    const user = userEvent.setup()
    api.patch.mockImplementation((_url, payload) =>
      Promise.resolve({
        data: {
          ...parsedResume,
          skills: payload.skills,
          education: payload.education,
          experience: payload.experience,
          llm_provenance: { manual_edit: true, source: 'resume' },
        },
      })
    )

    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))

    // Add a skill and remove an existing skill
    await user.type(screen.getByLabelText('Add a skill'), 'TypeScript{enter}')
    expect(screen.getByText('TypeScript')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /remove react/i }))
    expect(screen.queryByText('React')).not.toBeInTheDocument()

    // Add an education record
    await user.click(screen.getByRole('button', { name: /add education/i }))
    const eduInstitution = screen.getByLabelText('Institution')
    await user.type(eduInstitution, 'Stanford University')
    await user.type(screen.getByLabelText('Degree'), 'MS')
    await user.click(within(eduInstitution.closest('form')).getByRole('button', { name: /^add$/i }))
    expect(screen.getByText('Stanford University')).toBeInTheDocument()

    // Cancel discards all section edits after confirmation
    await user.click(screen.getAllByRole('button', { name: /^cancel$/i })[0])
    const discardDialog = await screen.findByRole('dialog', { name: /discard unsaved changes/i })
    await user.click(within(discardDialog).getByRole('button', { name: /discard changes/i }))
    expect(screen.queryByText('TypeScript')).not.toBeInTheDocument()
    expect(screen.getByText('React')).toBeInTheDocument()
    expect(screen.queryByText('Stanford University')).not.toBeInTheDocument()

    // Re-enter edit mode, add experience & skill, and save
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.type(screen.getByLabelText('Add a skill'), 'Docker{enter}')
    await user.click(screen.getByRole('button', { name: /add experience/i }))
    const expTitle = screen.getByLabelText('Job Title')
    await user.type(expTitle, 'Intern')
    await user.type(screen.getByLabelText('Company'), 'FinStack')
    await user.click(within(expTitle.closest('form')).getByRole('button', { name: /^add$/i }))
    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])

    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/student/profile',
        expect.objectContaining({
          skills: ['Python', 'React', 'Docker'],
          experience: expect.arrayContaining([
            expect.objectContaining({ title: 'Intern', company: 'FinStack' }),
          ]),
        })
      )
    })
  })

  it('protects manual edits by default and sends sync_profile=false from the Add Resume modal', async () => {
    const user = userEvent.setup()
    resumePayload = {
      ...parsedResume,
      llm_provenance: { manual_edit: true, source: 'manual' },
    }
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.resolve({
          data: {
            applicant_id: parsedResume.applicant_id,
            upload_id: 22,
            label: 'ML CV',
            is_primary: false,
            profile_synced: false,
          },
        })
      }
      if (url === '/api/student/resume/preview-token') {
        return Promise.resolve({ data: { preview_token: PREVIEW_TOKEN } })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')

    // Protection banner is visible in the Resume section
    expect(screen.getByText(/master profile protected/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /add resume/i }))
    const syncCheckbox = await screen.findByLabelText(/also update my master profile/i)
    expect(syncCheckbox).not.toBeChecked()

    fireEvent.change(document.querySelector('#resume-file'), {
      target: { files: [new File(['resume'], 'new.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.change(screen.getByLabelText(/resume label/i), {
      target: { value: 'ML CV' },
    })
    fireEvent.submit(screen.getByRole('button', { name: /add to library/i }).closest('form'))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/api/upload/resume',
        expect.any(FormData),
        expect.any(Object)
      )
    })
    const formData = api.post.mock.calls.find(([u]) => u === '/api/upload/resume')[1]
    expect(formData.get('label')).toBe('ML CV')
    expect(formData.get('sync_profile')).toBe('false')
    expect(api.post).not.toHaveBeenCalledWith(
      expect.stringMatching(/^\/parse\//),
      expect.anything(),
      expect.anything()
    )
    expect(
      await screen.findByText('Resume added to your library. Your master profile was not modified.')
    ).toBeInTheDocument()
  })

  it('opens the unified ResumeUploadModal from the ProfileHeader Upload Resume button', async () => {
    const user = userEvent.setup()
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.resolve({
          data: {
            applicant_id: parsedResume.applicant_id,
            upload_id: 29,
            label: 'Header CV',
            is_primary: false,
            profile_synced: false,
          },
        })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')

    await user.click(screen.getByRole('button', { name: /upload resume/i }))
    const dialog = await screen.findByRole('dialog', { name: 'Add Resume to Library' })
    expect(within(dialog).getByLabelText(/also update my master profile/i)).not.toBeChecked()
    fireEvent.change(within(dialog).getByLabelText(/resume file/i), {
      target: { files: [new File(['resume'], 'header_cv.pdf', { type: 'application/pdf' })] },
    })
    fireEvent.submit(within(dialog).getByRole('button', { name: /add to library/i }).closest('form'))

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Add Resume to Library' })).not.toBeInTheDocument()
    })
    const formData = api.post.mock.calls.find(([u]) => u === '/api/upload/resume')[1]
    expect(formData.get('label')).toBe('header cv')
    expect(formData.get('sync_profile')).toBe('false')
    expect(
      await screen.findByText('Resume added to your library. Your master profile was not modified.')
    ).toBeInTheDocument()
  })

  const pickCalendarDate = async (user, trigger, { month, year, dayLabel }) => {
    await user.click(trigger)
    const calendar = screen.getByRole('dialog')
    if (year) await user.selectOptions(within(calendar).getByLabelText('Year'), String(year))
    if (month) await user.selectOptions(within(calendar).getByLabelText('Month'), String(month))
    await user.click(within(calendar).getByRole('button', { name: dayLabel }))
  }

  it('uses themed calendar pickers for education/experience and stores ISO dates plus Present', async () => {
    const user = userEvent.setup()
    api.patch.mockImplementation((_url, payload) =>
      Promise.resolve({
        data: {
          ...parsedResume,
          skills: payload.skills,
          education: payload.education,
          experience: payload.experience,
        },
      })
    )

    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))

    // Existing legacy parsed dates open in normalized, themed calendars.
    await user.click(screen.getByRole('button', { name: 'Edit MIT' }))
    const eduForm = screen.getByLabelText('Institution').closest('form')
    const eduStart = within(eduForm).getByRole('button', { name: /start date/i })
    const eduEnd = within(eduForm).getByRole('button', { name: /end date/i })
    expect(eduStart).toHaveTextContent('Jan 1, 2018')
    expect(eduEnd).toHaveTextContent('Jan 1, 2022')

    await pickCalendarDate(user, eduStart, {
      month: 8,
      year: 2018,
      dayLabel: 'Aug 15, 2018',
    })
    await pickCalendarDate(user, eduEnd, {
      month: 5,
      year: 2022,
      dayLabel: 'May 10, 2022',
    })
    await user.click(within(eduForm).getByRole('button', { name: /^update$/i }))
    expect(screen.getByText('Aug 15, 2018 - May 10, 2022')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /add experience/i }))
    const expForm = screen.getByLabelText('Job Title').closest('form')
    await user.type(screen.getByLabelText('Job Title'), 'Intern')
    await user.type(screen.getByLabelText('Company'), 'FinStack')
    const expStart = within(expForm).getByRole('button', { name: /start date/i })
    await pickCalendarDate(user, expStart, {
      month: 5,
      year: 2025,
      dayLabel: 'May 1, 2025',
    })
    await user.click(within(expForm).getByLabelText('I currently work here'))
    expect(within(expForm).getByRole('button', { name: /end date/i })).toBeDisabled()
    await user.click(within(expForm).getByRole('button', { name: /^add$/i }))

    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])
    await waitFor(() => {
      expect(api.patch).toHaveBeenCalledWith(
        '/api/student/profile',
        expect.objectContaining({
          education: expect.arrayContaining([
            expect.objectContaining({
              institution: 'MIT',
              start_date: '2018-08-15',
              end_date: '2022-05-10',
            }),
          ]),
          experience: expect.arrayContaining([
            expect.objectContaining({
              title: 'Intern',
              company: 'FinStack',
              start_date: '2025-05-01',
              end_date: 'Present',
            }),
          ]),
        })
      )
    })
  })

  it('disables end dates earlier than the start date in the calendar', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.click(screen.getByRole('button', { name: /add education/i }))
    const eduForm = screen.getByLabelText('Institution').closest('form')
    await user.type(screen.getByLabelText('Institution'), 'New College')
    const eduStart = within(eduForm).getByRole('button', { name: /start date/i })
    await pickCalendarDate(user, eduStart, {
      month: 5,
      year: 2025,
      dayLabel: 'May 10, 2025',
    })

    const eduEnd = within(eduForm).getByRole('button', { name: /end date/i })
    await user.click(eduEnd)
    const endCalendar = screen.getByRole('dialog', { name: 'End Date calendar' })
    expect(within(endCalendar).getByRole('button', { name: 'May 9, 2025' })).toBeDisabled()
    expect(within(endCalendar).getByRole('button', { name: 'May 10, 2025' })).toBeEnabled()
    await user.click(within(endCalendar).getByRole('button', { name: 'May 20, 2025' }))
    await user.click(within(eduForm).getByRole('button', { name: /^add$/i }))
    expect(screen.getByText('New College')).toBeInTheDocument()
    expect(screen.getByText('May 10, 2025 - May 20, 2025')).toBeInTheDocument()
  })

  it('surfaces the backend detail when saving the profile fails', async () => {
    const user = userEvent.setup()
    api.patch.mockRejectedValue({
      response: { status: 422, data: { detail: 'Experience title and company must not be blank' } },
    })
    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.type(screen.getByLabelText('Add a skill'), 'Go{enter}')
    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])

    expect(
      await screen.findByText('Experience title and company must not be blank')
    ).toBeInTheDocument()
  })

  it('renders ATS grader and inline Upload Resume card with no fake file card or preview token call for manual profiles', async () => {
    resumePayload = {
      ...parsedResume,
      resume_filename: null,
      summary: 'Ada Lovelace with skills in Python, React.',
      llm_provenance: { manual_edit: true, source: 'manual' },
    }

    renderPage()

    const resumeSection = await waitFor(() => {
      const el = document.getElementById('resume')
      expect(el).not.toBeNull()
      expect(within(el).getByText('ATS Resume Grader')).toBeInTheDocument()
      return el
    })

    expect(within(resumeSection).getByText('Ada Lovelace with skills in Python, React.')).toBeInTheDocument()
    expect(within(resumeSection).getByText('No resume file attached')).toBeInTheDocument()
    expect(within(resumeSection).getByRole('button', { name: /upload resume/i })).toBeInTheDocument()

    expect(within(resumeSection).queryByText('Your uploaded resume')).not.toBeInTheDocument()
    expect(within(resumeSection).queryByRole('button', { name: /view preview/i })).not.toBeInTheDocument()
    expect(within(resumeSection).queryByRole('link', { name: /download/i })).not.toBeInTheDocument()
    expect(api.post).not.toHaveBeenCalledWith('/api/student/resume/preview-token')
  })

  it('uploads a resume from #resume on a manual profile via Add Resume modal and shows file card with Add Resume', async () => {
    const user = userEvent.setup()
    resumePayload = {
      ...parsedResume,
      resume_filename: null,
      llm_provenance: { manual_edit: true, source: 'manual' },
    }

    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        resumePayload = {
          ...parsedResume,
          resume_filename: 'ada_cv.pdf',
          llm_provenance: { manual_edit: false, source: 'resume' },
        }
        return Promise.resolve({
          data: {
            applicant_id: parsedResume.applicant_id,
            upload_id: 11,
            label: 'Ada CV',
            is_primary: true,
            profile_synced: true,
          },
        })
      }
      if (url.startsWith('/parse/')) {
        return Promise.resolve({ data: { status: 'completed' } })
      }
      if (url === '/api/student/resume/preview-token') {
        return Promise.resolve({ data: { preview_token: PREVIEW_TOKEN } })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    renderPage()

    const resumeSection = await waitFor(() => {
      const el = document.getElementById('resume')
      expect(el).not.toBeNull()
      expect(within(el).getByText('No resume file attached')).toBeInTheDocument()
      return el
    })

    await user.click(within(resumeSection).getByRole('button', { name: /upload resume/i }))
    fireEvent.change(document.querySelector('#resume-file'), {
      target: { files: [new File(['resume'], 'ada_cv.pdf', { type: 'application/pdf' })] },
    })
    await user.click(screen.getByLabelText(/also update my master profile/i))
    fireEvent.submit(screen.getByRole('button', { name: /upload & update profile/i }).closest('form'))

    await waitFor(() => {
      expect(within(resumeSection).getByText(/ada_cv\.pdf/i)).toBeInTheDocument()
    })
    expect(within(resumeSection).getByRole('button', { name: /view preview/i })).toBeInTheDocument()
    expect(within(resumeSection).getByRole('link', { name: /download/i })).toBeInTheDocument()
    expect(within(resumeSection).getByRole('button', { name: /add resume/i })).toBeInTheDocument()
    expect(within(resumeSection).queryByText('No resume file attached')).not.toBeInTheDocument()
  })

  it('reaches 100% completeness immediately when parsed resume includes education[].cgpa and all editable sections', async () => {
    resumePayload = {
      ...parsedResume,
      education: [{ ...parsedResume.education[0], cgpa: '8.9 / 10' }],
      skills: [
        'Python',
        'React',
        'TypeScript',
        'SQL',
        'Docker',
        'FastAPI',
        'Git',
        'Linux',
        'REST',
        'Testing',
      ],
      experience: [
        parsedResume.experience[0],
        { title: 'Intern', company: 'Beta Labs', start_date: '2021', end_date: '2022' },
      ],
    }

    renderPage()
    expect(await screen.findByText('100%')).toBeInTheDocument()
    expect(screen.getByText(/profile complete!/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /add cgpa/i })).not.toBeInTheDocument()
  })

  it('jumps to the target section and activates edit mode when a missing-item link is clicked', async () => {
    const user = userEvent.setup()
    const scrollIntoViewMock = vi.fn()
    const originalScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoViewMock

    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockReturnValue({ matches: false })

    try {
      renderPage()
      await screen.findByDisplayValue('Ada Lovelace')

      const cgpaLink = screen.getByRole('button', { name: 'Add CGPA (Education)' })
      await user.click(cgpaLink)

      expect(screen.getByRole('region', { name: /profile editing controls/i })).toBeInTheDocument()
      expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView
      window.matchMedia = originalMatchMedia
    }
  })

  it('shows a sticky bottom bar while editing, disables Save while saving, and restores snapshot on Cancel', async () => {
    const user = userEvent.setup()
    let resolvePatch
    api.patch.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve
        })
    )

    renderPage()
    const nameInput = await screen.findByDisplayValue('Ada Lovelace')

    // Hidden when not editing
    expect(
      screen.queryByRole('region', { name: /profile editing controls|unsaved profile changes/i })
    ).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /edit profile/i }))

    const stickyBar = screen.getByRole('region', { name: /profile editing controls/i })
    expect(within(stickyBar).getByText(/editing profile · no changes yet/i)).toBeInTheDocument()
    expect(within(stickyBar).getByRole('button', { name: /save changes/i })).toBeDisabled()

    // Modify name -> sticky bar flips to dirty and Cancel asks for confirmation
    await user.clear(nameInput)
    await user.type(nameInput, 'Katherine Johnson')
    const dirtyStickyBar = screen.getByRole('region', { name: /unsaved profile changes/i })
    expect(within(dirtyStickyBar).getByText(/1 section edited · unsaved changes/i)).toBeInTheDocument()
    await user.click(within(dirtyStickyBar).getByRole('button', { name: /^cancel$/i }))
    const discardDialog = await screen.findByRole('dialog', { name: /discard unsaved changes/i })
    await user.click(within(discardDialog).getByRole('button', { name: /discard changes/i }))

    expect(screen.getByDisplayValue('Ada Lovelace')).toBeInTheDocument()
    expect(
      screen.queryByRole('region', { name: /profile editing controls|unsaved profile changes/i })
    ).not.toBeInTheDocument()

    // Re-enter edit mode, edit, and save via sticky bar -> Save Changes is disabled while in-flight
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.type(screen.getByLabelText('Add a skill'), 'Go{enter}')
    const activeStickyBar = screen.getByRole('region', { name: /unsaved profile changes/i })
    const stickySaveBtn = within(activeStickyBar).getByRole('button', { name: /save changes/i })

    await user.click(stickySaveBtn)
    expect(stickySaveBtn).toBeDisabled()

    await act(async () => {
      resolvePatch({ data: parsedResume })
    })

    await waitFor(() => {
      expect(
        screen.queryByRole('region', { name: /profile editing controls|unsaved profile changes/i })
      ).not.toBeInTheDocument()
    })
  })

  it('shows inline processing banners and keeps existing resume data visible when profile loads with parse_status processing', async () => {
    meResponse = { ...me, location: 'Bengaluru, Karnataka' }
    resumePayload = {
      ...parsedResume,
      resume_filename: 'Priya_Sharma_Resume_2026.pdf',
      parse_status: 'processing',
      parse_updated_at: '2026-12-15T10:00:00.000Z',
    }

    renderPage()

    expect(await screen.findByText('Bengaluru, Karnataka')).toBeInTheDocument()
    expect(
      screen.getByText(
        /Updating your profile from Priya_Sharma_Resume_2026\.pdf\. Your saved location and job preferences are preserved\./i
      )
    ).toBeInTheDocument()
    expect(screen.getByText(/Resume parsing is in progress/i)).toBeInTheDocument()

    // Previous resume summary and ATS scorecard remain visible while parsing.
    expect(screen.getByText(parsedResume.summary)).toBeInTheDocument()
    expect(await screen.findByText(/78/)).toBeInTheDocument()

    // Upload Resume button is disabled while processing.
    expect(screen.getByRole('button', { name: /upload resume/i })).toBeDisabled()
  })

  it('shows inline failed banners and keeps previous resume data visible when profile loads with parse_status failed', async () => {
    resumePayload = {
      ...parsedResume,
      parse_status: 'failed',
      parse_updated_at: '2026-12-15T10:00:00.000Z',
    }

    renderPage()

    expect(await screen.findByText(parsedResume.summary)).toBeInTheDocument()
    expect(
      screen.getByText(/We could not parse your latest resume upload/i).closest('[role="alert"]')
    ).not.toBeNull()
    expect(
      screen.getByText(/Your latest resume upload failed to parse/i).closest('[role="alert"]')
    ).not.toBeNull()

    // Upload Resume button remains enabled so the student can upload a replacement file.
    expect(screen.getByRole('button', { name: /upload resume/i })).not.toBeDisabled()
  })

  it('registers --scroll-pad-bottom on an enclosing ScrollableRegion while editing and resets to 0px when edit mode closes', async () => {
    const user = userEvent.setup()
    const router = createMemoryRouter(
      [
        {
          path: '/student/profile',
          element: (
            <ScrollableRegion as="main" id="main-content" data-testid="main-scrollport">
              <StudentProfile />
            </ScrollableRegion>
          ),
        },
      ],
      { initialEntries: ['/student/profile'] }
    )
    render(<RouterProvider router={router} />)

    await screen.findByDisplayValue('Ada Lovelace')
    const main = screen.getByTestId('main-scrollport')
    expect(['', '0px']).toContain(main.style.getPropertyValue('--scroll-pad-bottom'))

    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    const stickyBar = screen.getByRole('region', { name: /profile editing controls/i })

    stickyBar.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 1000,
      bottom: 64,
      width: 1000,
      height: 64,
      toJSON: () => ({}),
    })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })

    // 64px bar height + 16px buffer = 80px
    expect(main.style.getPropertyValue('--scroll-pad-bottom')).toBe('80px')

    await user.click(within(stickyBar).getByRole('button', { name: /^cancel$/i }))
    expect(main.style.getPropertyValue('--scroll-pad-bottom')).toBe('0px')
  })

  it('triggers non-blocking POST /api/applicant/{id}/generate-recommendations and refreshes recommendations after it settles when recommendations_refresh_needed is true', async () => {
    const user = userEvent.setup()
    let resolveGenerate
    api.post.mockImplementation((url) => {
      if (url === `/api/applicant/${parsedResume.id}/generate-recommendations`) {
        return new Promise((resolve) => {
          resolveGenerate = resolve
        })
      }
      if (url === '/api/student/resume/preview-token') {
        return Promise.resolve({ data: { preview_token: PREVIEW_TOKEN } })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })
    api.patch.mockResolvedValue({
      data: {
        ...parsedResume,
        skills: ['Python', 'React', 'Go'],
        recommendations_refresh_needed: true,
      },
    })

    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await waitFor(() => {
      expect(
        api.get.mock.calls.filter(([url]) => url.startsWith('/api/recommendations/'))
      ).toHaveLength(1)
    })

    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.type(screen.getByLabelText('Add a skill'), 'Go{enter}')
    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])

    // Form exits edit mode and shows success toast without waiting for the follow-up POST.
    expect(await screen.findByText('Profile updated successfully')).toBeInTheDocument()
    expect(
      screen.queryByRole('region', { name: /profile editing controls|unsaved profile changes/i })
    ).not.toBeInTheDocument()

    // Follow-up POST fires without bypass_cooldown.
    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        `/api/applicant/${parsedResume.id}/generate-recommendations`
      )
    })
    // Recommendations reload waits until the follow-up POST settles.
    expect(
      api.get.mock.calls.filter(([url]) => url.startsWith('/api/recommendations/'))
    ).toHaveLength(1)

    await act(async () => {
      resolveGenerate({ data: { status: 'success', job_recommendations_count: 5 } })
    })

    await waitFor(() => {
      expect(
        api.get.mock.calls.filter(([url]) => url.startsWith('/api/recommendations/'))
      ).toHaveLength(2)
    })
  })

  it('skips POST /api/applicant/{id}/generate-recommendations when recommendations_refresh_needed is false', async () => {
    const user = userEvent.setup()
    api.patch.mockResolvedValue({
      data: {
        ...parsedResume,
        skills: ['Python', 'React', 'SQL'],
        recommendations_refresh_needed: false,
      },
    })

    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.type(screen.getByLabelText('Add a skill'), 'SQL{enter}')
    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])

    expect(await screen.findByText('Profile updated successfully')).toBeInTheDocument()
    await waitFor(() => {
      expect(
        api.get.mock.calls.filter(([url]) => url.startsWith('/api/recommendations/'))
      ).toHaveLength(2)
    })
    expect(api.post).not.toHaveBeenCalledWith(
      expect.stringContaining('/generate-recommendations')
    )
  })

  it('keeps the saved profile state intact and still succeeds when the follow-up generate-recommendations call rejects', async () => {
    const user = userEvent.setup()
    api.post.mockImplementation((url) => {
      if (url === `/api/applicant/${parsedResume.id}/generate-recommendations`) {
        return Promise.reject({
          response: { status: 500, data: { detail: 'Recommendation engine unavailable' } },
        })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })
    api.patch.mockResolvedValue({
      data: {
        ...parsedResume,
        skills: ['Python', 'React', 'Rust'],
        recommendations_refresh_needed: true,
      },
    })

    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.type(screen.getByLabelText('Add a skill'), 'Rust{enter}')
    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])

    expect(await screen.findByText('Profile updated successfully')).toBeInTheDocument()
    expect(screen.queryByText('Recommendation engine unavailable')).not.toBeInTheDocument()
    expect(screen.queryByText('Failed to update profile')).not.toBeInTheDocument()
    expect(screen.getByText('Rust')).toBeInTheDocument()

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        `/api/applicant/${parsedResume.id}/generate-recommendations`
      )
    })
    await waitFor(() => {
      expect(
        api.get.mock.calls.filter(([url]) => url.startsWith('/api/recommendations/'))
      ).toHaveLength(2)
    })
  })

  it('maintains sequential heading levels across header, sidebar, and all six profile sections', async () => {
    const user = userEvent.setup()
    const { container } = renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await screen.findByRole('heading', { level: 3, name: /ats resume grader/i })

    const viewOutline = expectSequentialHeadings(container)
    expect(viewOutline.some((h) => h.level === 2 && h.text === 'Personal Information')).toBe(true)
    expect(viewOutline.some((h) => h.level === 2 && h.text === 'Security & Account')).toBe(true)
    expect(viewOutline.some((h) => h.level === 3 && h.text === 'Change Password')).toBe(true)

    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await screen.findByRole('heading', { level: 2, name: /quick-start profile setup/i })
    expectSequentialHeadings(container)

  })

  it('keeps the personal email read-only with a Manage in Security link and restores pending email on reload', async () => {
    meResponse = {
      ...me,
      pending_email: 'ada.personal@gmail.com',
      is_verified: true,
    }

    renderPage()

    const emailInput = await screen.findByDisplayValue('ada@example.com')
    expect(emailInput).toBeDisabled()

    const manageLink = screen.getByRole('link', { name: /manage in security/i })
    expect(manageLink).toHaveAttribute('href', '#change-email')

    expect(screen.getByText(/is eligible, a verification code has been sent/i)).toBeInTheDocument()
    expect(screen.getByText('ada.personal@gmail.com')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /cancel request/i })).toBeInTheDocument()
  })

  it('starts clean on Edit Profile, disables Save Changes, and exits immediately on Cancel without a modal', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')

    await user.click(screen.getByRole('button', { name: /edit profile/i }))

    const stickyBar = screen.getByRole('region', { name: /profile editing controls/i })
    expect(within(stickyBar).getByText('Editing profile · No changes yet')).toBeInTheDocument()
    for (const saveBtn of screen.getAllByRole('button', { name: /save changes/i })) {
      expect(saveBtn).toBeDisabled()
    }

    // Cancel exits immediately with no confirmation dialog when no edits were made.
    await user.click(screen.getAllByRole('button', { name: /^cancel$/i })[0])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('region', { name: /profile editing controls|unsaved profile changes/i })
    ).not.toBeInTheDocument()
  })

  it('tracks edited section count across multiple sections and guards Cancel with Keep Editing vs Discard Changes', async () => {
    const user = userEvent.setup()
    renderPage()
    const nameInput = await screen.findByDisplayValue('Ada Lovelace')

    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.clear(nameInput)
    await user.type(nameInput, 'Ada Byron')
    expect(screen.getByText('1 section edited · Unsaved changes')).toBeInTheDocument()

    await user.type(screen.getByLabelText('Add a skill'), 'TypeScript{enter}')
    expect(screen.getByText('2 sections edited · Unsaved changes')).toBeInTheDocument()
    for (const saveBtn of screen.getAllByRole('button', { name: /save changes/i })) {
      expect(saveBtn).toBeEnabled()
    }

    // Clicking Cancel opens ConfirmDialog; Keep Editing preserves all edits.
    await user.click(screen.getAllByRole('button', { name: /^cancel$/i })[0])
    const dialog = await screen.findByRole('dialog', { name: /discard unsaved changes/i })
    const keepEditingBtn = within(dialog).getByRole('button', { name: /keep editing/i })
    expect(keepEditingBtn).toHaveFocus()
    await user.click(keepEditingBtn)

    expect(screen.queryByRole('dialog', { name: /discard unsaved changes/i })).not.toBeInTheDocument()
    expect(screen.getByDisplayValue('Ada Byron')).toBeInTheDocument()
    expect(screen.getByText('TypeScript')).toBeInTheDocument()

    // Clicking Cancel from the sticky bar and choosing Discard Changes restores the snapshot.
    const stickyBar = screen.getByRole('region', { name: /unsaved profile changes/i })
    await user.click(within(stickyBar).getByRole('button', { name: /^cancel$/i }))
    const dialogAgain = await screen.findByRole('dialog', { name: /discard unsaved changes/i })
    await user.click(within(dialogAgain).getByRole('button', { name: /discard changes/i }))

    expect(screen.getByDisplayValue('Ada Lovelace')).toBeInTheDocument()
    expect(screen.queryByText('TypeScript')).not.toBeInTheDocument()
  })

  it('blocks in-app route navigation and browser Back while dirty, allows hash anchors, and bypasses after save', async () => {
    const user = userEvent.setup()
    api.patch.mockResolvedValue({ data: { ...parsedResume, skills: ['Python', 'React', 'Go'] } })

    const { router } = renderPage(['/student/dashboard', '/student/profile'], { withNavLink: true })
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))

    // Clean navigation is not blocked: edit a skill to make it dirty.
    await user.type(screen.getByLabelText('Add a skill'), 'Go{enter}')

    // Clicking an in-page ProfileSidebar hash anchor does NOT trigger the leave dialog.
    const educationAnchor = screen.getByRole('link', { name: /^education$/i })
    expect(educationAnchor).toHaveAttribute('href', '#education')
    await user.click(educationAnchor)
    expect(screen.queryByRole('dialog', { name: /leave without saving/i })).not.toBeInTheDocument()

    // Clicking an in-app route link while dirty opens the leave confirmation dialog.
    await user.click(screen.getByRole('link', { name: /go to dashboard/i }))
    const leaveDialog = await screen.findByRole('dialog', { name: /leave without saving/i })
    expect(within(leaveDialog).getByText(/skills/i)).toBeInTheDocument()

    // Keep Editing stays on profile with edits intact.
    await user.click(within(leaveDialog).getByRole('button', { name: /keep editing/i }))
    expect(screen.queryByRole('dialog', { name: /leave without saving/i })).not.toBeInTheDocument()
    expect(screen.getByText('Go')).toBeInTheDocument()

    // Browser Back while dirty also opens the leave confirmation dialog.
    await act(async () => {
      await router.navigate(-1)
    })
    const backDialog = await screen.findByRole('dialog', { name: /leave without saving/i })
    await user.click(within(backDialog).getByRole('button', { name: /keep editing/i }))
    expect(screen.queryByRole('dialog', { name: /leave without saving/i })).not.toBeInTheDocument()

    // Saving bypasses the blocker so subsequent navigation proceeds immediately.
    await user.click(screen.getAllByRole('button', { name: /save changes/i })[0])
    expect(await screen.findByText('Profile updated successfully')).toBeInTheDocument()

    await user.click(screen.getByRole('link', { name: /go to dashboard/i }))
    expect(await screen.findByText('Dashboard Destination')).toBeInTheDocument()
  })

  it('navigates away and discards edits when Discard & Leave is confirmed in the route-leave dialog', async () => {
    const user = userEvent.setup()
    renderPage(['/student/profile'], { withNavLink: true })
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.type(screen.getByLabelText('Add a skill'), 'Go{enter}')

    await user.click(screen.getByRole('link', { name: /go to dashboard/i }))
    const leaveDialog = await screen.findByRole('dialog', { name: /leave without saving/i })
    await user.click(within(leaveDialog).getByRole('button', { name: /discard & leave/i }))

    expect(await screen.findByText('Dashboard Destination')).toBeInTheDocument()
  })

  it('registers a beforeunload warning only while editing with unsaved changes', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')

    // Not editing -> beforeunload is not prevented.
    const cleanBeforeEdit = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanBeforeEdit)
    expect(cleanBeforeEdit.defaultPrevented).toBe(false)

    // Editing but clean -> beforeunload is not prevented.
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    const cleanWhileEditing = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanWhileEditing)
    expect(cleanWhileEditing.defaultPrevented).toBe(false)

    // Editing and dirty -> beforeunload IS prevented.
    await user.type(screen.getByLabelText('Add a skill'), 'Go{enter}')
    const dirtyUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyUnload)
    expect(dirtyUnload.defaultPrevented).toBe(true)
  })

  it('confirms before applying a starter template over existing sections and applies immediately when all four sections are empty', async () => {
    const user = userEvent.setup()
    const first = renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))

    // Existing parsed resume has Skills, Education, Experience, and Summary -> dialog opens.
    await user.click(screen.getByRole('button', { name: /software engineer intern/i }))
    const overwriteDialog = await screen.findByRole('dialog', {
      name: /replace current profile sections/i,
    })
    expect(
      within(overwriteDialog).getByText(
        /Skills, Education, Experience, and Summary drafts/i
      )
    ).toBeInTheDocument()

    // Keep Current Draft leaves existing draft untouched.
    await user.click(within(overwriteDialog).getByRole('button', { name: /keep current draft/i }))
    expect(
      screen.queryByRole('dialog', { name: /replace current profile sections/i })
    ).not.toBeInTheDocument()
    expect(screen.getByText('MIT')).toBeInTheDocument()

    // Confirming Replace Sections loads the template.
    await user.click(screen.getByRole('button', { name: /software engineer intern/i }))
    const confirmDialog = await screen.findByRole('dialog', {
      name: /replace current profile sections/i,
    })
    await user.click(within(confirmDialog).getByRole('button', { name: /replace sections/i }))
    expect(await screen.findByText('Your University Name')).toBeInTheDocument()
    first.unmount()

    // When all four target sections are empty, applying a template requires no dialog.
    resumePayload = { skills: [], education: [], experience: [], summary: '' }
    clearQueryCache()
    renderPage()
    await screen.findByDisplayValue('Ada Lovelace')
    await user.click(screen.getByRole('button', { name: /edit profile/i }))
    await user.click(screen.getByRole('button', { name: /data & ml analyst/i }))

    expect(
      screen.queryByRole('dialog', { name: /replace current profile sections/i })
    ).not.toBeInTheDocument()
    expect(await screen.findByText('Data Analytics Intern')).toBeInTheDocument()
  })

  it('renders #resume-summary during manual Build Resume setup and shows a starter-draft notice until edited or cleared', async () => {
    const user = userEvent.setup()
    resumePayload = {}
    scorecardQueue = [
      () => Promise.reject({ response: { status: 404, data: { detail: 'No parsed resume found' } } }),
    ]

    const { container } = renderPage()
    const buildBtn = await screen.findByRole('button', { name: /build resume/i })
    await user.click(buildBtn)

    // Summary editor is immediately visible even though hasParsedResume is false.
    expect(container.querySelector('#resume-summary')).not.toBeNull()
    const summaryInput = screen.getByLabelText('Professional summary')
    expect(summaryInput).toHaveValue('')
    expect(screen.queryByText(/starter template draft/i)).not.toBeInTheDocument()

    // Applying a starter template fills #resume-summary and displays the starter-draft notice.
    const firstTemplate = STARTER_ROLE_TEMPLATES[0]
    await user.click(screen.getByRole('button', { name: firstTemplate.label }))
    expect(summaryInput).toHaveValue(firstTemplate.summary)
    expect(screen.getByText(/starter template draft/i)).toBeInTheDocument()

    // Clicking Clear clears the starter summary, hides the notice, and focuses the textarea.
    await user.click(screen.getByRole('button', { name: /^clear$/i }))
    expect(summaryInput).toHaveValue('')
    expect(summaryInput).toHaveFocus()
    expect(screen.queryByText(/starter template draft/i)).not.toBeInTheDocument()

    // Re-applying over populated template sections asks for confirmation, then
    // the starter-draft notice returns and editing in place dismisses it.
    await user.click(screen.getByRole('button', { name: firstTemplate.label }))
    const replaceDialog = await screen.findByRole('dialog', {
      name: /replace current profile sections/i,
    })
    await user.click(within(replaceDialog).getByRole('button', { name: /replace sections/i }))
    expect(screen.getByText(/starter template draft/i)).toBeInTheDocument()
    await user.type(summaryInput, ' Experienced with GraphQL.')
    expect(screen.queryByText(/starter template draft/i)).not.toBeInTheDocument()
  })

  it('defers Edit Summary scorecard jump until #resume-summary mounts, respects reduced motion, and focuses the textarea', async () => {
    const user = userEvent.setup()
    const scrollIntoViewMock = vi.fn()
    const originalScrollIntoView = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoViewMock

    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockReturnValue({ matches: true })

    resumePayload = { ...parsedResume, summary: '' }
    scorecardQueue = [
      () =>
        Promise.resolve({
          data: {
            ...scorecardPayload,
            suggestions: ['Add a concise professional summary at the top of your resume.'],
          },
        }),
    ]

    try {
      const { container } = renderPage()
      const editSummaryBtn = await screen.findByRole('button', { name: /edit summary/i })

      // Before clicking, editing is false and summary is empty, so #resume-summary is not mounted.
      expect(container.querySelector('#resume-summary')).toBeNull()

      await user.click(editSummaryBtn)

      const summaryInput = await screen.findByLabelText('Professional summary')
      await waitFor(() => {
        expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: 'auto', block: 'start' })
      })
      await waitFor(() => {
        expect(summaryInput).toHaveFocus()
      })
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView
      window.matchMedia = originalMatchMedia
    }
  })
})
