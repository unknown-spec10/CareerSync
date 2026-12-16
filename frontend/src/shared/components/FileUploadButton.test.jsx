import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import FileUploadButton from './FileUploadButton'

describe('FileUploadButton', () => {
  it('renders a native button with a hidden sibling file input and no label role="button"', () => {
    const { container } = render(
      <FileUploadButton accept=".pdf" onChange={vi.fn()}>
        Upload Resume
      </FileUploadButton>,
    )

    const button = screen.getByRole('button', { name: 'Upload Resume' })
    expect(button.tagName).toBe('BUTTON')
    expect(button).toHaveAttribute('type', 'button')
    expect(container.querySelector('label[role="button"]')).toBeNull()

    const input = container.querySelector('input[type="file"]')
    expect(input).not.toBeNull()
    expect(input).toHaveAttribute('accept', '.pdf')
    expect(input).toHaveAttribute('aria-hidden', 'true')
  })

  it('activates the hidden file input on click, Enter, and Space', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <FileUploadButton
        accept="image/*"
        onChange={vi.fn()}
        aria-label="Upload Photo"
      >
        Photo
      </FileUploadButton>,
    )

    const button = screen.getByRole('button', { name: 'Upload Photo' })
    const input = container.querySelector('input[type="file"]')
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => {})

    await user.click(button)
    expect(clickSpy).toHaveBeenCalledTimes(1)

    button.focus()
    await user.keyboard('{Enter}')
    expect(clickSpy).toHaveBeenCalledTimes(2)

    await user.keyboard(' ')
    expect(clickSpy).toHaveBeenCalledTimes(3)
  })

  it('does not trigger the file input when disabled', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <FileUploadButton accept=".pdf" onChange={vi.fn()} disabled>
        Upload Resume
      </FileUploadButton>,
    )

    const button = screen.getByRole('button', { name: 'Upload Resume' })
    const input = container.querySelector('input[type="file"]')
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => {})

    expect(button).toBeDisabled()
    await user.click(button)
    expect(clickSpy).not.toHaveBeenCalled()
  })
})
