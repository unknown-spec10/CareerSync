import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { MemoryRouter } from 'react-router-dom'
import CoverLetterComposer from './CoverLetterComposer'

vi.mock('../api/api', () => ({
  default: { post: vi.fn() },
}))

import api from '../api/api'

function ControlledComposer(props) {
  const [value, setValue] = useState(props.initialValue ?? '')
  return <CoverLetterComposer {...props} value={value} onChange={setValue} />
}

describe('CoverLetterComposer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('generates an AI cover letter with selected tone and length, switches button to Regenerate, and copies text', async () => {
    api.post.mockResolvedValueOnce({
      data: {
        cover_letter: 'Dear Stripe Hiring Team,\n\nExcited to apply for Frontend Engineer.',
        tone: 'enthusiastic',
        length: 'short',
        credits_charged: 2,
        credits_remaining: 58,
      },
    })

    render(<ControlledComposer jobId={42} />)

    await userEvent.click(screen.getByRole('button', { name: 'Enthusiastic' }))
    await userEvent.click(screen.getByRole('button', { name: 'Short' }))
    await userEvent.click(screen.getByRole('button', { name: /draft with ai/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/api/student/cover-letter/generate',
        expect.objectContaining({
          job_id: 42,
          tone: 'enthusiastic',
          length: 'short',
          idempotency_key: expect.any(String),
        })
      )
    })

    const textarea = screen.getByLabelText(/cover letter \(optional\)/i)
    expect(textarea).toHaveValue(
      'Dear Stripe Hiring Team,\n\nExcited to apply for Frontend Engineer.'
    )
    expect(screen.getByRole('button', { name: /regenerate \(2 credits\)/i })).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /^copy$/i }))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      'Dear Stripe Hiring Team,\n\nExcited to apply for Frontend Engineer.'
    )
    expect(await screen.findByRole('button', { name: /copied/i })).toBeInTheDocument()
  })

  it('shows inline error on insufficient credits (402) without overwriting existing draft text', async () => {
    api.post.mockRejectedValueOnce({
      response: {
        status: 402,
        data: { detail: 'Insufficient credits. Need 2, have 1.' },
      },
    })

    render(<ControlledComposer jobId={42} initialValue="My existing manual draft." />)

    await userEvent.click(screen.getByRole('button', { name: /regenerate/i }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Insufficient credits. Need 2, have 1.')
    expect(screen.getByLabelText(/cover letter \(optional\)/i)).toHaveValue(
      'My existing manual draft.'
    )
  })

  it('requires job title and company name for external job drafts and passes optional job description', async () => {
    render(<ControlledComposer showJobDescriptionInput jobTitle="" companyName="" />)

    await userEvent.click(screen.getByRole('button', { name: /draft with ai/i }))
    expect(screen.getByRole('alert')).toHaveTextContent(/enter both a job title and a company name/i)
    expect(api.post).not.toHaveBeenCalled()
  })

  it('sends external role context and optional job description when provided', async () => {
    api.post.mockResolvedValueOnce({
      data: { cover_letter: 'Tailored external letter.' },
    })

    render(
      <ControlledComposer
        showJobDescriptionInput
        jobTitle="Product Engineer"
        companyName="Linear"
      />
    )

    await userEvent.type(
      screen.getByLabelText(/job description/i),
      'Build fast keyboard-first UI.'
    )
    await userEvent.click(screen.getByRole('button', { name: /draft with ai/i }))

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/api/student/cover-letter/generate',
        expect.objectContaining({
          job_title: 'Product Engineer',
          company_name: 'Linear',
          job_description: 'Build fast keyboard-first UI.',
          tone: 'professional',
          length: 'medium',
          idempotency_key: expect.any(String),
        })
      )
    })
  })

  it('disables Draft with AI, shows an inline profile link notice, and keeps manual typing and Copy active when canGenerate is false', async () => {
    render(
      <MemoryRouter>
        <ControlledComposer
          showJobDescriptionInput
          jobTitle="Software Engineer"
          companyName="Stripe"
          canGenerate={false}
          generateDisabledReason="Upload a resume or complete your profile to unlock AI cover letters."
        />
      </MemoryRouter>
    )

    const draftBtn = screen.getByRole('button', { name: /draft with ai/i })
    expect(draftBtn).toBeDisabled()

    const notice = screen.getByTestId('cover-letter-ai-gate-notice')
    expect(notice).toHaveTextContent(
      'Upload a resume or complete your profile to unlock AI cover letters.'
    )
    const profileLink = screen.getByRole('link', { name: /go to profile/i })
    expect(profileLink).toHaveAttribute('href', '/student/profile')

    // Manual cover letter editing and Copy remain enabled.
    const textarea = screen.getByLabelText(/cover letter \(optional\)/i)
    expect(textarea).toBeEnabled()
    await userEvent.type(textarea, 'My manual cover letter for Stripe.')
    expect(textarea).toHaveValue('My manual cover letter for Stripe.')

    const copyBtn = screen.getByRole('button', { name: /^copy$/i })
    expect(copyBtn).toBeEnabled()
    await userEvent.click(copyBtn)
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      'My manual cover letter for Stripe.'
    )
    expect(api.post).not.toHaveBeenCalled()
  })

  it('does not render the profile guidance notice when generateDisabledReason is empty', () => {
    render(
      <MemoryRouter>
        <ControlledComposer canGenerate={false} generateDisabledReason="" />
      </MemoryRouter>
    )

    expect(screen.getByRole('button', { name: /draft with ai/i })).toBeDisabled()
    expect(screen.queryByTestId('cover-letter-ai-gate-notice')).not.toBeInTheDocument()
  })
})
