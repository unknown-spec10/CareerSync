import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ProfileHeader from './ProfileHeader'

vi.mock('../../../shared/api/api', () => ({
  default: { defaults: { baseURL: '' }, post: vi.fn(), delete: vi.fn() },
}))

const baseProps = {
  profile: { full_name: 'Ada Lovelace' },
  editing: false,
  savingProfile: false,
  onToggleEdit: vi.fn(),
  onSaveProfile: vi.fn(),
  uploadingResume: false,
  parsingResume: false,
  onOpenUploadModal: vi.fn(),
  statusMessage: '',
  statusType: 'info',
  completion: 0,
  missingItems: [],
  onJumpToSection: vi.fn(),
  completionLoading: false,
  onProfilePictureChange: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}

const sampleMissingItems = [
  { id: 'cgpa', label: 'Add CGPA', section: 'Education', anchor: '#education' },
  { id: 'skills', label: 'Add 2 more skills', section: 'Skills', anchor: '#skills' },
  { id: 'experience', label: 'Add 1 more experience', section: 'Experience', anchor: '#experience' },
  { id: 'personal-phone', label: 'Add phone number', section: 'Personal Information', anchor: '#personal' },
]

describe('ProfileHeader completeness guidance', () => {
  it('displays distinct status copy at 0%, 50%, 90%, and 100%', () => {
    const { rerender } = render(
      <ProfileHeader {...baseProps} completion={0} missingItems={sampleMissingItems} />
    )
    const copy0 = screen.getByText(/get started/i).textContent

    rerender(<ProfileHeader {...baseProps} completion={50} missingItems={sampleMissingItems} />)
    const copy50 = screen.getByText(/good progress/i).textContent

    rerender(
      <ProfileHeader
        {...baseProps}
        completion={90}
        missingItems={sampleMissingItems.slice(0, 1)}
      />
    )
    const copy90 = screen.getByText(/almost there/i).textContent

    rerender(<ProfileHeader {...baseProps} completion={100} missingItems={[]} />)
    const copy100 = screen.getByText(/profile complete!/i).textContent

    expect(new Set([copy0, copy50, copy90, copy100]).size).toBe(4)
  })

  it('renders at most three clickable missing-item jump links and invokes onJumpToSection', async () => {
    const user = userEvent.setup()
    const onJumpToSection = vi.fn()

    render(
      <ProfileHeader
        {...baseProps}
        completion={50}
        missingItems={sampleMissingItems}
        onJumpToSection={onJumpToSection}
      />
    )

    expect(screen.getByRole('button', { name: 'Add CGPA (Education)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add 2 more skills (Skills)' })).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Add 1 more experience (Experience)' })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Add phone number (Personal Information)' })
    ).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Add CGPA (Education)' }))
    expect(onJumpToSection).toHaveBeenCalledWith('#education', sampleMissingItems[0])
  })

  it('displays no missing-item jump links at 100%', () => {
    render(
      <ProfileHeader
        {...baseProps}
        completion={100}
        missingItems={sampleMissingItems}
      />
    )

    expect(screen.queryByRole('button', { name: /add cgpa/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /add 2 more skills/i })).not.toBeInTheDocument()
  })

  it('exposes an accessible name on the Remove Photo button and hides its icon from assistive tech', () => {
    render(
      <ProfileHeader
        {...baseProps}
        profile={{
          full_name: 'Ada Lovelace',
          profile_picture_url: 'https://example.com/avatar.png',
        }}
      />
    )

    const removeButton = screen.getByRole('button', { name: 'Remove Photo' })
    expect(removeButton).toHaveAttribute('aria-label', 'Remove Photo')
    const icon = removeButton.querySelector('svg')
    expect(icon).not.toBeNull()
    expect(icon).toHaveAttribute('aria-hidden', 'true')
  })

  it('invokes onOpenUploadModal when Upload Resume is clicked instead of rendering a raw resume file input', async () => {
    const user = userEvent.setup()
    const onOpenUploadModal = vi.fn()

    render(<ProfileHeader {...baseProps} onOpenUploadModal={onOpenUploadModal} />)

    expect(document.querySelector('input[type=file][accept=".pdf,.docx,.txt"]')).toBeNull()
    await user.click(screen.getByRole('button', { name: /upload resume/i }))
    expect(onOpenUploadModal).toHaveBeenCalledTimes(1)
  })
})
