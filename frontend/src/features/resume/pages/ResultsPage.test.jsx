import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import ResultsPage from './ResultsPage'
import { expectSequentialHeadings } from '../../../test/headingOrder'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn() },
}))

import api from '../../../shared/api/api'

const renderResults = () =>
  render(
    <MemoryRouter initialEntries={['/results/app_1']}>
      <Routes>
        <Route path="/results/:applicantId" element={<ResultsPage />} />
        <Route path="/student/dashboard" element={<div>STUDENT DASHBOARD</div>} />
        <Route path="/student/profile" element={<div>STUDENT PROFILE</div>} />
        <Route path="/" element={<div>HOME</div>} />
      </Routes>
    </MemoryRouter>
  )

const parsedPayload = {
  parsed_data: {
    personal_info: { name: 'Jane Doe', email: 'jane@x.com' },
    education: [{ institution: 'MIT', degree: 'BSc', cgpa: '8.9', year_start: '2020', year_end: '2024' }],
    skills: [{ name: 'React' }, { name: 'Python' }],
    experience: [],
    projects: [],
    llm_confidence: 0.92,
  },
}

describe('ResultsPage — resume analysis surface', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders parsed sections from /api/applicant/:id with readable metadata text', async () => {
    api.get.mockResolvedValueOnce({ data: parsedPayload })
    renderResults()

    expect(await screen.findByText('Resume Analysis Results')).toBeInTheDocument()
    expect(screen.getByText('Jane Doe')).toBeInTheDocument()
    expect(screen.getByText('MIT')).toBeInTheDocument()
    // Skill chips render from real data
    expect(screen.getByText('React')).toBeInTheDocument()
    expect(screen.getByText('Python')).toBeInTheDocument()
  })

  it('shows an honest error card with Retry and Back to Dashboard actions when loading fails', async () => {
    api.get.mockRejectedValueOnce({ response: { status: 404, data: { detail: 'Applicant not found' } } })
    const { container } = renderResults()

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Error Loading Results' })
    ).toBeInTheDocument()
    expectSequentialHeadings(container)
    expect(screen.getByText('Applicant not found')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^retry$/i })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /back to dashboard/i }))
    expect(await screen.findByText('STUDENT DASHBOARD')).toBeInTheDocument()
  })

  it('recovers when clicking Retry on the error card without a full page reload', async () => {
    api.get
      .mockRejectedValueOnce({ response: { status: 503, data: { detail: 'Temporary outage' } } })
      .mockResolvedValueOnce({ data: parsedPayload })
    renderResults()

    expect(await screen.findByText('Temporary outage')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /^retry$/i }))

    expect(await screen.findByText('Resume Analysis Results')).toBeInTheDocument()
    expect(screen.getByText('Jane Doe')).toBeInTheDocument()
    expect(api.get).toHaveBeenCalledTimes(2)
    expect(api.get).toHaveBeenNthCalledWith(2, '/api/applicant/app_1')
  })

  it('routes header Back to Dashboard to /student/dashboard and links View ATS Scorecard to /student/profile#resume', async () => {
    api.get.mockResolvedValueOnce({ data: parsedPayload })
    renderResults()

    await screen.findByText('Resume Analysis Results')

    const scorecardLink = screen.getByRole('link', { name: /view ats scorecard/i })
    expect(scorecardLink).toHaveAttribute('href', '/student/profile#resume')

    await userEvent.click(screen.getByRole('button', { name: /back to dashboard/i }))
    expect(await screen.findByText('STUDENT DASHBOARD')).toBeInTheDocument()
  })

  it('translates known parser flags into plain language and omits raw internal tokens', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        ...parsedPayload,
        flags: [
          'thin_text_fallback',
          'all_pages_scanned',
          'parse_error',
          'unusual_scale',
          'date_inconsistent',
          'low_confidence:0.512',
          'ocr_engine:rapidocr',
          'unrecognized_internal_token',
        ],
      },
    })
    renderResults()

    await screen.findByText('Resume Analysis Results')
    expect(screen.getByText('Resume Parse Notices')).toBeInTheDocument()
    expect(screen.getByText(/fallback reader/i)).toBeInTheDocument()
    expect(screen.getByText(/scanned image/i)).toBeInTheDocument()
    expect(screen.getByText(/unusual scale/i)).toBeInTheDocument()
    expect(screen.getByText(/out of order/i)).toBeInTheDocument()

    // Zero raw snake_case tokens may appear anywhere in the rendered page
    for (const rawToken of [
      'thin_text_fallback',
      'all_pages_scanned',
      'parse_error',
      'unusual_scale',
      'date_inconsistent',
      'low_confidence',
      'ocr_engine',
      'unrecognized_internal_token',
    ]) {
      expect(screen.queryByText(new RegExp(rawToken, 'i'))).not.toBeInTheDocument()
    }
  })

  it('omits the parse notices panel when only unrecognized tokens are present', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        ...parsedPayload,
        flags: ['internal_debug_flag_only'],
        needs_review: false,
      },
    })
    renderResults()

    await screen.findByText('Resume Analysis Results')
    expect(screen.queryByText('Resume Parse Notices')).not.toBeInTheDocument()
    expect(screen.queryByText(/internal_debug_flag_only/i)).not.toBeInTheDocument()
  })

  it('does not render the removed Export Report button (dead-UI regression)', async () => {
    api.get.mockResolvedValueOnce({ data: parsedPayload })
    renderResults()
    await screen.findByText('Resume Analysis Results')

    expect(screen.queryByRole('button', { name: /export report/i })).not.toBeInTheDocument()
  })

  it('does not fabricate 0% accuracy when the payload has no confidence field', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        parsed_data: { personal_info: { name: 'Jane Doe' }, skills: [{ name: 'React' }] },
        // The real applicant read has per-section data but no llm_confidence.
        per_section_confidence: { name: 0.8 },
      },
    })
    renderResults()

    await screen.findByText('Resume Analysis Results')
    expect(screen.queryByText(/0%/)).not.toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.getByText('Not available')).toBeInTheDocument()
  })

  it('shows the real overall_confidence when the applicant read reports it', async () => {
    api.get.mockResolvedValueOnce({
      data: { parsed_data: { overall_confidence: 0.73, skills: [] } },
    })
    renderResults()

    await screen.findByText('Resume Analysis Results')
    expect(screen.getByText('73%')).toBeInTheDocument()
    expect(screen.getByText('Overall Accuracy')).toBeInTheDocument()
  })

  it('keeps the left summary rail sticky on desktop only', async () => {
    api.get.mockResolvedValueOnce({ data: parsedPayload })
    renderResults()

    await screen.findByText('Resume Analysis Results')
    // The rail is the lg:col-span-1 grid item; locate it via a
    // class-substring selector (no layout engine needed — asserts the
    // Tailwind sticky contract, not computed position).
    const rail = screen.getByText('Personal Information').closest('[class*="lg:col-span-1"]')
    expect(rail).not.toBeNull()
    expect(rail.className).toMatch(/lg:sticky/)
    expect(rail.className).toMatch(/lg:top-6/)
    expect(rail.className).toMatch(/(^|\s)self-start(\s|$)/)
    // Must NOT be unconditionally sticky: below the lg breakpoint the
    // layout collapses to one column, so only the `lg:` variant may exist.
    expect(rail.className).not.toMatch(/(^|\s)sticky(\s|$)/)
  })

  it('shows a Fix Issues in Profile link to /student/profile?edit=true when parse flags exist', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        ...parsedPayload,
        flags: ['Low confidence in education dates'],
        needs_review: true,
      },
    })
    renderResults()

    expect(await screen.findByText('Resume Parse Notices')).toBeInTheDocument()
    const fixLink = screen.getByRole('link', { name: /fix issues in profile/i })
    expect(fixLink).toHaveAttribute('href', '/student/profile?edit=true')
  })

  it('maintains sequential heading levels when Resume Parse Notices and result sections render', async () => {
    api.get.mockResolvedValueOnce({
      data: {
        ...parsedPayload,
        flags: ['Low confidence in education dates'],
        needs_review: true,
      },
    })

    const { container } = renderResults()
    await screen.findByRole('heading', { level: 2, name: 'Resume Parse Notices' })
    const outline = expectSequentialHeadings(container)
    expect(outline.some((h) => h.level === 2 && h.text === 'Personal Information')).toBe(true)
  })
})
