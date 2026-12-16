import { createRef, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import DatePicker from './DatePicker'

function Harness({ initial = '', min, error, onValue }) {
  const [value, setValue] = useState(initial)
  return (
    <DatePicker
      id="start"
      label="Start Date"
      value={value}
      min={min}
      error={error}
      onChange={(next) => {
        setValue(next)
        onValue?.(next)
      }}
    />
  )
}

describe('DatePicker', () => {
  it('opens an app-themed calendar and selects a day', async () => {
    const user = userEvent.setup()
    const onValue = vi.fn()
    render(<Harness initial="2024-05-15" onValue={onValue} />)

    const trigger = screen.getByRole('button', { name: 'Start Date May 15, 2024' })
    expect(trigger).toHaveAccessibleName('Start Date May 15, 2024')
    await user.click(trigger)

    const calendar = screen.getByRole('dialog', { name: 'Start Date calendar' })
    expect(calendar).toHaveAttribute('aria-modal', 'true')
    expect(within(calendar).getByLabelText('Month')).toHaveValue('5')
    expect(within(calendar).getByLabelText('Year')).toHaveValue('2024')

    await user.click(within(calendar).getByRole('button', { name: 'May 20, 2024' }))
    expect(onValue).toHaveBeenLastCalledWith('2024-05-20')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAccessibleName('Start Date May 20, 2024')
  })

  it('navigates months and years from the header', async () => {
    const user = userEvent.setup()
    render(<Harness initial="2024-12-31" />)

    await user.click(screen.getByRole('button', { name: /start date/i }))
    let calendar = screen.getByRole('dialog')
    await user.click(within(calendar).getByRole('button', { name: 'Next month' }))
    expect(within(calendar).getByLabelText('Month')).toHaveValue('1')
    expect(within(calendar).getByLabelText('Year')).toHaveValue('2025')
    expect(within(calendar).getByRole('button', { name: 'Jan 31, 2025' })).toBeInTheDocument()

    await user.click(within(calendar).getByRole('button', { name: 'Previous month' }))
    calendar = screen.getByRole('dialog')
    await user.selectOptions(within(calendar).getByLabelText('Year'), '2023')
    expect(within(calendar).getByLabelText('Year')).toHaveValue('2023')
  })

  it('supports arrow-key day navigation and Enter selection', async () => {
    const user = userEvent.setup()
    const onValue = vi.fn()
    render(<Harness initial="2024-05-15" onValue={onValue} />)

    await user.click(screen.getByRole('button', { name: /start date/i }))
    const selected = screen.getByRole('button', { name: 'May 15, 2024' })
    await waitFor(() => expect(selected).toHaveFocus())

    await user.keyboard('{ArrowRight}')
    const nextDay = screen.getByRole('button', { name: 'May 16, 2024' })
    await waitFor(() => expect(nextDay).toHaveFocus())
    await user.keyboard('{Enter}')

    expect(onValue).toHaveBeenLastCalledWith('2024-05-16')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('closes on Escape and returns focus to the trigger', async () => {
    const user = userEvent.setup()
    render(<Harness initial="2024-05-15" />)

    const trigger = screen.getByRole('button', { name: 'Start Date May 15, 2024' })
    await user.click(trigger)
    const calendar = screen.getByRole('dialog', { name: 'Start Date calendar' })
    expect(calendar).toHaveAttribute('aria-modal', 'true')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('traps Tab and Shift+Tab focus inside the modal calendar dialog', async () => {
    const user = userEvent.setup()
    render(
      <div>
        <Harness initial="2024-05-15" />
        <button type="button">Outside action</button>
      </div>
    )

    const trigger = screen.getByRole('button', { name: 'Start Date May 15, 2024' })
    await user.click(trigger)
    const calendar = screen.getByRole('dialog', { name: 'Start Date calendar' })
    expect(calendar).toHaveAttribute('aria-modal', 'true')

    const prevButton = within(calendar).getByRole('button', { name: 'Previous month' })
    const closeButton = within(calendar).getByRole('button', { name: 'Close' })
    const outsideButton = screen.getByRole('button', { name: 'Outside action' })

    closeButton.focus()
    expect(closeButton).toHaveFocus()
    await user.tab()
    expect(prevButton).toHaveFocus()
    expect(outsideButton).not.toHaveFocus()

    await user.tab({ shift: true })
    expect(closeButton).toHaveFocus()
    expect(outsideButton).not.toHaveFocus()
  })

  it('skips disabled controls when wrapping Tab and Shift+Tab and dismisses on outside focus', async () => {
    const user = userEvent.setup()
    render(
      <div>
        <Harness min="2099-05-10" />
        <button type="button">Outside action</button>
      </div>
    )

    const trigger = screen.getByRole('button', { name: 'Start Date Select date' })
    expect(trigger).toHaveAccessibleName('Start Date Select date')
    await user.click(trigger)

    const calendar = screen.getByRole('dialog', { name: 'Start Date calendar' })
    expect(within(calendar).getByRole('button', { name: 'Previous month' })).toBeDisabled()
    expect(within(calendar).getByRole('button', { name: 'Today' })).toBeDisabled()

    const monthSelect = within(calendar).getByLabelText('Month')
    const closeButton = within(calendar).getByRole('button', { name: 'Close' })
    const outsideButton = screen.getByRole('button', { name: 'Outside action' })

    closeButton.focus()
    await user.tab()
    expect(monthSelect).toHaveFocus()

    await user.tab({ shift: true })
    expect(closeButton).toHaveFocus()

    outsideButton.focus()
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('respects min dates and supports Clear and Today', async () => {
    const user = userEvent.setup()
    const onValue = vi.fn()
    render(<Harness min="2024-05-10" onValue={onValue} />)

    const trigger = screen.getByRole('button', { name: /start date/i })
    await user.click(trigger)
    const calendar = screen.getByRole('dialog')
    expect(within(calendar).getByRole('button', { name: 'May 9, 2024' })).toBeDisabled()
    expect(within(calendar).getByRole('button', { name: 'May 10, 2024' })).toBeEnabled()
    expect(within(calendar).getByRole('button', { name: 'Previous month' })).toBeDisabled()

    await user.click(within(calendar).getByRole('button', { name: 'Today' }))
    expect(onValue).toHaveBeenLastCalledWith(expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/))

    await user.click(trigger)
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(onValue).toHaveBeenLastCalledWith('')
    expect(trigger).toHaveAccessibleName('Start Date Select date')
  })

  it('forwards ref to the trigger button so callers can focus it', () => {
    const ref = createRef()
    render(<DatePicker ref={ref} id="end" label="End Date" value="" onChange={vi.fn()} />)

    const trigger = screen.getByRole('button', { name: /end date/i })
    expect(ref.current).toBe(trigger)
    ref.current.focus()
    expect(trigger).toHaveFocus()
  })

  it('renders an inline alert and sets aria-invalid and aria-describedby when error is provided', () => {
    const { rerender } = render(<Harness />)
    const trigger = screen.getByRole('button', { name: /start date/i })
    expect(trigger).toHaveAttribute('aria-invalid', 'false')
    expect(trigger).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    rerender(<Harness error="End date cannot be earlier than start date." />)
    expect(trigger).toHaveAttribute('aria-invalid', 'true')
    expect(trigger).toHaveAttribute('aria-describedby', 'start-error')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveAttribute('id', 'start-error')
    expect(alert).toHaveTextContent('End date cannot be earlier than start date.')
  })
})
