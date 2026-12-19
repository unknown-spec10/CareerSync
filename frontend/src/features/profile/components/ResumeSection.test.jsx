import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import ResumeSection from './ResumeSection'
import { STARTER_ROLE_TEMPLATES } from '../utils/resumeTemplates'

const baseProps = {
  resumeData: {
    resume_filename: 'backend_cv.pdf',
    summary: 'Backend engineer focused on distributed systems.',
  },
  hasParsedResume: true,
  hasResumeFile: true,
  loadingResumeData: false,
  uploading: false,
  parsing: false,
  parseStatus: 'accepted',
  statusMessage: '',
  statusType: 'info',
  scorecard: { data: null, loading: false, error: '' },
  selectedJobId: '',
  onSelectJob: vi.fn(),
  recommendations: [],
  onScorecardRetry: vi.fn(),
  preview: {
    data: { previewUrl: '', downloadUrl: '/api/student/resume/preview?download=1', showPreview: false, activeUploadId: null },
    loading: false,
    error: '',
    toggle: vi.fn(),
    download: vi.fn(),
  },
}

const sampleResumes = [
  {
    id: 1,
    label: 'Backend Engineer Intern',
    file_name: 'backend_cv.pdf',
    is_primary: true,
    created_at: '2026-04-12T10:00:00Z',
    application_count: 3,
  },
  {
    id: 2,
    label: 'ML Research CV',
    file_name: 'ml_research.pdf',
    is_primary: false,
    created_at: '2026-04-14T10:00:00Z',
    application_count: 0,
  },
]

