import { createRef } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import FormField from './FormField'
import { focusFirstInvalidField } from '../utils/formA11y'

describe('FormField', () => {
  it('generates a stable id with useId() and associates <label htmlFor> when id is omitted', () => {
    render(
      <FormField label="Email Address" type="email" autoComplete="email" />,
    )

    const input = screen.getByLabelText('Email Address')
    expect(input).toBeInTheDocument()
    expect(input.id).toBeTruthy()
    expect(input).toHaveAttribute('type', 'email')
    expect(input).toHaveAttribute('autocomplete', 'email')
    expect(input).toHaveAttribute('aria-invalid', 'false')
    expect(input).not.toHaveAttribute('aria-describedby')
  })

  it('uses an explicit id when provided and supports srOnlyLabel', () => {
    render(<FormField id="chat-input" label="Interview response" srOnlyLabel />)

    const input = screen.getByLabelText('Interview response')
    expect(input).toHaveAttribute('id', 'chat-input')
    const label = document.querySelector('label[for="chat-input"]')
    expect(label).toHaveClass('sr-only')
  })

  it('binds aria-describedby to hint and error IDs and marks aria-invalid="true" on error', () => {
    render(
      <FormField
        id="new-password"
        label="New Password"
        type="password"
        hint="Must be at least 8 characters"
        error="Password must be at least 8 characters"
      />,
    )

    const input = screen.getByLabelText('New Password')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAttribute(
      'aria-describedby',
      'new-password-hint new-password-error',
    )
    expect(input.className).toContain('border-error')

    const hint = screen.getByText('Must be at least 8 characters')
    expect(hint).toHaveAttribute('id', 'new-password-hint')

    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('id', 'new-password-error')
    expect(alert).toHaveTextContent('Password must be at least 8 characters')
    expect(alert.className).toContain('text-error-ink')
  })

  it('renders startIcon, endAdornment, textarea, select, and forwards ref', () => {
    const inputRef = createRef()
    render(
      <>
        <FormField
          ref={inputRef}
          id="secret"
          label="Secret"
          startIcon={<span data-testid="start-icon">S</span>}
          endAdornment={<button type="button">Toggle</button>}
        />
        <FormField as="textarea" id="notes" label="Notes" rows={3} />
        <FormField as="select" id="role" label="Role">
          <option value="student">Student</option>
        </FormField>
      </>,
    )

    expect(inputRef.current).toBe(screen.getByLabelText('Secret'))
    expect(screen.getByTestId('start-icon')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Toggle' })).toBeInTheDocument()
    expect(screen.getByLabelText('Notes').tagName).toBe('TEXTAREA')
    expect(screen.getByLabelText('Role').tagName).toBe('SELECT')
  })
})

describe('focusFirstInvalidField', () => {
  it('focuses the first invalid field in fieldRefs order', () => {
    const firstFocus = vi.fn()
    const secondFocus = vi.fn()
    const fieldRefs = {
      email: { current: { focus: firstFocus } },
      code: { current: { focus: secondFocus } },
    }

    const focused = focusFirstInvalidField(fieldRefs, {
      code: 'Invalid code',
      email: 'Invalid email',
    })

    expect(focused).toBe(fieldRefs.email.current)
    expect(firstFocus).toHaveBeenCalledTimes(1)
    expect(secondFocus).not.toHaveBeenCalled()
  })

  it('returns null when there are no errors', () => {
    const fieldRefs = { email: { current: { focus: vi.fn() } } }
    expect(focusFirstInvalidField(fieldRefs, {})).toBeNull()
  })
})
