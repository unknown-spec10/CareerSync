import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('../../../shared/api/api', () => ({
  default: { defaults: { baseURL: '' }, post: vi.fn(), delete: vi.fn() },
}))

import api from '../../../shared/api/api'
import ProfileHeader from './ProfileHeader'
import ResumeSection from './ResumeSection'

const headerProps = {
  profile: {},
  editing: false,
  savingProfile: false,
  onToggleEdit: vi.fn(),
  onSaveProfile: vi.fn(),
  uploadingResume: false,
  parsingResume: false,
  onResumeUpload: vi.fn(),
  statusMessage: '',
  statusType: 'info',
  completion: 0,
  completionLoading: false,
  onProfilePictureChange: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}

const sectionProps = {
  resumeData: {},
  hasParsedResume: false,
  loadingResumeData: false,
  uploading: false,
  parsing: false,
  statusMessage: '',
  statusType: 'info',
  onUpload: vi.fn(),
  scorecard: { data: null, loading: false, error: null },
  selectedJobId: null,
  onSelectJob: vi.fn(),
  recommendations: [],
  onScorecardRetry: vi.fn(),
  preview: {
    data: { showPreview: false, previewUrl: null },
    loading: false,
    error: null,
    toggle: vi.fn(),
    download: vi.fn(),
  },
}

describe('profile upload controls are keyboard reachable', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders native upload buttons with click, Enter, and Space activation and no label role="button"', async () => {
    const user = userEvent.setup()
    const { container } = render(<ProfileHeader {...headerProps} />)
    expect(container.querySelector('label[role="button"]')).toBeNull()

    const avatar = screen.getByRole('button', { name: 'Upload Photo' })
    const avatarInput = document.querySelector(
      'input[type=file][accept="image/*"]',
    )
    const avatarClick = vi
      .spyOn(avatarInput, 'click')
      .mockImplementation(() => {})
    expect(avatar.tagName).toBe('BUTTON')
    await user.click(avatar)
    expect(avatarClick).toHaveBeenCalledTimes(1)
    avatar.focus()
    await user.keyboard('{Enter}')
    expect(avatarClick).toHaveBeenCalledTimes(2)
    await user.keyboard(' ')
    expect(avatarClick).toHaveBeenCalledTimes(3)

    const resume = screen.getByRole('button', { name: 'Upload Resume' })
    const resumeInput = document.querySelector(
      'input[type=file][accept=".pdf,.docx,.txt"]',
    )
    const resumeClick = vi
      .spyOn(resumeInput, 'click')
      .mockImplementation(() => {})
    expect(resume.tagName).toBe('BUTTON')
    await user.click(resume)
    expect(resumeClick).toHaveBeenCalledTimes(1)
    resume.focus()
    await user.keyboard('{Enter}')
    expect(resumeClick).toHaveBeenCalledTimes(2)
    await user.keyboard(' ')
    expect(resumeClick).toHaveBeenCalledTimes(3)
  })

  it('gives the Resume section upload button the same native keyboard affordance', async () => {
    const user = userEvent.setup()
    const { container } = render(<ResumeSection {...sectionProps} />)
    expect(container.querySelector('label[role="button"]')).toBeNull()

    const upload = screen.getByRole('button', { name: 'Upload Resume' })
    const input = document.querySelector(
      'input[type=file][accept=".pdf,.docx,.txt"]',
    )
    const click = vi.spyOn(input, 'click').mockImplementation(() => {})
    expect(upload.tagName).toBe('BUTTON')
    await user.click(upload)
    expect(click).toHaveBeenCalledTimes(1)
    upload.focus()
    await user.keyboard('{Enter}')
    expect(click).toHaveBeenCalledTimes(2)
    await user.keyboard(' ')
    expect(click).toHaveBeenCalledTimes(3)
  })
})

describe('ProfileHeader failure logging', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => vi.restoreAllMocks())

  it.each([
    [400, 'warn'],
    [500, 'error'],
  ])(
    'logs a handled avatar-upload %s at %s level and keeps the user-facing error',
    async (status, level) => {
      api.post.mockRejectedValueOnce({
        response: { status, data: { detail: 'Avatar upload was rejected' } },
      })
      render(<ProfileHeader {...headerProps} />)

      const input = document.querySelector('input[type=file][accept="image/*"]')
      fireEvent.change(input, {
        target: {
          files: [new File(['x'], 'avatar.png', { type: 'image/png' })],
        },
      })

      await waitFor(() =>
        expect(headerProps.toast.error).toHaveBeenCalledWith(
          'Avatar upload was rejected',
        ),
      )
      if (level === 'warn') {
        expect(console.warn).toHaveBeenCalledTimes(1)
        expect(console.error).not.toHaveBeenCalled()
      } else {
        expect(console.error).toHaveBeenCalledTimes(1)
        expect(console.warn).not.toHaveBeenCalled()
      }
    },
  )
})