describe('ResumeSection (Multi-Resume Library)', () => {
  it('renders protection banner, library count, primary badge, and actions', async () => {
    const user = userEvent.setup()
    const onOpenUploadModal = vi.fn()
    const onSetPrimaryResume = vi.fn()
    const onRenameResume = vi.fn().mockResolvedValue(true)
    const onDeleteResume = vi.fn()

    render(
      <MemoryRouter>
        <ResumeSection
          {...baseProps}
          onOpenUploadModal={onOpenUploadModal}
          resumeLibrary={{ resumes: sampleResumes, maxResumes: 10, mutatingId: null, error: '' }}
          onRenameResume={onRenameResume}
          onSetPrimaryResume={onSetPrimaryResume}
          onDeleteResume={onDeleteResume}
        />
      </MemoryRouter>
    )

    expect(screen.getByText(/master profile protected/i)).toBeInTheDocument()
    expect(screen.getByText(/resume library \(2 of 10\)/i)).toBeInTheDocument()
    expect(screen.getByText('Backend Engineer Intern')).toBeInTheDocument()
    expect(screen.getByText('ML Research CV')).toBeInTheDocument()
    expect(screen.getByText('Primary')).toBeInTheDocument()
    expect(screen.getByText(/used in 3 applications/i)).toBeInTheDocument()
    expect(screen.getByText(/unused/i)).toBeInTheDocument()

    // Add Resume button opens upload modal
    await user.click(screen.getByRole('button', { name: /add resume/i }))
    expect(onOpenUploadModal).toHaveBeenCalledTimes(1)

    // Set as Primary only appears on non-primary row
    const setPrimaryButtons = screen.getAllByRole('button', { name: /set as primary/i })
    expect(setPrimaryButtons).toHaveLength(1)
    await user.click(setPrimaryButtons[0])
    expect(onSetPrimaryResume).toHaveBeenCalledWith(2)

    // Inline rename
    await user.click(screen.getByRole('button', { name: /rename ml research cv/i }))
    const input = screen.getByLabelText('Resume label')
    await user.clear(input)
    await user.type(input, 'AI Systems CV')
    await user.click(screen.getByRole('button', { name: /save resume label/i }))
    expect(onRenameResume).toHaveBeenCalledWith(2, 'AI Systems CV')

    // Delete referenced resume shows Archive Resume confirm dialog
    await user.click(screen.getByRole('button', { name: /delete backend engineer intern/i }))
    expect(screen.getByText(/archived from your library/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /archive resume/i }))
    expect(onDeleteResume).toHaveBeenCalledWith(sampleResumes[0])
  })

  it('disables Add Resume when the 10-resume library cap is reached', () => {
    const tenResumes = Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      label: `Resume ${i + 1}`,
      file_name: `cv_${i + 1}.pdf`,
      is_primary: i === 0,
      created_at: '2026-04-12T10:00:00Z',
      application_count: 0,
    }))

    render(
      <MemoryRouter>
        <ResumeSection
          {...baseProps}
          onOpenUploadModal={vi.fn()}
          resumeLibrary={{ resumes: tenResumes, maxResumes: 10, mutatingId: null, error: '' }}
        />
      </MemoryRouter>
    )

    expect(screen.getByText(/resume library \(10 of 10\)/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /add resume/i })).toBeDisabled()
  })

  it('shows Export PDF for a manual profile with zero uploaded files', async () => {
    const user = userEvent.setup()
    const onOpenBuilderModal = vi.fn()

    render(
      <MemoryRouter>
        <ResumeSection
          {...baseProps}
          resumeData={{ resume_filename: null, summary: 'Manual profile summary.' }}
          hasParsedResume
          hasResumeFile={false}
          onOpenUploadModal={vi.fn()}
          onOpenBuilderModal={onOpenBuilderModal}
          resumeLibrary={{ resumes: [], maxResumes: 10, mutatingId: null, error: '' }}
        />
      </MemoryRouter>
    )

    const exportButtons = screen.getAllByRole('button', { name: /export pdf/i })
    expect(exportButtons.length).toBeGreaterThanOrEqual(2)
    await user.click(exportButtons[0])
    expect(onOpenBuilderModal).toHaveBeenCalledTimes(1)
  })

  it('shows Build Resume in the empty state when no parsed profile exists', async () => {
    const user = userEvent.setup()
    const onStartManualBuild = vi.fn()

    render(
      <MemoryRouter>
        <ResumeSection
          {...baseProps}
          resumeData={null}
          hasParsedResume={false}
          hasResumeFile={false}
          onOpenUploadModal={vi.fn()}
          onStartManualBuild={onStartManualBuild}
          resumeLibrary={{ resumes: [], maxResumes: 10, mutatingId: null, error: '' }}
        />
      </MemoryRouter>
    )

    await user.click(screen.getByRole('button', { name: /build resume/i }))
    expect(onStartManualBuild).toHaveBeenCalledTimes(1)
  })

  it('renders #resume-summary when editing is true even if hasParsedResume is false', async () => {
    const user = userEvent.setup()
    const onSummaryChange = vi.fn()

    const { container } = render(
      <MemoryRouter>
        <ResumeSection
          {...baseProps}
          resumeData={null}
          hasParsedResume={false}
          hasResumeFile={false}
          editing
          summaryDraft="Custom student summary."
          onSummaryChange={onSummaryChange}
          onOpenUploadModal={vi.fn()}
          onStartManualBuild={vi.fn()}
          resumeLibrary={{ resumes: [], maxResumes: 10, mutatingId: null, error: '' }}
        />
      </MemoryRouter>
    )

    expect(container.querySelector('#resume-summary')).not.toBeNull()
    const textarea = screen.getByLabelText('Professional summary')
    expect(textarea).toHaveValue('Custom student summary.')
    expect(screen.queryByText(/starter template draft/i)).not.toBeInTheDocument()

    await user.type(textarea, '!')
    expect(onSummaryChange).toHaveBeenCalled()
  })

  it('shows starter-draft notice with a Clear action that clears and focuses the summary textarea', async () => {
    const user = userEvent.setup()
    const onSummaryChange = vi.fn()
    const starterSummary = STARTER_ROLE_TEMPLATES[0].summary

    render(
      <MemoryRouter>
        <ResumeSection
          {...baseProps}
          resumeData={null}
          hasParsedResume={false}
          hasResumeFile={false}
          editing
          summaryDraft={starterSummary}
          onSummaryChange={onSummaryChange}
          onOpenUploadModal={vi.fn()}
          resumeLibrary={{ resumes: [], maxResumes: 10, mutatingId: null, error: '' }}
        />
      </MemoryRouter>
    )

    expect(screen.getByText(/starter template draft/i)).toBeInTheDocument()
    const clearBtn = screen.getByRole('button', { name: /^clear$/i })
    await user.click(clearBtn)

    expect(onSummaryChange).toHaveBeenCalledWith('')
    expect(screen.getByLabelText('Professional summary')).toHaveFocus()
  })
})
