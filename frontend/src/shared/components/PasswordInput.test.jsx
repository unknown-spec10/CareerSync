import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import PasswordInput from './PasswordInput'

describe('PasswordInput', () => {
  it('links to its native label, toggles visibility, and exposes pressed state', async () => {
    const user = userEvent.setup()
    const handleChange = vi.fn()

    render(
      <div>
        <label htmlFor="account-password">Password</label>
        <PasswordInput
          id="account-password"
          value="secret123"
          onChange={handleChange}
          placeholder="Enter your password"
        />
      </div>,
    )

    const input = screen.getByLabelText('Password')
    expect(input).toHaveAttribute('type', 'password')
    expect(input).toHaveClass('app-input', 'pr-12')

    const toggle = screen.getByRole('button', { name: 'Show password' })
    expect(toggle).toHaveAttribute('type', 'button')
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(toggle).toHaveClass('min-w-10', 'min-h-10', 'focus-visible:ring-2')
    expect(toggle.className).not.toContain('focus:outline-none')

    await user.click(toggle)

    expect(input).toHaveAttribute('type', 'text')
    const hideToggle = screen.getByRole('button', { name: 'Hide password' })
    expect(hideToggle).toHaveAttribute('aria-pressed', 'true')

    await user.click(hideToggle)
    expect(input).toHaveAttribute('type', 'password')
    expect(
      screen.getByRole('button', { name: 'Show password' }),
    ).toHaveAttribute('aria-pressed', 'false')
  })

  it('supports custom accessible toggle labels, leading icon, and extra input classes', async () => {
    const user = userEvent.setup()

    render(
      <PasswordInput
        id="confirm-password"
        className="pl-12"
        leadingIcon={<span data-testid="leading-icon" aria-hidden="true" />}
        showLabel="Show confirmation password"
        hideLabel="Hide confirmation password"
        placeholder="Confirm password"
      />,
    )

    const input = screen.getByPlaceholderText('Confirm password')
    expect(input).toHaveClass('app-input', 'pr-12', 'pl-12')
    expect(screen.getByTestId('leading-icon')).toBeInTheDocument()

    const show = screen.getByRole('button', {
      name: 'Show confirmation password',
    })
    await user.click(show)
    expect(
      screen.getByRole('button', { name: 'Hide confirmation password' }),
    ).toHaveAttribute('aria-pressed', 'true')
  })
})
