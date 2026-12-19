import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import ApplyReviewModal from './ApplyReviewModal'
import { clearQueryCache } from '../../../shared/hooks/useCachedQuery'

vi.mock('../../../shared/api/api', () => ({
  default: { get: vi.fn(), post: vi.fn() },
}))

import api from '../../../shared/api/api'

const sampleJob = {
  id: 11,
  title: 'Software Engineer Intern',
  company: 'Acme Cloud Systems',
  location_city: 'Bengaluru',
  work_type: 'hybrid',
}

const sampleProfile = {
  applicant_id: 'app_123',
  display_name: 'Aarav Sharma',
  resume_filename: 'Aarav_Sharma_Resume_2026.pdf',
  personal_info: {
    name: 'Aarav Sharma',
    email: 'aarav@college.edu',
  },
  skills: [
    { name: 'Python' },
    { name: 'React' },
    { name: 'SQL' },
  ],
}

const renderModal = (props = {}) =>
  render(
    <MemoryRouter>
      <ApplyReviewModal
        isOpen
        job={sampleJob}
        onClose={vi.fn()}
        onSubmit={vi.fn()}
        {...props}
      />
    </MemoryRouter>
  )

describe('ApplyReviewModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearQueryCache()
    api.get.mockResolvedValue({ data: sampleProfile })
  })

  afterEach(() => {
    clearQueryCache()
    vi.restoreAllMocks()
  })

  it('displays role summary, active resume filename, contact summary, parsed skills, and Update Resume link', async () => {
    renderModal()

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Review your application')).toBeInTheDocument()
    expect(within(dialog).getByText('Software Engineer Intern')).toBeInTheDocument()
    expect(within(dialog).getByText('Acme Cloud Systems · Bengaluru · Hybrid')).toBeInTheDocument()

    expect(await within(dialog).findByText('Aarav_Sharma_Resume_2026.pdf')).toBeInTheDocument()
    expect(within(dialog).getByText('Aarav Sharma · aarav@college.edu')).toBeInTheDocument()
    expect(within(dialog).getByText('Python')).toBeInTheDocument()
    expect(within(dialog).getByText('React')).toBeInTheDocument()
    expect(within(dialog).getByText('SQL')).toBeInTheDocument()

    const updateLink = within(dialog).getByRole('link', { name: /update resume/i })
    expect(updateLink).toHaveAttribute('href', '/student/profile')
  })

  it('prompts to upload a resume and disables submit when no applicant profile exists', async () => {
    api.get.mockResolvedValueOnce({
      data: { applicant_id: null, id: null, resume_filename: null, skills: [] },
    })

    renderModal()

    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText(/no resume uploaded yet/i)).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: /upload resume/i })).toHaveAttribute(
      'href',
      '/student/profile'
    )
    expect(within(dialog).getByRole('button', { name: /submit application/i })).toBeDisabled()
  })

  it('updates live character count and trims cover letter text on submit', async () => {
    const onSubmit = vi.fn()
    renderModal({ initialProfile: sampleProfile, onSubmit })

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('0 / 5,000')).toBeInTheDocument()

    const textarea = within(dialog).getByLabelText(/cover letter \(optional\)/i)
    await userEvent.type(textarea, '  Excited for this backend role!  ')
    expect(within(dialog).getByText('34 / 5,000')).toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('button', { name: /submit application/i }))
    expect(onSubmit).toHaveBeenCalledWith('Excited for this backend role!')
  })

  it('normalizes whitespace-only cover letter to null on submit', async () => {
    const onSubmit = vi.fn()
    renderModal({ initialProfile: sampleProfile, onSubmit })

    const dialog = await screen.findByRole('dialog')
    const textarea = within(dialog).getByLabelText(/cover letter \(optional\)/i)
    await userEvent.type(textarea, '   \n  ')

    await userEvent.click(within(dialog).getByRole('button', { name: /submit application/i }))
    expect(onSubmit).toHaveBeenCalledWith(null)
  })

  it('keeps busy footer actions focusable with aria-disabled/aria-busy and announces submission and paused close via LiveRegion', async () => {
    const onClose = vi.fn()
    const onSubmit = vi.fn()
    const { rerender } = renderModal({
      initialProfile: sampleProfile,
      isSubmitting: true,
      onClose,
      onSubmit,
    })

    const dialog = await screen.findByRole('dialog')
    const cancelBtn = within(dialog).getByRole('button', { name: /cancel/i })
    const submitBtn = within(dialog).getByRole('button', { name: /submitting/i })
    const closeBtn = within(dialog).getByRole('button', { name: /close dialog/i })

    expect(cancelBtn).not.toBeDisabled()
    expect(cancelBtn).toHaveAttribute('aria-disabled', 'true')
    expect(cancelBtn).toHaveAttribute('aria-busy', 'true')

    expect(submitBtn).not.toBeDisabled()
    expect(submitBtn).toHaveAttribute('aria-disabled', 'true')
    expect(submitBtn).toHaveAttribute('aria-busy', 'true')

    submitBtn.focus()
    expect(submitBtn).toHaveFocus()
    fireEvent.click(submitBtn)
    expect(onSubmit).not.toHaveBeenCalled()
    expect(
      within(dialog)
        .getAllByRole('status')
        .some((el) => el.textContent.includes('Submitting your application…'))
    ).toBe(true)

    // Clicking Cancel while submitting does not close and announces the block.
    fireEvent.click(cancelBtn)
    expect(onClose).not.toHaveBeenCalled()
    expect(
      within(dialog)
        .getAllByRole('status')
        .some((el) => el.textContent.includes('Submission in progress. Closing is paused'))
    ).toBe(true)

    // Close control stays accessible and announces that closing is paused while submitting.
    fireEvent.click(closeBtn)
    expect(onClose).not.toHaveBeenCalled()
    expect(
      within(dialog)
        .getAllByRole('status')
        .some((el) => el.textContent.includes('Submission in progress. Closing is paused'))
    ).toBe(true)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()

    // Once the work finishes, the stale blocked-close announcement is cleared.
    rerender(
      <MemoryRouter>
        <ApplyReviewModal
          isOpen
          job={sampleJob}
          onClose={onClose}
          onSubmit={onSubmit}
          initialProfile={sampleProfile}
          isSubmitting={false}
        />
      </MemoryRouter>
    )
    await waitFor(() =>
      expect(
        within(dialog)
          .getAllByRole('status')
          .some((el) => el.textContent.includes('Closing is paused'))
      ).toBe(false)
    )
  })

  it('renders inline retryable alert if profile fetch fails', async () => {
    api.get
      .mockRejectedValueOnce({
        response: { status: 500, data: { detail: 'Profile service unavailable' } },
      })
      .mockResolvedValueOnce({ data: sampleProfile })

    renderModal()

    const dialog = await screen.findByRole('dialog')
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Profile service unavailable')

    await userEvent.click(within(dialog).getByRole('button', { name: /retry/i }))
    await waitFor(() => {
      expect(within(dialog).getByText('Aarav_Sharma_Resume_2026.pdf')).toBeInTheDocument()
    })
  })

  it('hides the resume selector for single-resume users and separates master profile skills from the attached resume card', async () => {
    const singleResume = [
      {
        id: 10,
        label: 'ML & Systems Resume',
        file_name: 'aarav_ml_systems_2026.pdf',
        is_primary: true,
      },
    ]

    renderModal({
      initialProfile: sampleProfile,
      resumes: singleResume,
      selectedUploadId: '10',
    })

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByLabelText(/resume to attach/i)).not.toBeInTheDocument()

    const resumeCard = within(dialog).getByTestId('attached-resume-card')
    expect(within(resumeCard).getByText('ML & Systems Resume')).toBeInTheDocument()
    expect(within(resumeCard).getByText('aarav_ml_systems_2026.pdf')).toBeInTheDocument()
    expect(within(resumeCard).getByText('Primary')).toBeInTheDocument()
    expect(within(resumeCard).queryByText('Python')).not.toBeInTheDocument()

    const skillsSection = within(dialog).getByRole('region', { name: /profile skills/i })
    expect(within(skillsSection).getByText(/from your careersync profile/i)).toBeInTheDocument()
    expect(within(skillsSection).getByText('Python')).toBeInTheDocument()
    expect(within(skillsSection).getByText('React')).toBeInTheDocument()
    expect(within(skillsSection).getByText('SQL')).toBeInTheDocument()
  })

  it('shows the resume selector for multi-resume users and updates label, filename, and Primary badge on selection while keeping master profile skills separate', async () => {
    const multipleResumes = [
      {
        id: 10,
        label: 'ML & Systems Resume',
        file_name: 'aarav_ml_systems_2026.pdf',
        is_primary: true,
      },
      {
        id: 11,
        label: 'Infra & SRE Resume',
        file_name: 'aarav_infra_sre_2026.pdf',
        is_primary: false,
      },
    ]
    const onUploadIdChange = vi.fn()

    const { rerender } = render(
      <MemoryRouter>
        <ApplyReviewModal
          isOpen
          job={sampleJob}
          initialProfile={sampleProfile}
          resumes={multipleResumes}
          selectedUploadId="10"
          onUploadIdChange={onUploadIdChange}
          onClose={vi.fn()}
          onSubmit={vi.fn()}
        />
      </MemoryRouter>
    )

    const dialog = await screen.findByRole('dialog')
    const select = within(dialog).getByLabelText(/resume to attach/i)
    expect(select).toHaveValue('10')

    let resumeCard = within(dialog).getByTestId('attached-resume-card')
    expect(within(resumeCard).getByText('ML & Systems Resume')).toBeInTheDocument()
    expect(within(resumeCard).getByText('aarav_ml_systems_2026.pdf')).toBeInTheDocument()
    expect(within(resumeCard).getByText('Primary')).toBeInTheDocument()

    await userEvent.selectOptions(select, '11')
    expect(onUploadIdChange).toHaveBeenCalledWith('11')

    rerender(
      <MemoryRouter>
        <ApplyReviewModal
          isOpen
          job={sampleJob}
          initialProfile={sampleProfile}
          resumes={multipleResumes}
          selectedUploadId="11"
          onUploadIdChange={onUploadIdChange}
          onClose={vi.fn()}
          onSubmit={vi.fn()}
        />
      </MemoryRouter>
    )

    resumeCard = within(dialog).getByTestId('attached-resume-card')
    expect(within(resumeCard).getByText('Infra & SRE Resume')).toBeInTheDocument()
    expect(within(resumeCard).getByText('aarav_infra_sre_2026.pdf')).toBeInTheDocument()
    expect(within(resumeCard).queryByText('Primary')).not.toBeInTheDocument()
    expect(within(resumeCard).queryByText('Python')).not.toBeInTheDocument()

    const skillsSection = within(dialog).getByRole('region', { name: /profile skills/i })
    expect(within(skillsSection).getByText(/from your careersync profile/i)).toBeInTheDocument()
    expect(within(skillsSection).getByText('Python')).toBeInTheDocument()
    expect(within(skillsSection).getByText('React')).toBeInTheDocument()
    expect(within(skillsSection).getByText('SQL')).toBeInTheDocument()
  })

  it('allows manual-only students to generate and attach a PDF resume directly inside the modal', async () => {
    const manualProfile = {
      applicant_id: 'app_manual_99',
      display_name: 'Meera Iyer',
      resume_filename: null,
      personal_info: { name: 'Meera Iyer', email: 'meera@college.edu' },
      skills: [{ name: 'Python' }, { name: 'SQL' }],
      education: [{ institution: 'NIT Trichy', degree: 'B.Tech' }],
      experience: [],
    }
    const createdResume = {
      id: 42,
      label: 'Software Engineer Intern Resume',
      file_name: 'Software_Engineer_Intern_Resume.pdf',
      is_primary: true,
      created_at: '2026-12-17T10:00:00Z',
      application_count: 0,
    }
    api.post.mockResolvedValueOnce({ data: createdResume })

    const onUploadIdChange = vi.fn()
    const onResumeGenerated = vi.fn()

    renderModal({
      initialProfile: manualProfile,
      resumes: [],
      onUploadIdChange,
      onResumeGenerated,
    })

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/no resume uploaded yet/i)).toBeInTheDocument()

    const generateBtn = within(dialog).getByRole('button', { name: /generate pdf from profile/i })
    await userEvent.click(generateBtn)

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/api/student/resumes/generate',
        expect.objectContaining({ template: 'classic', set_as_primary: true })
      )
    })
    expect(onUploadIdChange).toHaveBeenCalledWith('42')
    expect(onResumeGenerated).toHaveBeenCalledWith(createdResume)
    expect(await within(dialog).findByText('Software_Engineer_Intern_Resume.pdf')).toBeInTheDocument()
  })

  it('drafts an AI cover letter inline and submits the application with the generated text', async () => {
    api.post.mockResolvedValueOnce({
      data: {
        cover_letter: 'Dear Acme Cloud Systems Team,\n\nExcited to contribute with Python and React.',
        tone: 'concise',
        length: 'short',
        credits_charged: 2,
        credits_remaining: 58,
      },
    })
    const onSubmit = vi.fn()

    renderModal({ initialProfile: sampleProfile, onSubmit })

    const dialog = await screen.findByRole('dialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Concise' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Short' }))
    await userEvent.click(within(dialog).getByRole('button', { name: /draft with ai/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/api/student/cover-letter/generate',
        expect.objectContaining({
          job_id: sampleJob.id,
          tone: 'concise',
          length: 'short',
          idempotency_key: expect.any(String),
        })
      )
    })

    const textarea = within(dialog).getByLabelText(/cover letter \(optional\)/i)
    expect(textarea).toHaveValue(
      'Dear Acme Cloud Systems Team,\n\nExcited to contribute with Python and React.'
    )

    await userEvent.click(within(dialog).getByRole('button', { name: /submit application/i }))
    expect(onSubmit).toHaveBeenCalledWith(
      'Dear Acme Cloud Systems Team,\n\nExcited to contribute with Python and React.'
    )

  })

  it('renders submitError inside the modal alert banner', async () => {
    renderModal({
      initialProfile: sampleProfile,
      submitError: 'Application service is temporarily unavailable.',
    })

    const dialog = await screen.findByRole('dialog')
    const alert = within(dialog).getByRole('alert')
    expect(alert).toHaveTextContent('Application service is temporarily unavailable.')
  })
})
