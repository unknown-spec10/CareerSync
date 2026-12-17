import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import ApplyReviewModal from './ApplyReviewModal'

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
    api.get.mockResolvedValue({ data: sampleProfile })
  })

  afterEach(() => {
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

  it('disables actions while submission is in flight', async () => {
    const onClose = vi.fn()
    renderModal({ initialProfile: sampleProfile, isSubmitting: true, onClose })

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('button', { name: /cancel/i })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: /submitting/i })).toBeDisabled()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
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
})
