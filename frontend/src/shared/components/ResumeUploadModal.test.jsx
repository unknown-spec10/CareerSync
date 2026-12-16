import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('../api/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}))

import api from '../api/api'
import ResumeUploadModal from './ResumeUploadModal'

describe('ResumeUploadModal', () => {
  let refreshResume
  let refreshRecommendations
  let onClose

  beforeEach(() => {
    vi.clearAllMocks()
    refreshResume = vi.fn().mockResolvedValue({
      applicant_id: 'app_123',
      skills: [{ name: 'React' }],
      personal_info: { name: 'Jane Doe' },
    })
    refreshRecommendations = vi.fn().mockResolvedValue(undefined)
    onClose = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows a validation error when submitted without a selected file', async () => {
    render(
      <ResumeUploadModal
        isOpen={true}
        onClose={onClose}
        refreshResume={refreshResume}
        refreshRecommendations={refreshRecommendations}
        noValidate={true}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: /upload & process/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Please select a resume file')
    expect(api.post).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('submits optional location and omits jee_rank by default, closing after parse settles', async () => {
    const user = userEvent.setup()
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.resolve({ data: { ok: true, applicant_id: 'app_123' } })
      }
      if (url === '/parse/app_123') {
        return Promise.resolve({ data: { ok: true, status: 'completed' } })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    render(
      <ResumeUploadModal
        isOpen={true}
        onClose={onClose}
        refreshResume={refreshResume}
        refreshRecommendations={refreshRecommendations}
        fileInputId="resume-file"
        includeJeeRank={false}
      />
    )

    const fileInput = document.querySelector('#resume-file')
    expect(fileInput).not.toBeNull()
    expect(screen.queryByLabelText('JEE Rank (Optional)')).not.toBeInTheDocument()

    const file = new File(['resume bytes'], 'resume.pdf', { type: 'application/pdf' })
    fireEvent.change(fileInput, { target: { files: [file] } })
    expect(screen.getByText('Selected: resume.pdf')).toBeInTheDocument()

    await user.type(screen.getByLabelText('Preferred Location'), 'Bengaluru')
    fireEvent.submit(screen.getByRole('button', { name: /upload & process/i }).closest('form'))

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1)
    })

    const uploadCall = api.post.mock.calls.find(([url]) => url === '/api/upload/resume')
    expect(uploadCall).toBeDefined()
    const formData = uploadCall[1]
    expect(formData.get('location')).toBe('Bengaluru')
    expect(formData.get('jee_rank')).toBeNull()
    expect(refreshResume).toHaveBeenCalledTimes(1)
    expect(refreshRecommendations).toHaveBeenCalledWith('app_123')
  })

  it('renders and submits both location and jee_rank when includeJeeRank is true', async () => {
    const user = userEvent.setup()
    api.post.mockImplementation((url) => {
      if (url === '/api/upload/resume') {
        return Promise.resolve({ data: { ok: true, applicant_id: 'app_456' } })
      }
      if (url === '/parse/app_456') {
        return Promise.resolve({ data: { ok: true, status: 'completed' } })
      }
      return Promise.reject(new Error(`unexpected POST ${url}`))
    })

    render(
      <ResumeUploadModal
        isOpen={true}
        onClose={onClose}
        refreshResume={refreshResume}
        refreshRecommendations={refreshRecommendations}
        fileInputId="jobs-resume-file"
        includeJeeRank={true}
        noValidate={true}
      />
    )

    const locationInput = screen.getByLabelText('Preferred Location')
    const jeeRankInput = screen.getByLabelText('JEE Rank (Optional)')
    expect(jeeRankInput).toHaveAttribute('type', 'number')
    expect(jeeRankInput).toHaveAttribute('name', 'jee_rank')

    const fileInput = screen.getByLabelText(/resume file/i)
    expect(fileInput).toHaveAttribute('id', 'jobs-resume-file')

    const file = new File(['resume bytes'], 'cv.pdf', { type: 'application/pdf' })
    await user.upload(fileInput, file)
    await user.type(locationInput, 'Mumbai')
    await user.type(jeeRankInput, '1420')
    await user.click(screen.getByRole('button', { name: /upload & process/i }))

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1)
    })

    const uploadCall = api.post.mock.calls.find(([url]) => url === '/api/upload/resume')
    expect(uploadCall).toBeDefined()
    const formData = uploadCall[1]
    expect(formData.get('location')).toBe('Mumbai')
    expect(formData.get('jee_rank')).toBe('1420')
  })

  it('keeps the modal open and retains the selected file on upload error', async () => {
    api.post.mockRejectedValueOnce({
      response: { status: 413, data: { detail: 'File is too large' } },
    })

    render(
      <ResumeUploadModal
        isOpen={true}
        onClose={onClose}
        refreshResume={refreshResume}
        refreshRecommendations={refreshRecommendations}
      />
    )

    const file = new File(['large'], 'large.pdf', { type: 'application/pdf' })
    fireEvent.change(document.querySelector('#resume-file'), { target: { files: [file] } })
    fireEvent.submit(screen.getByRole('button', { name: /upload & process/i }).closest('form'))

    expect(await screen.findByRole('alert')).toHaveTextContent('File is too large')
    expect(screen.getByText('Selected: large.pdf')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('resets selected file, local validation error, and status banner on close and reopen', async () => {
    api.post.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'Unsupported format' } },
    })

    const { rerender } = render(
      <ResumeUploadModal
        isOpen={true}
        onClose={onClose}
        refreshResume={refreshResume}
        refreshRecommendations={refreshRecommendations}
        noValidate={true}
      />
    )

    // Trigger local validation error first, then select a file and trigger an upload error.
    fireEvent.click(screen.getByRole('button', { name: /upload & process/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Please select a resume file')

    const file = new File(['bad'], 'broken.pdf', { type: 'application/pdf' })
    fireEvent.change(document.querySelector('#resume-file'), { target: { files: [file] } })
    fireEvent.click(screen.getByRole('button', { name: /upload & process/i }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Unsupported format')
    expect(screen.getByText('Selected: broken.pdf')).toBeInTheDocument()

    // Close and reopen the modal.
    rerender(
      <ResumeUploadModal
        isOpen={false}
        onClose={onClose}
        refreshResume={refreshResume}
        refreshRecommendations={refreshRecommendations}
        noValidate={true}
      />
    )
    rerender(
      <ResumeUploadModal
        isOpen={true}
        onClose={onClose}
        refreshResume={refreshResume}
        refreshRecommendations={refreshRecommendations}
        noValidate={true}
      />
    )

    expect(screen.queryByText(/Selected:/)).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('Unsupported format')).not.toBeInTheDocument()
  })
})
