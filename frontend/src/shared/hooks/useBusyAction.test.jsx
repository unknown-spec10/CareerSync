import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { useBusyAction } from './useBusyAction'

function BusyButtonHarness({ busy = false, disabled = false, type = 'button', onClick, onSubmit }) {
  const action = useBusyAction(busy, { disabled })
  return (
    <form onSubmit={onSubmit}>
      <button type={type} {...action.getButtonProps({ onClick })}>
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
