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
  return (
    <MemoryRouter>
      <CoverLetterComposer {...props} value={value} onChange={setValue} />
    </MemoryRouter>
  )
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

  it('keeps focus on Generate button with aria-disabled/aria-busy, sets textareas readOnly, and announces drafting and copy via LiveRegion', async () => {
    let resolveGenerate
    api.post.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGenerate = resolve
        })
    )

    render(
      <ControlledComposer
        showJobDescriptionInput
        jobTitle="Staff Engineer"
        companyName="Acme"
        initialValue="Existing draft."
      />
    )

    const liveRegion = screen.getByRole('status')
    expect(liveRegion).toHaveAttribute('aria-live', 'polite')
    expect(liveRegion).toHaveTextContent('')

    const generateBtn = screen.getByRole('button', { name: /regenerate/i })
    const coverTextarea = screen.getByLabelText(/cover letter \(optional\)/i)
    const jobDescTextarea = screen.getByLabelText(/job description/i)

    generateBtn.focus()
    await userEvent.click(generateBtn)

    // Button stays focusable and retains focus while busy; textareas become readOnly.
    expect(generateBtn).not.toBeDisabled()
    expect(generateBtn).toHaveAttribute('aria-disabled', 'true')
    expect(generateBtn).toHaveAttribute('aria-busy', 'true')
    expect(generateBtn).toHaveFocus()
    expect(coverTextarea).toHaveAttribute('readonly')
    expect(coverTextarea).not.toBeDisabled()
    expect(jobDescTextarea).toHaveAttribute('readonly')
    expect(liveRegion).toHaveTextContent('Drafting cover letter with AI…')

    // Duplicate click while busy is ignored.
    await userEvent.click(generateBtn)
    expect(api.post).toHaveBeenCalledTimes(1)

    resolveGenerate({ data: { cover_letter: 'Freshly drafted letter.' } })
    await waitFor(() => {
      expect(liveRegion).toHaveTextContent('Cover letter draft ready.')
    })
    expect(generateBtn).not.toHaveAttribute('aria-busy')
    expect(generateBtn).not.toHaveAttribute('aria-disabled')

    // Copy success announces via LiveRegion while keeping focus on Copy button.
    const copyBtn = screen.getByRole('button', { name: /^copy$/i })
    await userEvent.click(copyBtn)
    await waitFor(() => {
      expect(liveRegion).toHaveTextContent('Cover letter copied to clipboard.')
    })
    expect(copyBtn).toHaveFocus()

    // Copy failure announces via LiveRegion without losing focus.
    navigator.clipboard.writeText.mockRejectedValueOnce(new Error('Denied'))
    await userEvent.click(copyBtn)
    await waitFor(() => {
      expect(liveRegion).toHaveTextContent('Could not copy cover letter to clipboard.')
    })
    expect(copyBtn).toHaveTextContent('Copy failed')
    expect(copyBtn).toHaveFocus()
  })
})
