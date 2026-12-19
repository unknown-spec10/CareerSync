import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { useBusyAction } from './useBusyAction'

function BusyButtonHarness({
  busy = false,
  disabled = false,
  type = 'button',
  onClick,
  onBlocked,
  onSubmit,
}) {
  const action = useBusyAction(busy, { disabled })
  return (
    <form onSubmit={action.guard(onSubmit, { onBlocked })}>
      <button type={type} {...action.getButtonProps({ onClick, onBlocked })}>
        Save
      </button>
    </form>
  )
}

describe('useBusyAction', () => {
  it('sets aria-disabled and aria-busy while keeping button focusable and blocking clicks', () => {
    const onClick = vi.fn()
    render(<BusyButtonHarness busy onClick={onClick} />)

    const button = screen.getByRole('button', { name: 'Save' })
    expect(button).not.toBeDisabled()
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAttribute('aria-busy', 'true')

    button.focus()
    expect(button).toHaveFocus()

    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
    expect(button).toHaveFocus()
  })

  it('prevents form submission on type="submit" buttons while busy', () => {
    const onSubmit = vi.fn((e) => e.preventDefault())
    render(<BusyButtonHarness busy type="submit" onSubmit={onSubmit} />)

    const button = screen.getByRole('button', { name: 'Save' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAttribute('aria-busy', 'true')

    fireEvent.click(button)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('sets aria-disabled without aria-busy when only disabled option is true', () => {
    const onClick = vi.fn()
    render(<BusyButtonHarness busy={false} disabled onClick={onClick} />)

    const button = screen.getByRole('button', { name: 'Save' })
    expect(button).not.toBeDisabled()
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).not.toHaveAttribute('aria-busy')

    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('calls per-button and hook-level onBlocked handlers when a blocked action is invoked', () => {
    const onClick = vi.fn()
    const onBlocked = vi.fn()
    const { rerender } = render(
      <BusyButtonHarness busy onClick={onClick} onBlocked={onBlocked} />
    )

    const button = screen.getByRole('button', { name: 'Save' })
    button.focus()
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
    expect(onBlocked).toHaveBeenCalledTimes(1)
    expect(button).toHaveFocus()

    // A disabled submit form also invokes the guard's onBlocked instead of submitting.
    const onSubmit = vi.fn()
    const formBlocked = vi.fn()
    rerender(
      <BusyButtonHarness
        busy={false}
        disabled
        type="submit"
        onSubmit={onSubmit}
        onBlocked={formBlocked}
      />
    )
    fireEvent.submit(button.closest('form'))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(formBlocked).toHaveBeenCalledTimes(1)
  })

  it('invokes click and form submit handlers normally when idle', () => {
    const onClick = vi.fn()
    const onSubmit = vi.fn((e) => e.preventDefault())
    render(<BusyButtonHarness busy={false} type="submit" onClick={onClick} onSubmit={onSubmit} />)

    const button = screen.getByRole('button', { name: 'Save' })
    expect(button).not.toHaveAttribute('aria-disabled')
    expect(button).not.toHaveAttribute('aria-busy')

    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })
})
