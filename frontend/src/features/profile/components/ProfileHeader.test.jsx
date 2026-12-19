import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import api from '../../../shared/api/api'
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

describe('ProfileHeader avatar removal dialog errors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const avatarProfile = {
    full_name: 'Ada Lovelace',
    profile_picture_url: 'https://example.com/avatar.png',
  }

  it('shows avatar removal errors inline inside the dialog without calling toast.error and clears on retry', async () => {
    const user = userEvent.setup()
    const onProfilePictureChange = vi.fn()
    const toast = { success: vi.fn(), error: vi.fn() }
    let resolveRetry
    const retryPromise = new Promise((resolve) => {
      resolveRetry = resolve
    })

    api.delete
      .mockRejectedValueOnce({
        response: { status: 500, data: { detail: 'Could not delete photo' } },
      })
      .mockImplementationOnce(() => retryPromise)

    render(
      <ProfileHeader
        {...baseProps}
        profile={avatarProfile}
        onProfilePictureChange={onProfilePictureChange}
        toast={toast}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Remove Photo' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: /^remove$/i }))

    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('Could not delete photo')
    expect(toast.error).not.toHaveBeenCalled()
    expect(onProfilePictureChange).not.toHaveBeenCalled()

    // Retrying clears the inline alert while in flight.
    await user.click(within(dialog).getByRole('button', { name: /^remove$/i }))
    await waitFor(() => expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument())

    resolveRetry({ data: { status: 'ok' } })
    await waitFor(() => expect(onProfilePictureChange).toHaveBeenCalledWith(''))
    expect(toast.success).toHaveBeenCalledWith('Profile picture removed')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('clears the avatar removal error alert when the dialog is closed and reopened', async () => {
    const user = userEvent.setup()
    const toast = { success: vi.fn(), error: vi.fn() }

    api.delete.mockRejectedValueOnce({
      response: { status: 400, data: { detail: 'Photo already removed' } },
    })

    render(<ProfileHeader {...baseProps} profile={avatarProfile} toast={toast} />)

    await user.click(screen.getByRole('button', { name: 'Remove Photo' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: /^remove$/i }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Photo already removed')
    expect(toast.error).not.toHaveBeenCalled()

    await user.click(within(dialog).getByRole('button', { name: /^cancel$/i }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Remove Photo' }))
    const reopenedDialog = await screen.findByRole('dialog')
    expect(within(reopenedDialog).queryByRole('alert')).not.toBeInTheDocument()
  })
})
